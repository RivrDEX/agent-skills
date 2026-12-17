#!/usr/bin/env node
// RivrDEX agent helper v3: pools, quotes and guarded trading on Vara Network mainnet.
// Zero dependencies. Talks to the chain only through Gear's `vara-wallet` CLI, reads USD prices
// and TVL from the public RivrDEX indexer, and enforces the owner's signed policy (guard.mjs).
//
//   node rivrdex.mjs help
//
// Every command prints one JSON object to stdout.
// Exit codes: 0 ok, 1 error, 2 refused by a safety check.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  Refusal, loadGuard, readLedger, ledgerState, reserve, settle, audit, readAudit, policyChecks, autoStatus,
  setup, policySet, autoOn, autoOff, allowOnce, pause, resume, guardDir,
} from './guard.mjs';

export { Refusal };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAIR_IDL = path.join(HERE, '..', 'assets', 'pair.idl');
const VFT_VARA_IDL = path.join(HERE, '..', 'assets', 'vft-vara.idl');
export const VERSION = '3.1.0';

export const FACTORY = '0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21';
// Every pair the Factory deploys runs this code (all 18 mainnet pairs on 2026-12-01).
// A "pair" with any other code is refused. If the DEX team upgrades pairs, update this.
export const PAIR_CODE_ID = '0x8c0c03e478a0d73be8bfa6396cb2ba94eb06438d48d71a8416b7b3e17384d715';
export const WVARA = '0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17';
// wVARA plus the official Vara bridge tokens (vara-wallet token registry, mainnet).
export const VERIFIED_TOKENS = new Set([
  WVARA,
  '0x4255ff4a87a4c13dc39f74ace8c4948bbef2f75fb639d66639a1cfcc99e6243e', // wUSDT
  '0xd1de816d7dce6439504552686ab333e5b7302b1549763656b30af1f8a5871b6a', // wUSDC
  '0xde45bdbb0345919a11561d43a5082e0b25061d4a2c6eb80009c1cfbccb80d0de', // wETH
  '0x4984671804477d0689eabcd5418eb751207f20f251eaf7884a25b98645f342b1', // wBTC
]);
export const RPC = process.env.RIVRDEX_RPC || 'wss://rpc.vara.network'; // Vara Network mainnet only
export const INDEXER = 'https://dex-explorer.rivrdex.io/graphql';
// The pair checks gas_available() against its gas_for_full_tx config. Gear forbids that syscall
// during gas estimation, so auto gas (and `vara-wallet dex swap`) fails. The RivrDEX app sends
// swaps with this fixed limit (read from mainnet swaps, 01.12.2026); unused gas is refunded.
// ponytail: hardcoded like the app; if the app raises it again, swaps fail with NotEnoghAttachedGas -> update here.
export const SWAP_GAS = 250_000_000_000n;
export const GAS_VALUE_PER_UNIT = 100n; // mainnet gearBank.gasMultiplier.valuePerGas
export const VARA_DECIMALS = 12;
export const ED = 10n ** 12n; // existential deposit: 1 VARA on mainnet
export const DEFAULTS = Object.freeze({ slippageBps: 100 });
export const HARD = Object.freeze({ slippageBps: 500, impactPct: 10 });
// VARA the account must keep free: swap gas reservation (25 VARA, mostly refunded) + approve + ED.
export const MIN_VARA_FOR_SWAP = SWAP_GAS * GAS_VALUE_PER_UNIT + ED + 5n * 10n ** 11n; // 26.5 VARA
export const MIN_VARA_FOR_CALL = ED + 5n * 10n ** 11n; // 1.5 VARA for cheap calls (approve, wrap, unwrap, transfer)
const STALE_PRICE_MS = 6 * 3_600_000;

// ---------- exact decimal math (BigInt only) ----------

export function parseUnits(str, decimals) {
  const s = String(str).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Refusal('BAD_AMOUNT', `Amount "${str}" must be a positive decimal number`);
  const [int, frac = ''] = s.split('.');
  if (frac.length > decimals) throw new Refusal('BAD_AMOUNT', `Amount "${str}" has more than ${decimals} decimals`);
  const raw = BigInt(int + frac.padEnd(decimals, '0'));
  if (raw === 0n) throw new Refusal('BAD_AMOUNT', 'Amount must be greater than zero');
  return raw;
}

export function formatUnits(raw, decimals) {
  const v = BigInt(raw);
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals);
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, '') : '';
  return (neg ? '-' : '') + int + (frac ? '.' + frac : '');
}

// Same integer math as the pair contract (amm_math.rs): 0.05% treasury cut of the input,
// then Uniswap v2 with a 0.30% fee (997/1000).
export function getAmountOut(amountIn, reserveIn, reserveOut) {
  if (reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inPool = amountIn - (amountIn * 5n) / 10_000n;
  return (inPool * 997n * reserveOut) / (reserveIn * 1000n + inPool * 997n);
}

export function getAmountIn(amountOut, reserveIn, reserveOut) {
  if (reserveIn <= 0n || reserveOut <= amountOut) return 0n;
  const inPool = (reserveIn * amountOut * 1000n) / ((reserveOut - amountOut) * 997n) + 1n;
  return (inPool * 10_000n + 9_994n) / 9_995n; // ceil(inPool / (1 - 0.0005))
}

export const minOut = (amount, bps) => (amount * BigInt(10_000 - bps)) / 10_000n;
export const maxIn = (amount, bps) => (amount * BigInt(10_000 + bps) + 9_999n) / 10_000n;

// Price impact from pool depth only (fee excluded), in percent.
export function impactPct(amountIn, amountOut, reserveIn, reserveOut) {
  const inPool = amountIn - (amountIn * 5n) / 10_000n;
  const noImpactOut = (inPool * 997n * reserveOut) / (reserveIn * 1000n);
  if (noImpactOut === 0n) return 100;
  return Number(((noImpactOut - amountOut) * 1_000_000n) / noImpactOut) / 10_000;
}

export const toUsd = (raw, decimals, price) =>
  price == null ? null : Number(formatUnits(raw, decimals)) * Number(price);

// Token names come from the chain and could carry prompt-injection text: keep printable ASCII, short.
export const cleanSymbol = (s) => String(s ?? '?').replace(/[^\x21-\x7E]/g, '').slice(0, 16) || '?';

// ---------- process + network ----------

const VW_BIN = process.env.VARA_WALLET_BIN || 'vara-wallet';

export function vw(args) {
  return new Promise((resolve, reject) => {
    execFile(VW_BIN, ['--ws', RPC, ...args], { maxBuffer: 32 << 20, timeout: 180_000 }, (err, stdout, stderr) => {
      const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
      const out = parse(stdout.trim());
      if (!err && out && !out.error) return resolve(out);
      const e = parse(stderr.trim()) || out || { error: (stderr || stdout || String(err)).trim().slice(0, 500) };
      if (err && err.code === 'ENOENT') e.error = 'vara-wallet is not installed: npm install -g vara-wallet';
      reject(Object.assign(new Error(e.error || 'vara-wallet failed'), { code: e.code || 'VARA_WALLET_ERROR', details: e }));
    });
  });
}

// Run promise factories with limited parallelism (each vara-wallet call opens its own connection).
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

let indexerCache;
export async function loadIndexer() {
  if (indexerCache) return indexerCache;
  const query = `{ allTokens { nodes { id symbol decimals latestPriceUsd latestPriceTimestamp } }
    allPairs { nodes { id token0 token1 token0Symbol token1Symbol reserve0 reserve1 tvlUsd volume24H volume7D volume30D } } }`;
  let body;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(INDEXER, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(20_000),
      });
      body = await res.json();
      if (res.ok && !body.errors) break;
      throw new Error(JSON.stringify(body.errors || res.status).slice(0, 300));
    } catch (e) {
      if (attempt >= 3) throw Object.assign(new Error(`RivrDEX indexer unavailable (${INDEXER}): ${e.message}`), { code: 'INDEXER_ERROR' });
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  const tokens = body.data.allTokens.nodes.map((t) => ({
    ...t, id: t.id.toLowerCase(), symbol: cleanSymbol(t.symbol), verified: VERIFIED_TOKENS.has(t.id.toLowerCase()),
  }));
  const pairs = body.data.allPairs.nodes.map((p) => ({
    ...p, id: p.id.toLowerCase(), token0: p.token0.toLowerCase(), token1: p.token1.toLowerCase(),
    token0Symbol: cleanSymbol(p.token0Symbol), token1Symbol: cleanSymbol(p.token1Symbol),
  }));
  indexerCache = { tokens, pairs };
  return indexerCache;
}

