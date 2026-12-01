// RivrDEX agent guard: the human-owned security layer.
//
// - Owner key: an ed25519 key encrypted with the owner's passphrase (scrypt + AES-256-GCM).
// - Policy: limits signed by the owner key. Agents cannot raise limits; flags only tighten them.
// - Human-only actions read the passphrase from /dev/tty. Agent shells have no terminal, so they
//   cannot change the policy, enable auto mode, grant one-time limits or resume after a pause.
// - Ledger: every trade reserves budget before sending (rolling 24 h, Coinbase-style).
// - Audit log: append-only JSONL, each line chained to the previous line's hash.
// - Kill switch: anyone can pause; only the owner can resume.
//
// Honest limit: a process running as the same OS user can still delete or replace these files.
// Deleting them falls back to safe defaults (auto off, $10/trade, $50/day). For full isolation run
// the agent sandboxed without write access to ~/.rivrdex (see references/security.md).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export class Refusal extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}

export const guardDir = () => process.env.RIVRDEX_HOME || path.join(os.homedir(), '.rivrdex');
const file = (n) => path.join(guardDir(), n);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const DEFAULT_POLICY = Object.freeze({
  version: 1,
  perTradeUsd: 10,
  dailyUsd: 50,
  maxTradesPerHour: 6,
  maxImpactPct: 2,
  maxSlippageBps: 100,
  maxPriceDeviationPct: 3,
  minPoolTvlUsd: 100,
  tokens: 'verified', // 'verified' = wVARA + official bridged tokens; 'listed' = any RivrDEX token; or a list of 0x ids
  auto: { enabled: false, expiresAt: null },
  sweepTo: null,
  grants: [],
});

// Ceilings even the owner cannot exceed through `policy set` (protects against fat-finger typos).
export const POLICY_CEILINGS = Object.freeze({
  perTradeUsd: 1000, dailyUsd: 5000, maxTradesPerHour: 60, maxImpactPct: 10, maxSlippageBps: 500, maxPriceDeviationPct: 20, minPoolTvlUsd: 1e9,
});

export function stableStringify(v) {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function writePrivate(name, content) {
  fs.mkdirSync(guardDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file(name), content, { mode: 0o600 });
}
const readJson = (name) => { try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); } catch { return null; } };

// ---------- owner key ----------

const KDF = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function createOwner(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 10) throw new Refusal('WEAK_PASSPHRASE', 'Owner passphrase must be at least 10 characters.');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, KDF);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(privateKey.export({ type: 'pkcs8', format: 'der' })), cipher.final()]);
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  return {
    version: 1, publicKey: pub, fingerprint: sha256(pub).slice(0, 16), createdAt: new Date().toISOString(),
    secret: { salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: enc.toString('base64') },
  };
}

function unlock(owner, passphrase) {
  try {
    const s = owner.secret;
    const key = crypto.scryptSync(passphrase, Buffer.from(s.salt, 'base64'), 32, KDF);
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(s.iv, 'base64'));
    d.setAuthTag(Buffer.from(s.tag, 'base64'));
    const der = Buffer.concat([d.update(Buffer.from(s.data, 'base64')), d.final()]);
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  } catch {
    throw new Refusal('WRONG_PASSPHRASE', 'Wrong owner passphrase.');
  }
}

export function signPolicy(policy, owner, passphrase) {
  const body = { ...policy, signedAt: new Date().toISOString() };
  const signature = crypto.sign(null, Buffer.from(stableStringify(body)), unlock(owner, passphrase)).toString('base64');
  return { policy: body, signature, fingerprint: owner.fingerprint };
}

export function verifyPolicy(doc, owner) {
  try {
    return doc.fingerprint === owner.fingerprint &&
      crypto.verify(null, Buffer.from(stableStringify(doc.policy)), crypto.createPublicKey(owner.publicKey), Buffer.from(doc.signature, 'base64'));
  } catch { return false; }
}

// ---------- state ----------