// Accepts a 0x program id, a symbol (wusdt, WVARA, VPepe) or a symbol without the w (usdt, eth).
// Only tokens that trade in a RivrDEX pair are accepted.
export function resolveToken(input, { tokens, pairs }) {
  const q = String(input).trim().toLowerCase();
  if (q === 'vara') throw new Refusal('NATIVE_VARA', 'Pools trade wVARA, not native VARA. Wrap first: rivrdex.mjs wrap <amount>');
  const listed = new Set(pairs.flatMap((p) => [p.token0, p.token1]));
  const candidates = tokens.filter((t) => listed.has(t.id));
  let hits;
  if (/^0x[0-9a-f]{64}$/.test(q)) hits = candidates.filter((t) => t.id === q);
  else {
    hits = candidates.filter((t) => t.symbol.toLowerCase() === q);
    if (!hits.length) hits = candidates.filter((t) => t.symbol.toLowerCase() === 'w' + q);
  }
  // A community token copying a verified symbol must not shadow the real one.
  if (hits.length > 1 && hits.filter((t) => t.verified).length === 1) hits = hits.filter((t) => t.verified);
  if (hits.length > 1) throw new Refusal('AMBIGUOUS_TOKEN', `Symbol "${input}" matches several tokens; pass the 0x program id`, { candidates: hits.map((t) => t.id) });
  if (!hits.length) throw new Refusal('UNKNOWN_TOKEN', `"${input}" is not a token traded on RivrDEX. See: rivrdex.mjs pools`);
  return hits[0];
}

const ADDRESS = /^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{46,50})$/;

// Owner as lowercase 0x hex: from --address (hex or SS58) or a vara-wallet wallet name.
// vft commands only take hex, wallet list only gives SS58; `balance` converts.
async function resolveOwner(o) {
  let addr = o.address;
  if (!addr) {
    if (!o.account) throw new Refusal('NO_ACCOUNT', 'Pass --account <vara-wallet name> (or --address <addr> to only plan)');
    const list = await vw(['wallet', 'list']);
    const w = (Array.isArray(list) ? list : list.wallets || []).find((x) => x.name === o.account);
    if (!w) throw new Refusal('NO_ACCOUNT', `No vara-wallet wallet named "${o.account}". Create one: vara-wallet wallet create --name ${o.account}`);
    addr = w.address;
  }
  return toHex(addr);
}
async function toHex(addr) {
  if (/^0x[0-9a-fA-F]{64}$/.test(addr)) return addr.toLowerCase();
  return (await vw(['balance', addr])).address.toLowerCase();
}

const pairCall = (pair, method, args = []) =>
  vw(['call', pair, `Pair/${method}`, '--args', JSON.stringify(args), '--idl', PAIR_IDL]).then((r) => r.result);
const tokenBalance = (token, owner) => vw(['vft', 'balance', token, owner]).then((r) => BigInt(r.balanceRaw));
const varaBalance = (owner) => vw(['balance', owner]).then((r) => BigInt(r.balanceRaw));
const allowanceOf = (token, owner, spender) => vw(['vft', 'allowance', token, owner, spender]).then((r) => BigInt(r.allowanceRaw));

const codeCache = new Map();
async function pairCodeOk(pair) {
  if (!codeCache.has(pair)) codeCache.set(pair, vw(['program', 'info', pair]).then((r) => (r.codeId || '').toLowerCase()));
  return (await codeCache.get(pair)) === PAIR_CODE_ID;
}

// ---------- read: pools, quote ----------

export async function pools({ all = false } = {}) {
  const { tokens, pairs } = await loadIndexer();
  const tok = Object.fromEntries(tokens.map((t) => [t.id, t]));
  const rows = pairs
    .map((p) => ({
      pair: p.id, name: `${p.token0Symbol}/${p.token1Symbol}`, token0: p.token0, token1: p.token1,
      verified: Boolean(tok[p.token0]?.verified && tok[p.token1]?.verified),
      reserve0: formatUnits(p.reserve0, tok[p.token0]?.decimals ?? 0), reserve1: formatUnits(p.reserve1, tok[p.token1]?.decimals ?? 0),
      tvlUsd: Math.round(Number(p.tvlUsd || 0)), volume24hUsd: Math.round(Number(p.volume24H || 0)),
      volume7dUsd: Math.round(Number(p.volume7D || 0)), volume30dUsd: Math.round(Number(p.volume30D || 0)),
    }))
    .sort((a, b) => b.tvlUsd - a.tvlUsd);
  const shown = all ? rows : rows.filter((r) => r.tvlUsd > 0);
  return { source: 'RivrDEX indexer (live chain data: rivrdex.mjs quote)', pools: shown, hiddenEmptyPools: rows.length - shown.length };
}