export function loadGuard() {
  const owner = readJson('owner.json');
  const doc = readJson('policy.json');
  const paused = readJson('PAUSED');
  const autoOff = fs.existsSync(file('AUTO_OFF'));
  let policy = { ...DEFAULT_POLICY };
  let source = 'default';
  let tampered = null;
  if (doc || owner) {
    if (!owner || !doc) tampered = 'owner key or policy file is missing';
    else if (!verifyPolicy(doc, owner)) tampered = 'policy signature does not match the owner key';
    else { policy = { ...DEFAULT_POLICY, ...doc.policy }; source = 'signed'; }
  }
  return { policy, source, tampered, fingerprint: owner?.fingerprint ?? null, paused, autoOff };
}

// ---------- ledger: budget reservations ----------
// One JSON object per line. The latest line per id wins. States:
//   pending  reserved, about to send (counts against budget)
//   done     sent and confirmed (counts)
//   unknown  sent, result unclear e.g. timeout (counts, may have landed)
//   released definitely nothing happened, e.g. contract rejected it (does not count)

export function readLedger() {
  let lines = [];
  try { lines = fs.readFileSync(file('ledger.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const byId = new Map();
  for (const l of lines) { try { const e = JSON.parse(l); byId.set(e.id, { ...byId.get(e.id), ...e }); } catch { /* skip torn line */ } }
  return [...byId.values()];
}

export function ledgerState(ledger, now = Date.now()) {
  const recent = (ms) => ledger.filter((e) => now - e.ts < ms);
  return {
    spent24hUsd: recent(DAY).filter((e) => e.state !== 'released').reduce((s, e) => s + (e.usd || 0), 0),
    tradesLastHour: recent(HOUR).filter((e) => e.state !== 'released').length,
    failuresLastHour: recent(HOUR).filter((e) => e.state === 'released' || e.state === 'unknown').length,
    usedGrants: new Set(ledger.filter((e) => e.grantId && e.state !== 'released').map((e) => e.grantId)),
  };
}

export function reserve(entry) {
  const id = crypto.randomUUID();
  writeLine('ledger.jsonl', { id, ts: Date.now(), state: 'pending', ...entry });
  return id;
}
export const settle = (id, state, extra = {}) => writeLine('ledger.jsonl', { id, state, settledAt: Date.now(), ...extra });

function writeLine(name, obj) {
  fs.mkdirSync(guardDir(), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file(name), JSON.stringify(obj) + '\n', { mode: 0o600 });
}

// ---------- audit log (hash chained) ----------

export function audit(event, data = {}) {
  let prev = '0';
  try {
    const lines = fs.readFileSync(file('audit.jsonl'), 'utf8').trimEnd().split('\n');
    prev = JSON.parse(lines[lines.length - 1]).hash;
  } catch { /* first entry */ }
  // Normalize to exactly what JSON will store (drops undefined), so the hash survives a re-read.
  const entry = JSON.parse(JSON.stringify({ ts: new Date().toISOString(), event, ...data, prev }));
  writeLine('audit.jsonl', { ...entry, hash: sha256(stableStringify(entry)) });
}

export function readAudit(limit = 20) {
  let lines = [];
  try { lines = fs.readFileSync(file('audit.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { return { intact: true, entries: [] }; }
  let prev = '0';
  let brokenAt = null;
  const entries = [];
  lines.forEach((l, i) => {
    let e;
    try { e = JSON.parse(l); } catch { brokenAt ??= i; return; }
    const { hash, ...rest } = e;
    if (brokenAt == null && (rest.prev !== prev || sha256(stableStringify(rest)) !== hash)) brokenAt = i;
    prev = hash;
    entries.push(e);
  });
  return { intact: brokenAt == null, brokenAtLine: brokenAt, total: entries.length, entries: entries.slice(-limit) };
}

// ---------- pure decision logic (unit tested) ----------

export function activeGrant(policy, state, now = Date.now()) {
  return (policy.grants || []).find((g) => Date.parse(g.expiresAt) > now && !state.usedGrants.has(g.id)) || null;
}

// Every limit is min(policy, flag): flags can only tighten.
export function effectiveLimits(policy, flags = {}) {
  const tight = (p, f) => (f == null ? p : Math.min(p, Number(f)));
  return {
    perTradeUsd: tight(policy.perTradeUsd, flags.maxUsd),
    maxImpactPct: tight(policy.maxImpactPct, flags.maxImpactPct),
    maxSlippageBps: policy.maxSlippageBps,
    dailyUsd: policy.dailyUsd,
  };
}

export function autoStatus(guard, now = Date.now()) {
  const a = guard.policy.auto || {};
  if (guard.autoOff) return { on: false, reason: 'Auto mode was switched off. Only the owner can switch it on again (rivrdex.mjs auto on, in their terminal).' };
  if (!a.enabled) return { on: false, reason: 'Auto mode is off. Only the owner can switch it on (rivrdex.mjs auto on, in their terminal).' };
  if (a.expiresAt && Date.parse(a.expiresAt) <= now) return { on: false, reason: `Auto mode expired at ${a.expiresAt}. The owner can renew it.` };
  return { on: true, expiresAt: a.expiresAt };
}

// Checks that depend on the owner's policy and the ledger. Pure.
export function policyChecks({ guard, state, trade, flags = {}, wantAuto = false, now = Date.now() }) {
  const p = guard.policy;
  const fail = [];
  const add = (code, msg) => fail.push({ code, msg });
  if (guard.tampered) add('POLICY_TAMPERED', `Security policy is not trusted (${guard.tampered}). Trading is blocked until the owner runs: rivrdex.mjs setup --reset (in their terminal).`);
  if (guard.paused) add('PAUSED', `Trading is paused${guard.paused.reason ? ': ' + guard.paused.reason : ''}. Only the owner can resume (rivrdex.mjs resume, in their terminal).`);

  const lim = effectiveLimits(p, flags);
  const grant = wantAuto ? null : activeGrant(p, state, now);
  const perTrade = grant ? Math.max(lim.perTradeUsd, grant.usd) : lim.perTradeUsd;
  const daily = lim.dailyUsd + (grant ? grant.usd : 0);

  if (trade.tokens?.length) {
    const allowed = p.tokens === 'listed' ? null : p.tokens === 'verified' ? 'verified' : new Set(p.tokens.map((t) => t.toLowerCase()));
    for (const t of trade.tokens) {
      if (allowed === 'verified' && !t.verified) add('TOKEN_NOT_ALLOWED', `${t.symbol} is a community token. The owner's policy only allows verified tokens (wVARA and official bridged tokens).`);
      if (allowed instanceof Set && !allowed.has(t.id)) add('TOKEN_NOT_ALLOWED', `${t.symbol} is not on the owner's token allowlist.`);
    }
  }
  if (trade.valueUsd == null) add('NO_USD_PRICE', 'No USD price for this trade, so the limits cannot be checked. Use a priced token.');
  else {
    if (trade.valueUsd > perTrade) add('SIZE_LIMIT', `Trade is worth about $${trade.valueUsd.toFixed(2)}, above the $${perTrade} per-trade limit. Only the owner can raise it (policy set, or allow-once in their terminal).`);
    if (state.spent24hUsd + trade.valueUsd > daily) add('DAILY_LIMIT', `$${state.spent24hUsd.toFixed(2)} of the $${daily} 24-hour budget is used; this trade would go over.`);
  }
  if (state.tradesLastHour >= p.maxTradesPerHour) add('RATE_LIMIT', `${state.tradesLastHour} trades in the last hour; the limit is ${p.maxTradesPerHour}.`);
  if (trade.priceImpactPct != null && trade.priceImpactPct > lim.maxImpactPct) add('PRICE_IMPACT', `Price impact ${trade.priceImpactPct}% is above the ${lim.maxImpactPct}% limit. Use a smaller amount.`);
  if (trade.slippageBps != null && trade.slippageBps > lim.maxSlippageBps) add('SLIPPAGE', `Slippage ${trade.slippageBps} bps is above the owner's ${lim.maxSlippageBps} bps limit.`);
  if (trade.priceDeviationPct != null && trade.priceDeviationPct > p.maxPriceDeviationPct)
    add('PRICE_DEVIATION', `Pool price moved ${trade.priceDeviationPct}% away from the last indexed price (limit ${p.maxPriceDeviationPct}%). Possible manipulation; wait and re-check.`);
  if (trade.poolTvlUsd != null && trade.poolTvlUsd < p.minPoolTvlUsd) add('THIN_POOL', `Pool TVL is about $${Math.round(trade.poolTvlUsd)}, below the owner's $${p.minPoolTvlUsd} minimum.`);

  const auto = autoStatus(guard, now);
  return { fail, perTradeUsd: perTrade, dailyUsd: daily, grant, auto, autoOk: wantAuto && auto.on && fail.length === 0, budgetLeftUsd: Number((daily - state.spent24hUsd).toFixed(4)) };
}

// ---------- human-only actions ----------

// Reads a line from the controlling terminal. Agent shells have none, so this throws HUMAN_ONLY.
export function askTty(prompt, { secret = false } = {}) {
  let fd;
  try { fd = fs.openSync('/dev/tty', 'r+'); } catch {
    throw new Refusal('HUMAN_ONLY', 'This is an owner-only action. The human must run this exact command in their own terminal; an agent cannot do it.');
  }
  try {
    fs.writeSync(fd, prompt);
    if (secret) spawnSync('stty', ['-echo'], { stdio: [fd, 'ignore', 'ignore'] });
    const bytes = [];
    const b = Buffer.alloc(1);
    while (fs.readSync(fd, b, 0, 1, null) === 1 && b[0] !== 10) bytes.push(b[0]);
    return Buffer.from(bytes).toString('utf8').replace(/\r$/, '');
  } finally {
    if (secret) { spawnSync('stty', ['echo'], { stdio: [fd, 'ignore', 'ignore'] }); fs.writeSync(fd, '\n'); }
    fs.closeSync(fd);
  }
}

function ownerUpdate(mutate, event, details) {
  const g = loadGuard();
  const owner = readJson('owner.json');
  if (!owner) throw new Refusal('NO_OWNER', 'No owner key yet. Run once in your terminal: rivrdex.mjs setup');
  const pass = askTty('RivrDEX owner passphrase: ', { secret: true });
  const base = g.tampered ? { ...DEFAULT_POLICY } : g.policy;
  const { signedAt, ...clean } = base;
  const next = mutate(structuredClone(clean));
  writePrivate('policy.json', JSON.stringify(signPolicy(next, owner, pass), null, 2) + '\n');
  audit(event, details);
  return next;
}

export function setup({ reset = false } = {}) {
  if (readJson('owner.json') && !reset) throw new Refusal('OWNER_EXISTS', 'Owner key already exists. To replace it (forgotten passphrase or tampering) run: rivrdex.mjs setup --reset');
  const p1 = askTty('Choose a RivrDEX owner passphrase (min 10 chars, not your wallet seed): ', { secret: true });
  const p2 = askTty('Repeat passphrase: ', { secret: true });
  if (p1 !== p2) throw new Refusal('PASSPHRASE_MISMATCH', 'Passphrases do not match.');
  const owner = createOwner(p1);
  writePrivate('owner.json', JSON.stringify(owner, null, 2) + '\n');
  writePrivate('policy.json', JSON.stringify(signPolicy({ ...DEFAULT_POLICY }, owner, p1), null, 2) + '\n');
  audit(reset ? 'owner_reset' : 'owner_setup', { fingerprint: owner.fingerprint });
  return { status: 'owner_ready', fingerprint: owner.fingerprint, policy: DEFAULT_POLICY, note: 'Write the fingerprint down. `status` must always show the same one; if it changes, someone replaced your key.' };
}

const ADDRESS = /^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{46,50})$/;

export function parsePolicyAssignments(pairs) {
  const out = {};
  for (const kv of pairs) {
    const m = /^([a-zA-Z]+)=(.*)$/.exec(kv);
    if (!m) throw new Refusal('BAD_ARGS', `Use key=value, got "${kv}"`);
    const [, k, v] = m;
    if (k in POLICY_CEILINGS) {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > POLICY_CEILINGS[k]) throw new Refusal('BAD_ARGS', `${k} must be between 0 and ${POLICY_CEILINGS[k]}`);
      out[k] = n;
    } else if (k === 'tokens') {
      if (v === 'verified' || v === 'listed') out.tokens = v;
      else {
        const ids = v.split(',').map((s) => s.trim().toLowerCase());
        if (!ids.every((x) => /^0x[0-9a-f]{64}$/.test(x))) throw new Refusal('BAD_ARGS', 'tokens must be verified, listed, or comma-separated 0x program ids');
        out.tokens = ids;
      }
    } else if (k === 'sweepTo') {
      if (v !== 'none' && !ADDRESS.test(v)) throw new Refusal('BAD_ARGS', 'sweepTo must be a Vara address or none');
      out.sweepTo = v === 'none' ? null : v;
    } else throw new Refusal('BAD_ARGS', `Unknown policy key "${k}". Keys: ${[...Object.keys(POLICY_CEILINGS), 'tokens', 'sweepTo'].join(', ')}`);
  }
  if (out.perTradeUsd != null && out.dailyUsd != null && out.perTradeUsd > out.dailyUsd) throw new Refusal('BAD_ARGS', 'perTradeUsd cannot be above dailyUsd');
  return out;
}

export function policySet(pairs) {
  const changes = parsePolicyAssignments(pairs);
  const next = ownerUpdate((p) => ({ ...p, ...changes }), 'policy_set', { changes });
  return { status: 'policy_updated', changes, policy: next };
}

export function autoOn({ hours = 24 } = {}) {
  const h = Number(hours);
  if (!Number.isFinite(h) || h <= 0 || h > 24 * 30) throw new Refusal('BAD_ARGS', '--hours must be between 0 and 720');
  const expiresAt = new Date(Date.now() + h * HOUR).toISOString();
  const next = ownerUpdate((p) => ({ ...p, auto: { enabled: true, expiresAt } }), 'auto_on', { expiresAt });
  try { fs.unlinkSync(file('AUTO_OFF')); } catch { /* not set */ }
  return { status: 'auto_on', expiresAt, perTradeUsd: next.perTradeUsd, dailyUsd: next.dailyUsd };
}

// Switching off only tightens, so anyone (including the agent) may do it.
export function autoOff() {
  writePrivate('AUTO_OFF', new Date().toISOString() + '\n');
  audit('auto_off');
  return { status: 'auto_off' };
}

export function allowOnce({ usd, minutes = 30 }) {
  const n = Number(usd);
  const m = Number(minutes);
  if (!Number.isFinite(n) || n <= 0 || n > POLICY_CEILINGS.perTradeUsd) throw new Refusal('BAD_ARGS', `--usd must be between 0 and ${POLICY_CEILINGS.perTradeUsd}`);
  if (!Number.isFinite(m) || m <= 0 || m > 24 * 60) throw new Refusal('BAD_ARGS', '--minutes must be between 0 and 1440');
  const grant = { id: crypto.randomUUID(), usd: n, expiresAt: new Date(Date.now() + m * 60_000).toISOString() };
  ownerUpdate((p) => ({ ...p, grants: [...(p.grants || []).filter((g) => Date.parse(g.expiresAt) > Date.now()), grant] }), 'allow_once', grant);
  return { status: 'grant_ready', grant, note: 'One confirmed trade up to this size may run before it expires. Auto mode never uses grants.' };
}

export function pause(reason = 'paused') {
  writePrivate('PAUSED', JSON.stringify({ reason: String(reason).slice(0, 200), at: new Date().toISOString() }) + '\n');
  audit('pause', { reason });
  return { status: 'paused', reason };
}

export function resume() {
  const owner = readJson('owner.json');
  if (!owner) throw new Refusal('NO_OWNER', 'No owner key yet. Run once in your terminal: rivrdex.mjs setup');
  unlock(owner, askTty('RivrDEX owner passphrase: ', { secret: true }));
  try { fs.unlinkSync(file('PAUSED')); } catch { /* not paused */ }
  audit('resume');
  return { status: 'resumed' };
}