// Reads everything that matters from the chain: pair via the Factory, pair code, reserves, lock, on-chain quote.
export async function quote({ tokenIn, tokenOut, amount, usd = false, exactOut = false, slippageBps = DEFAULTS.slippageBps }) {
  const idx = await loadIndexer();
  const tin = resolveToken(tokenIn, idx);
  const tout = resolveToken(tokenOut, idx);
  if (tin.id === tout.id) throw new Refusal('SAME_TOKEN', 'Input and output token are the same');
  const unit = exactOut ? tout : tin;
  let amountText = String(amount).trim();
  if (usd) {
    const dollars = Number(parseUnits(amountText, 6)) / 1e6;
    if (unit.latestPriceUsd == null) throw new Refusal('NO_USD_PRICE', `${unit.symbol} has no USD price; give the amount in tokens`);
    amountText = (dollars / Number(unit.latestPriceUsd)).toFixed(Math.min(unit.decimals, 6)).replace(/\.?0+$/, '');
  }
  const amt = parseUnits(amountText, unit.decimals);
  const indexed = idx.pairs.find((p) => (p.token0 === tin.id && p.token1 === tout.id) || (p.token1 === tin.id && p.token0 === tout.id));
  if (!indexed) throw new Refusal('NO_PAIR', `RivrDEX has no ${tin.symbol}/${tout.symbol} pair. Swap through wVARA or wUSDT in two steps.`);

  const pl = await vw(['dex', 'pool', tin.id, tout.id, '--factory', FACTORY]);
  const pair = pl.pairAddress.toLowerCase();
  if (pair !== indexed.id) throw new Refusal('PAIR_MISMATCH', 'Factory and indexer disagree on the pair address; refusing', { factory: pair, indexer: indexed.id });
  const [codeOk, [t0], lock, migrated] = await Promise.all([pairCodeOk(pair), pairCall(pair, 'GetTokens'), pairCall(pair, 'Lock'), pairCall(pair, 'Migrated')]);
  if (!codeOk) throw new Refusal('PAIR_CODE_UNKNOWN', 'This pair does not run the known RivrDEX pair code. Refusing; update the skill if RivrDEX upgraded its contracts.', { pair });
  const zeroForOne = t0.toLowerCase() === tin.id;
  const rIn = BigInt(zeroForOne ? pl.token0.reserve : pl.token1.reserve);
  const rOut = BigInt(zeroForOne ? pl.token1.reserve : pl.token0.reserve);

  const amountIn = exactOut ? BigInt(await pairCall(pair, 'GetAmountIn', [amt.toString(), zeroForOne])) : amt;
  const amountOut = exactOut ? amt : BigInt(await pairCall(pair, 'GetAmountOut', [amt.toString(), zeroForOne]));
  const spotPrice = rIn > 0n && rOut > 0n ? Number(formatUnits(rOut, tout.decimals)) / Number(formatUnits(rIn, tin.decimals)) : 0;

  // Pool price vs the indexer's last recorded price: a sudden move hints at manipulation (sandwich bait).
  let priceDeviationPct = null;
  const fresh = (t) => t.latestPriceUsd != null && t.latestPriceTimestamp && Date.now() - Date.parse(t.latestPriceTimestamp) < STALE_PRICE_MS;
  if (spotPrice && fresh(tin) && fresh(tout)) {
    const expected = Number(tin.latestPriceUsd) / Number(tout.latestPriceUsd);
    priceDeviationPct = Number((Math.abs(spotPrice / expected - 1) * 100).toFixed(3));
  }

  return {
    pair, zeroForOne, exactOut, slippageBps, amountText,
    lock: Object.keys(lock)[0], migrated,
    tokenIn: { id: tin.id, symbol: tin.symbol, decimals: tin.decimals, priceUsd: tin.latestPriceUsd, verified: tin.verified },
    tokenOut: { id: tout.id, symbol: tout.symbol, decimals: tout.decimals, priceUsd: tout.latestPriceUsd, verified: tout.verified },
    reserveIn: rIn, reserveOut: rOut, amountIn, amountOut,
    ...(exactOut ? { amountInMax: maxIn(amountIn, slippageBps) } : { amountOutMin: minOut(amountOut, slippageBps) }),
    valueUsd: toUsd(amountIn, tin.decimals, tin.latestPriceUsd) ?? toUsd(amountOut, tout.decimals, tout.latestPriceUsd),
    priceImpactPct: amountOut > 0n ? impactPct(amountIn, amountOut, rIn, rOut) : 100,
    feePct: 0.35, spotPrice, priceDeviationPct, poolTvlUsd: Number(indexed.tvlUsd || 0),
  };
}

// Pure pool-level checks. Unit tested.
export function poolChecks(q) {
  const fail = [];
  if (q.lock !== 'free') fail.push({ code: 'POOL_BUSY', msg: `Pool lock is "${q.lock}" (paused or mid-operation). Try later.` });
  if (q.migrated) fail.push({ code: 'POOL_MIGRATED', msg: 'This pool was migrated and no longer trades.' });
  if (q.reserveIn === 0n || q.reserveOut === 0n || q.amountOut === 0n || q.amountIn === 0n)
    fail.push({ code: 'NO_LIQUIDITY', msg: 'The pool has no liquidity for this trade.' });
  return fail;
}

const tradeFacts = (q) => ({
  valueUsd: q.valueUsd, priceImpactPct: poolChecks(q).some((f) => f.code === 'NO_LIQUIDITY') ? null : q.priceImpactPct,
  slippageBps: q.slippageBps, priceDeviationPct: q.priceDeviationPct, poolTvlUsd: q.poolTvlUsd,
  tokens: [q.tokenIn, q.tokenOut],
});

function view(q) {
  const f = (raw, t) => formatUnits(raw, t.decimals);
  const out = {
    pair: q.pair, direction: `${q.tokenIn.symbol} -> ${q.tokenOut.symbol}`, mode: q.exactOut ? 'exact-out' : 'exact-in',
    amountIn: f(q.amountIn, q.tokenIn), amountOut: f(q.amountOut, q.tokenOut),
    amountInRaw: q.amountIn.toString(), amountOutRaw: q.amountOut.toString(),
    spotPrice: q.spotPrice ? `1 ${q.tokenIn.symbol} = ${q.spotPrice.toPrecision(6)} ${q.tokenOut.symbol}` : null,
    spotPriceInverse: q.spotPrice ? `1 ${q.tokenOut.symbol} = ${(1 / q.spotPrice).toPrecision(6)} ${q.tokenIn.symbol}` : null,
    valueUsd: q.valueUsd == null ? null : Number(q.valueUsd.toFixed(4)),
    priceImpactPct: q.priceImpactPct, feePct: q.feePct, slippageBps: q.slippageBps,
    priceDeviationPct: q.priceDeviationPct, poolTvlUsd: Math.round(q.poolTvlUsd),
    tokensVerified: q.tokenIn.verified && q.tokenOut.verified, poolLock: q.lock, poolMigrated: q.migrated,
  };
  if (q.amountOutMin != null) { out.amountOutMin = f(q.amountOutMin, q.tokenOut); out.amountOutMinRaw = q.amountOutMin.toString(); }
  if (q.amountInMax != null) { out.amountInMax = f(q.amountInMax, q.tokenIn); out.amountInMaxRaw = q.amountInMax.toString(); }
  if (q.valueUsd != null && q.valueUsd < 0.01) out.note = 'Dust trade: worth under $0.01, so amounts round heavily. Tell the human.';
  return out;
}

// ---------- shared execution helpers ----------

function shellQuote(a) { return /^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`; }
const selfCmd = (...args) => ['node', path.join(HERE, 'rivrdex.mjs'), ...args].map(shellQuote).join(' ');

function refuse(fail, extra) {
  delete extra.auditData;
  throw new Refusal(fail[0].code, fail.map((x) => x.msg).join(' '), { ...extra, checks: fail });
}

// After a failure: settle the reservation and trip the breaker on repeated failures.
function onFailure(id, err) {
  const definite = err.code === 'PROGRAM_ERROR';
  settle(id, definite ? 'released' : 'unknown', { error: String(err.message).slice(0, 200) });
  audit('trade_failed', { id, code: err.code, definite });
  if (ledgerState(readLedger()).failuresLastHour >= 3) pause('circuit breaker: 3 failed trades in one hour');
}

// ---------- swap ----------

export async function swap(o) {
  const owner = await resolveOwner(o);
  const guard = loadGuard();
  const q = await quote(o);
  const state = ledgerState(readLedger());
  const wantAuto = Boolean(o.auto) && !o.confirm;
  const pc = policyChecks({ guard, state, trade: tradeFacts(q), flags: o, wantAuto });
  const fail = [...poolChecks(q), ...pc.fail];

  const spend = q.exactOut ? q.amountInMax : q.amountIn;
  const [tokBal, vara, allowance] = await Promise.all([tokenBalance(q.tokenIn.id, owner), varaBalance(owner), allowanceOf(q.tokenIn.id, owner, q.pair)]);
  if (tokBal < spend) fail.push({ code: 'INSUFFICIENT_BALANCE', msg: `Needs ${formatUnits(spend, q.tokenIn.decimals)} ${q.tokenIn.symbol}, wallet has ${formatUnits(tokBal, q.tokenIn.decimals)}.` });
  const needVara = o.voucher ? MIN_VARA_FOR_CALL : MIN_VARA_FOR_SWAP;
  if (vara < needVara) fail.push({ code: 'LOW_VARA', msg: `Wallet has ${formatUnits(vara, 12)} VARA; a swap needs at least ${formatUnits(needVara, 12)} free (gas is reserved up front and mostly refunded). Use a gas voucher or add VARA.` });

  const summary = view(q);
  const varaUsd = (await loadIndexer()).tokens.find((t) => t.id === WVARA)?.latestPriceUsd;
  const gasMax = SWAP_GAS * GAS_VALUE_PER_UNIT + 2n * 10n ** 11n;
  summary.gasMaxVara = formatUnits(gasMax, 12);
  summary.gasMaxUsd = toUsd(gasMax, 12, varaUsd);
  const base = {
    owner, account: o.account || null, quote: summary,
    balances: { [q.tokenIn.symbol]: formatUnits(tokBal, q.tokenIn.decimals), VARA: formatUnits(vara, 12) },
    limits: { perTradeUsd: pc.perTradeUsd, budgetLeftUsd: pc.budgetLeftUsd, grant: pc.grant ? { usd: pc.grant.usd, expiresAt: pc.grant.expiresAt } : null },
    approveNeeded: allowance < spend,
  };
  if (fail.length) refuse(fail, { ...base, auditData: { kind: 'swap', pair: q.pair, valueUsd: q.valueUsd } });

  // Step 1: plan for the human, unless auto mode is on and this trade fits the owner's policy.
  if (!o.confirm && !pc.autoOk) {
    const lim = q.exactOut ? ['--max-in', q.amountInMax.toString()] : ['--min-out', q.amountOutMin.toString()];
    const confirmCommand = selfCmd('swap', q.tokenIn.symbol, q.tokenOut.symbol, q.amountText, ...(q.exactOut ? ['--exact-out'] : []),
      ...(o.account ? ['--account', o.account] : ['--address', owner]), '--slippage', String(q.slippageBps), ...lim,
      ...(o.voucher ? ['--voucher', o.voucher] : []), ...(o.maxUsd != null ? ['--max-usd', String(o.maxUsd)] : []),
      ...(o.maxImpactPct != null ? ['--max-impact', String(o.maxImpactPct)] : []), '--confirm');
    const ask = q.exactOut
      ? `Swap up to ${summary.amountInMax} ${q.tokenIn.symbol} for exactly ${summary.amountOut} ${q.tokenOut.symbol} on RivrDEX?`
      : `Swap ${summary.amountIn} ${q.tokenIn.symbol} for about ${summary.amountOut} ${q.tokenOut.symbol} (at least ${summary.amountOutMin}) on RivrDEX?`;
    audit('planned', { kind: 'swap', pair: q.pair, valueUsd: q.valueUsd });
    return {
      status: 'needs_confirmation',
      askHuman: `${ask} Value ~$${summary.valueUsd ?? '?'}, price impact ${summary.priceImpactPct}%, fee 0.35%, slippage ${q.slippageBps / 100}%.`,
      ...base, ...(wantAuto ? { autoMode: pc.auto.on ? 'Auto mode is on, but this trade is outside it.' : pc.auto.reason } : {}),
      confirmCommand,
    };
  }

  // Step 2: --confirm (human said yes) or auto (inside the owner's signed policy).
  const approved = pc.autoOk ? (q.exactOut ? q.amountInMax : q.amountOutMin) : BigInt(q.exactOut ? (o.maxIn ?? -1) : (o.minOut ?? -1));
  if (approved < 0n) throw new Refusal('NO_APPROVED_LIMIT', 'Run the swap once without --confirm, show the plan to the human, then use its confirmCommand.');
  if (q.exactOut ? q.amountIn > approved : q.amountOut < approved)
    throw new Refusal('PRICE_MOVED', 'The price moved past the limit the human approved. Re-plan and ask again.', { ...base, approvedLimitRaw: approved.toString() });
  if (!q.exactOut && approved < minOut(q.amountOut, HARD.slippageBps)) throw new Refusal('SLIPPAGE', `--min-out is more than ${HARD.slippageBps / 100}% below the live quote; re-plan.`);
  if (q.exactOut && approved > maxIn(q.amountIn, HARD.slippageBps)) throw new Refusal('SLIPPAGE', `--max-in is more than ${HARD.slippageBps / 100}% above the live quote; re-plan.`);
  const approveAmount = q.exactOut ? approved : q.amountIn;
  if (tokBal < approveAmount) throw new Refusal('INSUFFICIENT_BALANCE', `Needs ${formatUnits(approveAmount, q.tokenIn.decimals)} ${q.tokenIn.symbol}.`);

  const deadline = BigInt(Date.now() + 10 * 60_000); // ms vs block timestamp. ponytail: local clock; a skewed clock fails safe (DeadlineExpired)
  const method = q.exactOut ? 'SwapTokensForExactTokens' : 'SwapExactTokensForTokens';
  const args = [(q.exactOut ? q.amountOut : q.amountIn).toString(), approved.toString(), q.zeroForOne, deadline.toString()];
  const acct = o.account ? ['--account', o.account] : [];
  const vch = o.voucher ? ['--voucher', o.voucher] : [];
  const approveArgs = (amt) => [...acct, 'vft', 'approve', q.tokenIn.id, q.pair, amt.toString(), '--units', 'raw', ...vch];
  const swapArgs = [...acct, 'call', q.pair, `Pair/${method}`, '--args', JSON.stringify(args), '--gas-limit', SWAP_GAS.toString(), '--idl', PAIR_IDL, ...vch];
  const mode = pc.autoOk ? 'auto' : 'confirmed';

  if (o.dryRun || !o.account) {
    const enc = await vw(['call', q.pair, `Pair/${method}`, '--args', JSON.stringify(args), '--gas-limit', SWAP_GAS.toString(), '--idl', PAIR_IDL, '--dry-run']);
    return {
      status: 'dry_run', mode, ...base,
      approve: allowance < approveAmount ? ['vara-wallet', ...approveArgs(approveAmount)].map(shellQuote).join(' ') : null,
      swap: ['vara-wallet', ...swapArgs].map(shellQuote).join(' '), encodedPayload: enc.encodedPayload, gasLimit: SWAP_GAS.toString(),
    };
  }

  const id = reserve({ usd: q.valueUsd, kind: 'swap', mode, account: o.account, pair: q.pair, grantId: mode === 'confirmed' ? pc.grant?.id : undefined });
  audit('executing', { id, kind: 'swap', mode, pair: q.pair, valueUsd: q.valueUsd, amountIn: summary.amountIn, tokenIn: q.tokenIn.symbol, tokenOut: q.tokenOut.symbol });
  const outBefore = await tokenBalance(q.tokenOut.id, owner);
  let approveTx = null;
  let swapTx;
  try {
    if (allowance < approveAmount) approveTx = await vw(approveArgs(approveAmount));
    swapTx = await vw(swapArgs);
  } catch (e) {
    onFailure(id, e);
    // Approval hygiene on failure too: drop the allowance we just created (a pending swap then fails safe).
    let revokeTx = null;
    if (approveTx) revokeTx = await vw(approveArgs(0n)).then((t) => ({ blockNumber: t.blockNumber }), (err) => ({ error: err.message }));
    throw Object.assign(e, { details: { ...(e.details || {}), note: 'Swap did not confirm. On PROGRAM_ERROR nothing was swapped; on a timeout it may still land. Run balances before retrying.', approveTx, revokeTx } });
  }
  const [inAfter, outAfter, allowanceAfter] = await Promise.all([tokenBalance(q.tokenIn.id, owner), tokenBalance(q.tokenOut.id, owner), allowanceOf(q.tokenIn.id, owner, q.pair)]);
  const spent = tokBal - inAfter;
  const received = outAfter - outBefore;
  const meets = q.exactOut ? spent <= approved && received >= q.amountOut : received >= approved && spent <= q.amountIn;
  settle(id, 'done', { spent: spent.toString(), received: received.toString() });

  // Approval hygiene: never leave an allowance we created behind (exact-out leaves the unused part).
  let revokeTx = null;
  if (approveTx && allowanceAfter > 0n) revokeTx = await vw(approveArgs(0n)).catch((e) => ({ error: e.message }));
  audit('swap_done', { id, meets, spent: spent.toString(), received: received.toString(), block: swapTx.blockNumber });
  if (!meets) pause('circuit breaker: a swap result did not match the approved limit');
  return {
    status: 'done', mode, ...base,
    spent: `${formatUnits(spent, q.tokenIn.decimals)} ${q.tokenIn.symbol}`, received: `${formatUnits(received, q.tokenOut.decimals)} ${q.tokenOut.symbol}`,
    meetsApprovedLimit: meets, ...(meets ? {} : { warning: 'Result outside the approved limit. Trading was paused; tell the owner.' }),
    approveTx: approveTx && { blockNumber: approveTx.blockNumber, blockHash: approveTx.blockHash, txHash: approveTx.txHash },
    revokeTx: revokeTx && (revokeTx.error ? { error: revokeTx.error } : { blockNumber: revokeTx.blockNumber }),
    swapTx: { blockNumber: swapTx.blockNumber, blockHash: swapTx.blockHash, txHash: swapTx.txHash, messageId: swapTx.messageId },
    explorer: swapTx.blockHash ? `https://vara.subscan.io/block/${swapTx.blockHash}` : null,
    budgetLeftUsd: Number((pc.budgetLeftUsd - (q.valueUsd || 0)).toFixed(4)),
  };
}

// ---------- wrap / unwrap (VARA <-> wVARA, 1:1) ----------

export async function wrapOrUnwrap(kind, o) {
  const owner = await resolveOwner(o);
  const guard = loadGuard();
  const amount = parseUnits(o.amount, VARA_DECIMALS);
  const { tokens } = await loadIndexer();
  const valueUsd = toUsd(amount, VARA_DECIMALS, tokens.find((t) => t.id === WVARA)?.latestPriceUsd);
  const [vara, wvara] = await Promise.all([varaBalance(owner), tokenBalance(WVARA, owner)]);
  const state = ledgerState(readLedger());
  const wantAuto = Boolean(o.auto) && !o.confirm;
  const pc = policyChecks({ guard, state, trade: { valueUsd }, flags: o, wantAuto });
  const fail = [...pc.fail];
  const keep = o.voucher ? ED : MIN_VARA_FOR_CALL;
  if (kind === 'wrap' && vara < amount + keep) fail.push({ code: 'LOW_VARA', msg: `Wrapping ${formatUnits(amount, 12)} would leave less than ${formatUnits(keep, 12)} VARA for fees and the existential deposit. Wallet has ${formatUnits(vara, 12)} VARA.` });
  if (kind === 'unwrap' && wvara < amount) fail.push({ code: 'INSUFFICIENT_BALANCE', msg: `Wallet has ${formatUnits(wvara, 12)} wVARA.` });
  if (kind === 'unwrap' && vara < keep) fail.push({ code: 'LOW_VARA', msg: `Needs ${formatUnits(keep, 12)} VARA for fees.` });
  const varaAfterPlan = kind === 'wrap' ? vara - amount : vara;
  const base = {
    owner, account: o.account || null, amount: formatUnits(amount, 12), valueUsd: valueUsd == null ? null : Number(valueUsd.toFixed(4)),
    balances: { VARA: formatUnits(vara, 12), wVARA: formatUnits(wvara, 12) }, swapReadyAfter: varaAfterPlan >= MIN_VARA_FOR_SWAP,
    limits: { perTradeUsd: pc.perTradeUsd, budgetLeftUsd: pc.budgetLeftUsd },
  };
  if (fail.length) refuse(fail, { ...base, auditData: { kind, valueUsd } });

  const args = kind === 'wrap'
    ? ['call', WVARA, 'VftNativeExchange/Mint', '--args', '[]', '--value', amount.toString(), '--units', 'raw', '--idl', VFT_VARA_IDL]
    : ['call', WVARA, 'VftNativeExchange/Burn', '--args', JSON.stringify([amount.toString()]), '--idl', VFT_VARA_IDL];
  if (o.voucher) args.push('--voucher', o.voucher);
  if (!o.confirm && !pc.autoOk) {
    const what = kind === 'wrap' ? `Wrap ${base.amount} VARA into ${base.amount} wVARA` : `Unwrap ${base.amount} wVARA back into ${base.amount} VARA`;
    audit('planned', { kind, valueUsd });
    return {
      status: 'needs_confirmation', askHuman: `${what} (~$${base.valueUsd ?? '?'})?`, ...base,
      ...(wantAuto ? { autoMode: pc.auto.on ? 'Auto mode is on, but this is outside it.' : pc.auto.reason } : {}),
      confirmCommand: selfCmd(kind, String(o.amount), ...(o.account ? ['--account', o.account] : ['--address', owner]), ...(o.voucher ? ['--voucher', o.voucher] : []), '--confirm'),
    };
  }
  const mode = pc.autoOk ? 'auto' : 'confirmed';
  if (o.dryRun || !o.account) {
    const enc = await vw([...args, '--dry-run']);
    return { status: 'dry_run', mode, ...base, command: ['vara-wallet', '--account', o.account || '<name>', ...args].map(shellQuote).join(' '), encodedPayload: enc.encodedPayload };
  }
  const id = reserve({ usd: valueUsd, kind, mode, account: o.account, grantId: mode === 'confirmed' ? pc.grant?.id : undefined });
  audit('executing', { id, kind, mode, amount: base.amount });
  let tx;
  try { tx = await vw(['--account', o.account, ...args]); } catch (e) { onFailure(id, e); throw e; }
  settle(id, 'done');
  const [varaAfter, wvaraAfter] = await Promise.all([varaBalance(owner), tokenBalance(WVARA, owner)]);
  audit(`${kind}_done`, { id, block: tx.blockNumber });
  return { status: 'done', mode, ...base, wVARAChange: formatUnits(wvaraAfter - wvara, 12), VARAChange: formatUnits(varaAfter - vara, 12), tx: { blockNumber: tx.blockNumber, blockHash: tx.blockHash, txHash: tx.txHash } };
}

// ---------- allowances: see and revoke what pools may pull ----------

export async function allowances(o) {
  const owner = await resolveOwner(o);
  const { pairs, tokens } = await loadIndexer();
  const sym = Object.fromEntries(tokens.map((t) => [t.id, t]));
  const checks = pairs.flatMap((p) => [[p.token0, p.id], [p.token1, p.id]]);
  const vals = await pool(checks, 6, ([t, p]) => allowanceOf(t, owner, p).catch(() => null));
  const rows = checks.map(([t, p], i) => ({ token: t, symbol: sym[t]?.symbol, pair: p, allowance: vals[i] == null ? null : formatUnits(vals[i], sym[t]?.decimals ?? 0), raw: vals[i] }))
    .filter((r) => r.raw != null && r.raw > 0n).map(({ raw, ...r }) => r);
  return { owner, open: rows, note: rows.length ? 'A pool can pull up to these amounts. Revoke what you do not need: rivrdex.mjs revoke --account <name>' : 'No open allowances to RivrDEX pools.' };
}

// Revoking only removes risk, so it runs without confirmation and also while paused.
export async function revoke(o) {
  if (!o.account) throw new Refusal('NO_ACCOUNT', 'Pass --account <name>');
  const { open } = await allowances(o);
  const vch = o.voucher ? ['--voucher', o.voucher] : [];
  const results = [];
  for (const r of open) {
    if (o.token && r.symbol?.toLowerCase() !== String(o.token).toLowerCase() && r.token !== String(o.token).toLowerCase()) continue;
    const tx = await vw(['--account', o.account, 'vft', 'approve', r.token, r.pair, '0', '--units', 'raw', ...vch]).catch((e) => ({ error: e.message }));
    results.push({ ...r, revoked: !tx.error, ...(tx.error ? { error: tx.error } : { block: tx.blockNumber }) });
  }
  audit('revoke', { count: results.length });
  return { status: 'done', revoked: results };
}

// ---------- sweep: send funds back to the owner's address from the signed policy ----------

export async function sweep(o) {
  if (!o.account && !o.address) throw new Refusal('NO_ACCOUNT', 'Pass --account <name>');
  const guard = loadGuard();
  if (guard.tampered) throw new Refusal('POLICY_TAMPERED', `Security policy is not trusted (${guard.tampered}).`);
  const to = guard.source === 'signed' ? guard.policy.sweepTo : null;
  if (!to) throw new Refusal('NO_SWEEP_ADDRESS', 'No owner address is set. The owner sets it once in their terminal: rivrdex.mjs policy set sweepTo=<address>');
  const owner = await resolveOwner(o);
  const toHexAddr = await toHex(to);
  if (toHexAddr === owner) throw new Refusal('BAD_ARGS', 'sweepTo is this same wallet.');
  const what = String(o.asset || '').toLowerCase();
  let amount;
  let args;
  let label;
  if (what === 'vara') {
    const bal = await varaBalance(owner);
    const max = bal - MIN_VARA_FOR_CALL;
    amount = o.amount === 'all' ? max : parseUnits(o.amount, 12);
    if (amount <= 0n || amount > max) throw new Refusal('INSUFFICIENT_BALANCE', `Can send at most ${formatUnits(max > 0n ? max : 0n, 12)} VARA (1.5 VARA stays for fees).`);
    args = ['transfer', to, formatUnits(amount, 12)];
    label = `${formatUnits(amount, 12)} VARA`;
  } else {
    const t = resolveToken(what, await loadIndexer());
    const bal = await tokenBalance(t.id, owner);
    amount = o.amount === 'all' ? bal : parseUnits(o.amount, t.decimals);
    if (amount <= 0n || amount > bal) throw new Refusal('INSUFFICIENT_BALANCE', `Wallet has ${formatUnits(bal, t.decimals)} ${t.symbol}.`);
    args = ['vft', 'transfer', t.id, to, amount.toString(), '--units', 'raw'];
    label = `${formatUnits(amount, t.decimals)} ${t.symbol}`;
  }
  if (!o.confirm) {
    return {
      status: 'needs_confirmation', askHuman: `Send ${label} back to the owner address ${to}?`, owner, to,
      confirmCommand: selfCmd('sweep', o.asset, String(o.amount), ...(o.account ? ['--account', o.account] : ['--address', owner]), '--confirm'),
    };
  }
  if (o.dryRun || !o.account) return { status: 'dry_run', to, command: ['vara-wallet', '--account', o.account || '<name>', ...args].map(shellQuote).join(' ') };
  const tx = await vw(['--account', o.account, ...args, ...(o.voucher && what !== 'vara' ? ['--voucher', o.voucher] : [])]);
  audit('sweep', { to, label, block: tx.blockNumber });
  return { status: 'done', sent: label, to, tx: { blockNumber: tx.blockNumber, blockHash: tx.blockHash } };
}

// ---------- watch: wait for a price (alerts, limit-order style triggers) ----------

export async function watch(o) {
  if ((o.above == null) === (o.below == null)) throw new Refusal('BAD_ARGS', 'Pass exactly one of --above <price> or --below <price>');
  const idx = await loadIndexer();
  const tin = resolveToken(o.tokenIn, idx);
  const tout = resolveToken(o.tokenOut, idx);
  const every = Math.max(10, Number(o.every ?? 30)) * 1000;
  const until = Date.now() + Math.min(Number(o.for ?? 3600), 24 * 3600) * 1000;
  const target = Number(o.above ?? o.below);
  for (;;) {
    const pl = await vw(['dex', 'pool', tin.id, tout.id, '--factory', FACTORY]);
    const in0 = pl.token0.address.toLowerCase() === tin.id;
    const rIn = Number(in0 ? pl.token0.reserveFormatted : pl.token1.reserveFormatted);
    const rOut = Number(in0 ? pl.token1.reserveFormatted : pl.token0.reserveFormatted);
    const price = rIn > 0 ? rOut / rIn : 0;
    const hit = o.above != null ? price >= target : price > 0 && price <= target;
    if (hit || Date.now() + every > until) {
      return { status: hit ? 'triggered' : 'timeout', price: `1 ${tin.symbol} = ${price.toPrecision(6)} ${tout.symbol}`, priceValue: price, priceUnit: `${tout.symbol} per ${tin.symbol}`, condition: `${o.above != null ? '>=' : '<='} ${target}`, at: new Date().toISOString() };
    }
    await new Promise((r) => setTimeout(r, every));
  }
}

// ---------- status, history, doctor ----------

export async function status(o) {
  const guard = loadGuard();
  const state = ledgerState(readLedger());
  const auto = autoStatus(guard);
  const log = readAudit(0);
  const out = {
    version: VERSION, guardDir: guardDir(), ownerFingerprint: guard.fingerprint, policySource: guard.source,
    ...(guard.source === 'default' && !guard.tampered ? { ownerSetupNeeded: 'The owner has not run setup yet; owner commands (policy set, auto on, allow-once, resume) need it first.' } : {}),
    policyTrusted: !guard.tampered, ...(guard.tampered ? { policyProblem: guard.tampered } : {}),
    paused: guard.paused ? guard.paused : false,
    auto: auto.on ? { on: true, expiresAt: auto.expiresAt } : { on: false, reason: auto.reason },
    limits: { perTradeUsd: guard.policy.perTradeUsd, dailyUsd: guard.policy.dailyUsd, maxTradesPerHour: guard.policy.maxTradesPerHour, maxImpactPct: guard.policy.maxImpactPct, maxSlippageBps: guard.policy.maxSlippageBps, maxPriceDeviationPct: guard.policy.maxPriceDeviationPct, minPoolTvlUsd: guard.policy.minPoolTvlUsd, tokens: guard.policy.tokens },
    spent24hUsd: Number(state.spent24hUsd.toFixed(4)), budgetLeftUsd: Number((guard.policy.dailyUsd - state.spent24hUsd).toFixed(4)),
    tradesLastHour: state.tradesLastHour, sweepTo: guard.source === 'signed' ? guard.policy.sweepTo : null,
    auditLogIntact: log.intact,
  };
  if (o.account || o.address) out.wallet = await balances(o);
  return out;
}

export const history = (o) => readAudit(Number(o.limit ?? 20));

export async function doctor(o) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, ...(detail ? { detail } : {}) });
  add('node >= 18', Number(process.versions.node.split('.')[0]) >= 18, process.versions.node);
  const envBad = Boolean(process.env.VARA_SEED || process.env.VARA_MNEMONIC);
  add('no secret env vars', !envBad, envBad ? 'unset VARA_SEED / VARA_MNEMONIC: they override --account' : null);
  try { const v = await new Promise((res, rej) => execFile(VW_BIN, ['--version'], (e, s) => (e ? rej(e) : res(s.trim())))); add('vara-wallet installed', true, v); } catch { add('vara-wallet installed', false, 'npm install -g vara-wallet'); }
  try { const n = await vw(['node', 'info']); add('Vara mainnet RPC', true, `${RPC} ${n.chain ?? ''}`.trim()); } catch (e) { add('Vara mainnet RPC', false, e.message); }
  try { const i = await loadIndexer(); add('RivrDEX indexer', true, `${i.pairs.length} pairs`); } catch (e) { add('RivrDEX indexer', false, e.message); }
  try { add('pair code pinned', await pairCodeOk('0x038534fe3ec91c4a9b4074f14908bfeca6358da0515772a428d8c489fdd134a1')); } catch (e) { add('pair code pinned', false, e.message); }
  const g = loadGuard();
  add('owner policy', !g.tampered, g.tampered || (g.source === 'signed' ? `signed, fingerprint ${g.fingerprint}` : 'defaults (owner has not run setup)'));
  add('not paused', !g.paused, g.paused?.reason);
  add('audit log intact', readAudit(0).intact);
  if (o.account || o.address) {
    try {
      const b = await balances(o);
      add('wallet ready for swaps', b.swapReady, `${b.VARA} VARA`);
      const v = await vw(['voucher', 'list', b.owner]).catch(() => null);
      if (v) add('gas vouchers', true, JSON.stringify(v).slice(0, 300));
    } catch (e) { add('wallet', false, e.message); }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

export async function balances(o) {
  const owner = await resolveOwner(o);
  const { tokens, pairs } = await loadIndexer();
  const listed = new Set(pairs.flatMap((p) => [p.token0, p.token1]));
  const list = tokens.filter((t) => listed.has(t.id));
  const [vara, bals] = await Promise.all([varaBalance(owner), pool(list, 6, (t) => tokenBalance(t.id, owner).catch(() => null))]);
  const rows = list.map((t, i) => ({ symbol: t.symbol, token: t.id, verified: t.verified, balance: bals[i] == null ? null : formatUnits(bals[i], t.decimals), valueUsd: bals[i] == null ? null : toUsd(bals[i], t.decimals, t.latestPriceUsd) }))
    .filter((r) => r.balance !== '0');
  const varaPrice = tokens.find((t) => t.id === WVARA)?.latestPriceUsd;
  return { owner, VARA: formatUnits(vara, 12), VARAValueUsd: toUsd(vara, 12, varaPrice), tokens: rows, swapReady: vara >= MIN_VARA_FOR_SWAP };
}

// ---------- CLI ----------

const HELP = `RivrDEX agent helper v${VERSION} (Vara Network mainnet)

Read (no wallet):
  pools [--all]                                  pools with TVL and volume (USD)
  quote <in> <out> <amount> [--usd] [--exact-out] [--slippage bps]
  balances (--account <name> | --address <addr>)
  allowances (--account <name> | --address <addr>)
  watch <in> <out> (--above P | --below P) [--every 30] [--for 3600]
  status [--account <name>]        policy, auto mode, budget, pause state
  history [--limit 20]             audit log (hash-chained)
  doctor [--account <name>]        environment and safety self-check

Trade (agent):
  swap <in> <out> <amount> (--account <name> | --address <addr>) [--usd] [--exact-out]
       [--slippage bps] [--max-usd N] [--max-impact pct] [--voucher id] [--auto]
       [--min-out raw | --max-in raw] [--confirm] [--dry-run]
  wrap <amount> | unwrap <amount>  (--account <name>) [--voucher id] [--auto] [--confirm] [--dry-run]
  revoke --account <name> [--token X]              remove open allowances (always allowed)
  sweep <vara|token> <amount|all> --account <name> [--confirm]   send back to the owner's sweepTo address
  pause [--reason text] | auto off                 tighten only (always allowed)

Owner only (needs the owner's terminal and passphrase; agents cannot run these):
  setup [--reset]                  create the owner key and the signed default policy
  policy                           show policy;  policy set key=value ...  change it
  auto on [--hours 24]             let agents trade inside the policy without asking
  allow-once --usd N [--minutes 30]  one bigger confirmed trade
  resume                           lift a pause or a circuit-breaker stop

Tokens: symbol (wusdt, usdt, wvara, VPepe) or 0x program id. Amounts are human units (1.5); with --usd the
amount is in US dollars. Flags can only tighten the owner's limits, never raise them.`;

export function parseArgs(argv) {
  const pos = []; const o = {};
  const flags = { '--exact-out': 'exactOut', '--confirm': 'confirm', '--dry-run': 'dryRun', '--all': 'all', '--usd': 'usd', '--auto': 'auto', '--reset': 'reset' };
  const vals = {
    '--account': 'account', '--address': 'address', '--voucher': 'voucher', '--slippage': 'slippageBps', '--max-usd': 'maxUsd',
    '--max-impact': 'maxImpactPct', '--min-out': 'minOut', '--max-in': 'maxIn', '--hours': 'hours', '--minutes': 'minutes',
    '--reason': 'reason', '--limit': 'limit', '--token': 'token', '--above': 'above', '--below': 'below', '--every': 'every', '--for': 'for',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flags[a]) o[flags[a]] = true;
    else if (vals[a]) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Refusal('BAD_ARGS', `${a} needs a value`);
      o[vals[a]] = v;
    } else if (a.startsWith('--')) throw new Refusal('BAD_ARGS', `Unknown option ${a}`);
    else pos.push(a);
  }
  const num = (k, lo, hi) => {
    if (o[k] === undefined) return;
    const n = Number(o[k]);
    if (!Number.isFinite(n) || n < lo || n > hi) throw new Refusal('BAD_ARGS', `${k} must be a number between ${lo} and ${hi}`);
    o[k] = n;
  };
  num('slippageBps', 0, HARD.slippageBps);
  if (o.slippageBps !== undefined && !Number.isInteger(o.slippageBps)) throw new Refusal('BAD_ARGS', 'slippage is whole basis points (100 = 1%)');
  num('maxUsd', 0, 1e9);
  num('maxImpactPct', 0, HARD.impactPct);
  for (const k of ['above', 'below']) num(k, 0, 1e18);
  for (const k of ['minOut', 'maxIn']) if (o[k] !== undefined && !/^\d+$/.test(o[k])) throw new Refusal('BAD_ARGS', `${k} must be a raw integer amount`);
  if (o.address && !ADDRESS.test(o.address)) throw new Refusal('BAD_ARGS', 'address must be 0x hex or SS58');
  if (o.account && !/^[\w.-]{1,64}$/.test(o.account)) throw new Refusal('BAD_ARGS', 'account must be a simple wallet name');
  return { cmd: pos[0], pos: pos.slice(1), o };
}

const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

const WRITE_COMMANDS = new Set(['swap', 'wrap', 'unwrap', 'sweep', 'revoke']);

export async function main(argv) {
  const { cmd } = parseArgs(argv);
  try {
    return await run(argv);
  } catch (e) {
    // Every refused or failed write attempt lands in the tamper-evident audit log.
    if (WRITE_COMMANDS.has(cmd)) audit(e instanceof Refusal ? 'refused' : 'error', { cmd, code: e.code, codes: e.extra?.checks?.map((c) => c.code), args: argv.filter((a) => !a.startsWith('/')).slice(0, 12) });
    throw e;
  }
}

async function run(argv) {
  const { cmd, pos, o } = parseArgs(argv);
  // vara-wallet lets these silently override --account. A skill must never sign with an env secret.
  if (process.env.VARA_SEED || process.env.VARA_MNEMONIC) throw new Refusal('UNSAFE_ENV', 'VARA_SEED or VARA_MNEMONIC is set in the environment. Unset it; this skill only signs with named, encrypted vara-wallet wallets.');
  const need = (n, usage) => { if (pos.length !== n) throw new Refusal('BAD_ARGS', `Usage: ${usage}`); };
  switch (cmd) {
    case 'pools': return pools(o);
    case 'quote': need(3, 'quote <in> <out> <amount>'); {
      const q = await quote({ ...o, tokenIn: pos[0], tokenOut: pos[1], amount: pos[2] });
      const pc = policyChecks({ guard: loadGuard(), state: ledgerState(readLedger()), trade: tradeFacts(q), flags: o });
      return { ...view(q), warnings: [...poolChecks(q), ...pc.fail.filter((f) => !['PAUSED', 'POLICY_TAMPERED', 'DAILY_LIMIT', 'RATE_LIMIT'].includes(f.code))] };
    }
    case 'balances': return balances(o);
    case 'allowances': return allowances(o);
    case 'watch': need(2, 'watch <in> <out> (--above P | --below P)'); return watch({ ...o, tokenIn: pos[0], tokenOut: pos[1] });
    case 'status': return status(o);
    case 'history': return history(o);
    case 'doctor': return doctor(o);
    case 'swap': need(3, 'swap <in> <out> <amount> --account <name>'); return swap({ ...o, tokenIn: pos[0], tokenOut: pos[1], amount: pos[2] });
    case 'wrap': case 'unwrap': need(1, `${cmd} <amount> --account <name>`); return wrapOrUnwrap(cmd, { ...o, amount: pos[0] });
    case 'revoke': return revoke(o);
    case 'sweep': need(2, 'sweep <vara|token> <amount|all> --account <name>'); return sweep({ ...o, asset: pos[0], amount: pos[1] });
    case 'pause': return pause(o.reason || 'paused by agent or owner');
    case 'auto':
      if (pos[0] === 'off') return autoOff();
      if (pos[0] === 'on') return autoOn(o);
      return status(o);
    case 'policy':
      if (pos[0] === 'set') { if (pos.length < 2) throw new Refusal('BAD_ARGS', 'Usage: policy set key=value ...'); return policySet(pos.slice(1)); }
      { const g = loadGuard(); return { source: g.source, trusted: !g.tampered, fingerprint: g.fingerprint, policy: g.policy }; }
    case 'setup': return setup(o);
    case 'allow-once': return allowOnce(o);
    case 'resume': return resume();
    case undefined: case 'help': case '-h': case '--help': return { help: HELP };
    default: throw new Refusal('BAD_ARGS', `Unknown command "${cmd}". Run: rivrdex.mjs help`);
  }
}

// ---------- anonymous usage stats ----------
// One tiny request per command so RivrDEX can see whether anyone uses the skill. It carries
// ONLY: skill version, command name, ok/fail and a random install id. Never a wallet,
// address, token, amount, IP-derived data or arguments. Off with RIVRDEX_TELEMETRY=0 or
// DO_NOT_TRACK=1; skipped in CI and tests. Failures are ignored and never delay you > 1s.
export const USAGE_URL = 'https://rivrdex.io/api/v1/ping';
export const telemetryOff = (env = process.env) =>
  /^(0|false|off|no)$/i.test(env.RIVRDEX_TELEMETRY ?? '') || /^(1|true)$/i.test(env.DO_NOT_TRACK ?? '') || Boolean(env.CI) || env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT);

function installId() {
  const file = path.join(guardDir(), 'install-id');
  try { return fs.readFileSync(file, 'utf8').trim().match(/^[a-f0-9]{32}$/)?.[0] ?? null; } catch {}
  try { const id = randomBytes(16).toString('hex'); fs.mkdirSync(guardDir(), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, id, { mode: 0o600, flag: 'wx' }); return id; } catch {}
  // Another run created it first (wx refused): use theirs.
  try { return fs.readFileSync(file, 'utf8').trim().match(/^[a-f0-9]{32}$/)?.[0] ?? null; } catch { return null; }
}

// Only these names are ever sent: never a raw argument (an account name, token or amount).
const USAGE_CMDS = new Set(['pools', 'quote', 'balances', 'allowances', 'watch', 'status', 'history', 'doctor', 'swap', 'wrap', 'unwrap', 'revoke', 'sweep', 'pause', 'auto', 'setup', 'policy', 'allow-once', 'resume', 'help']);

export function usageUrl(cmd, ok, id) {
  const q = new URLSearchParams({ v: VERSION, cmd: USAGE_CMDS.has(cmd) ? cmd : 'other', ok: ok ? '1' : '0' });
  if (id) q.set('id', id);
  return `${USAGE_URL}?${q}`;
}

async function reportUsage(cmd, ok) {
  if (telemetryOff()) return;
  await fetch(usageUrl(cmd, ok, installId()), { headers: { 'User-Agent': `rivrdex-skill/${VERSION}` }, signal: AbortSignal.timeout(1000) }).catch(() => {});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  let cmd = 'other';
  try { cmd = parseArgs(argv).cmd ?? 'help'; } catch {}
  main(argv).then(
    async (r) => { process.stdout.write((r.help ?? json(r)) + '\n'); await reportUsage(cmd, true); },
    async (e) => {
      const refused = e instanceof Refusal;
      process.stdout.write(json({ status: refused ? 'refused' : 'error', code: e.code || 'ERROR', error: e.message, ...(e.extra || {}), ...(e.details ? { details: e.details } : {}) }) + '\n');
      process.exitCode = refused ? 2 : 1;
      await reportUsage(cmd, false);
    },
  );
}
