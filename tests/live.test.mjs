// Read-only mainnet tests. Nothing is signed or sent.
//   RIVRDEX_LIVE=1 node --test tests/live.test.mjs
// Needs vara-wallet in PATH (or VARA_WALLET_BIN) and network access.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { getAmountOut, getAmountIn, vw, WVARA } from '../skills/rivrdex/scripts/rivrdex.mjs';
import * as G from '../skills/rivrdex/scripts/guard.mjs';

// Never touch the real ~/.rivrdex: every run gets a fresh guard directory (inherited by the CLI).
process.env.RIVRDEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'rivrdex-live-'));

const live = process.env.RIVRDEX_LIVE === '1';
const opts = { skip: !live && 'set RIVRDEX_LIVE=1', timeout: 600_000 };
const SKILL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'rivrdex');
const CLI = path.join(SKILL, 'scripts', 'rivrdex.mjs');
const PAIR = '0x038534fe3ec91c4a9b4074f14908bfeca6358da0515772a428d8c489fdd134a1';
const TREASURY = '0xcce626556d90936f71051df6b3f70232581ac6e0b33efd1242dd722f9d2a6258'; // holds VARA, no wVARA

const run = (...args) => new Promise((resolve) => {
  execFile('node', [CLI, ...args], { maxBuffer: 32 << 20 }, (err, stdout) => {
    resolve({ code: err ? err.code : 0, out: JSON.parse(stdout) });
  });
});

// A real holder with >= 13 VARA and >= 20 wVARA, found at run time from wVARA's public allowance list.
let holder;
async function findHolder() {
  if (holder) return holder;
  const idl = path.join(SKILL, 'assets', 'vft-vara.idl');
  const { result } = await vw(['call', WVARA, 'VftExtension/Allowances', '--args', '[0, 200]', '--idl', idl]);
  const owners = [...new Set(result.map(([[owner, spender]]) => spender.toLowerCase() === PAIR && owner))].filter(Boolean);
  for (const o of owners) {
    const [v, w] = await Promise.all([vw(['balance', o]), vw(['vft', 'balance', WVARA, o])]);
    if (BigInt(v.balanceRaw) >= 13n * 10n ** 12n && BigInt(w.balanceRaw) >= 20n * 10n ** 12n) return (holder = o);
  }
  throw new Error('no suitable public holder found');
}

test('pools: main pair listed first with real TVL', opts, async () => {
  const { code, out } = await run('pools');
  assert.equal(code, 0);
  assert.equal(out.pools[0].pair, PAIR);
  assert.ok(out.pools[0].tvlUsd > 100);
  assert.ok(out.pools.every((p) => p.tvlUsd > 0));
  const all = await run('pools', '--all');
  assert.equal(all.out.pools.length, out.pools.length + out.hiddenEmptyPools);
});

test('quote: on-chain answer equals the local contract formula on live reserves', opts, async () => {
  const [{ out: q }, pool] = await Promise.all([run('quote', 'usdt', 'wvara', '1'), vw(['dex', 'pool', 'wvara', 'usdt', '--factory', '0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21'])]);
  const local = getAmountOut(1_000_000n, BigInt(pool.token1.reserve), BigInt(pool.token0.reserve));
  assert.equal(BigInt(q.amountOutRaw), local);
  assert.equal(BigInt(q.amountOutMinRaw), (local * 9900n) / 10000n, 'min out = 1% under the on-chain quote');
  assert.equal(q.poolLock, 'free');
  assert.equal(q.poolMigrated, false);
  assert.deepEqual(q.warnings, []);
});

test('quote exact-out equals local getAmountIn', opts, async () => {
  const [{ out: q }, pool] = await Promise.all([run('quote', 'wvara', 'usdt', '1', '--exact-out'), vw(['dex', 'pool', 'wvara', 'usdt', '--factory', '0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21'])]);
  const local = getAmountIn(1_000_000n, BigInt(pool.token0.reserve), BigInt(pool.token1.reserve));
  assert.equal(BigInt(q.amountInRaw), local, 'on-chain GetAmountIn = local formula');
  assert.equal(BigInt(q.amountInMaxRaw), (local * 10100n + 9999n) / 10000n);
});

test('quote: precise spot price both ways, dust note on tiny trades', opts, async () => {
  const q = (await run('quote', 'wvara', 'usdt', '1')).out;
  const [, a] = q.spotPrice.match(/= ([\d.e-]+) WUSDT/);
  const [, b] = q.spotPriceInverse.match(/= ([\d.e+]+) WVARA/);
  assert.ok(Math.abs(Number(a) * Number(b) - 1) < 1e-4, 'inverse prices agree');
  assert.match(q.note, /^Dust trade/);
  assert.equal((await run('quote', 'usdt', 'wvara', '5')).out.note, undefined);
});

test('--usd converts dollars to a token amount; the confirm command holds the token amount', opts, async () => {
  const q = (await run('quote', 'usdt', 'wvara', '2', '--usd')).out;
  assert.equal(q.amountIn, '2', 'wUSDT is $1');
  const w = (await run('quote', 'wvara', 'usdt', '1', '--usd')).out;
  assert.ok(Math.abs(w.valueUsd - 1) < 0.01, `about $1, got ${w.valueUsd}`);
  const big = (await run('swap', 'wvara', 'usdt', '500', '--usd', '--address', PAIR)).out;
  assert.ok(big.checks.some((c) => c.code === 'SIZE_LIMIT'));
  const addr = await findHolder();
  const plan = (await run('swap', 'wvara', 'usdt', '0.002', '--usd', '--address', addr)).out;
  assert.equal(plan.status, 'needs_confirmation', JSON.stringify(plan).slice(0, 300));
  assert.ok(!plan.confirmCommand.includes('--usd'));
  assert.match(plan.confirmCommand, new RegExp(`swap WVARA WUSDT ${plan.quote.amountIn.replace('.', '\\.')} `));
  assert.ok(Number(plan.quote.gasMaxVara) > 10 && plan.quote.gasMaxUsd < 1);
});

test('quote: token names resolve the same way', opts, async () => {
  const a = (await run('quote', 'usdt', 'wvara', '1')).out;
  const b = (await run('quote', 'WUSDT', '0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17', '1')).out;
  assert.equal(a.pair, b.pair);
  assert.equal(a.direction, b.direction);
});

const refusals = [
  [['quote', 'vara', 'usdt', '1'], 'NATIVE_VARA'],
  [['quote', 'usdt', 'usdt', '1'], 'SAME_TOKEN'],
  [['quote', 'usdt', 'doge', '1'], 'UNKNOWN_TOKEN'],
  [['quote', 'usdt', 'wvara', '-1'], 'BAD_AMOUNT'],
  [['quote', 'usdt', 'wvara', '0.0000001'], 'BAD_AMOUNT'],
  [['quote', 'vpepe', 'weth', '1'], 'NO_PAIR'],
  [['swap', 'wvara', 'weth', '1', '--address', PAIR], 'NO_LIQUIDITY'],
  [['swap', 'wvara', 'usdt', '100000', '--address', PAIR], 'SIZE_LIMIT'],
  [['swap', 'usdt', 'vpepe', '1', '--address', PAIR], 'TOKEN_NOT_ALLOWED'],
  [['swap', 'wvara', 'usdt', '10', '--address', PAIR, '--slippage', '200'], 'SLIPPAGE'],
  [['sweep', 'vara', 'all', '--address', PAIR], 'NO_SWEEP_ADDRESS'],
  [['swap', 'wvara', 'usdt', '10', '--address', PAIR], 'LOW_VARA'],
  [['swap', 'usdt', 'wvara', '1', '--address', TREASURY], 'INSUFFICIENT_BALANCE'],
  [['swap', 'wvara', 'usdt', '10'], 'NO_ACCOUNT'],
  [['swap', 'wvara', 'usdt', '10', '--slippage', '600', '--address', PAIR], 'BAD_ARGS'],
  [['unwrap', '1', '--address', TREASURY], 'INSUFFICIENT_BALANCE'],
  [['wrap', '5185', '--address', TREASURY], 'LOW_VARA'],
  [['wrap', '100000000', '--address', TREASURY], 'SIZE_LIMIT'],
  [['bogus'], 'BAD_ARGS'],
];
for (const [args, want] of refusals) {
  test(`refuses: ${args.join(' ')} -> ${want}`, opts, async () => {
    const { code, out } = await run(...args);
    assert.equal(out.code, want, JSON.stringify(out).slice(0, 300));
    assert.equal(out.status, 'refused');
    assert.equal(code, 2);
  });
}

test('swap plan -> confirm (dry run) -> guards, from a real holder', opts, async () => {
  const addr = await findHolder();
  const plan = (await run('swap', 'wvara', 'usdt', '10', '--address', addr)).out;
  assert.equal(plan.status, 'needs_confirmation', JSON.stringify(plan).slice(0, 300));
  assert.match(plan.askHuman, /^Swap 10 WVARA for about [\d.]+ WUSDT \(at least [\d.]+\)/);
  const minOut = plan.confirmCommand.match(/--min-out (\d+)/)[1];
  assert.equal(minOut, plan.quote.amountOutMinRaw);

  const dry = (await run('swap', 'wvara', 'usdt', '10', '--address', addr, '--min-out', minOut, '--confirm')).out;
  assert.equal(dry.status, 'dry_run');
  assert.equal(dry.gasLimit, '250000000000', 'fixed gas like app.rivrdex.io');
  assert.match(dry.swap, /Pair\/SwapExactTokensForTokens/);
  assert.match(dry.swap, new RegExp(`"10000000000000","${minOut}",true,"\\d{13}"`), 'approved min-out goes on chain');
  assert.match(dry.encodedPayload, /^0x105061697260537761704578616374546f6b656e73466f72546f6b656e73/, 'Sails route Pair/SwapExactTokensForTokens');

  const moved = (await run('swap', 'wvara', 'usdt', '10', '--address', addr, '--min-out', (BigInt(minOut) * 2n).toString(), '--confirm')).out;
  assert.equal(moved.code, 'PRICE_MOVED');
  const noLimit = (await run('swap', 'wvara', 'usdt', '10', '--address', addr, '--confirm')).out;
  assert.equal(noLimit.code, 'NO_APPROVED_LIMIT');
  const loose = (await run('swap', 'wvara', 'usdt', '10', '--address', addr, '--min-out', '1', '--confirm')).out;
  assert.equal(loose.code, 'SLIPPAGE');
});

test('exact-out plan carries --max-in', opts, async () => {
  const addr = await findHolder();
  const plan = (await run('swap', 'wvara', 'usdt', '0.001', '--exact-out', '--address', addr)).out;
  assert.equal(plan.status, 'needs_confirmation', JSON.stringify(plan).slice(0, 300));
  assert.match(plan.confirmCommand, /--exact-out .*--max-in \d+ --confirm$/);
  const maxIn = plan.confirmCommand.match(/--max-in (\d+)/)[1];
  const dry = (await run('swap', 'wvara', 'usdt', '0.001', '--exact-out', '--address', addr, '--max-in', maxIn, '--confirm')).out;
  assert.equal(dry.status, 'dry_run');
  assert.match(dry.swap, /Pair\/SwapTokensForExactTokens/);
  assert.match(dry.swap, new RegExp(`"1000","${maxIn}",true,`));
});

test('wrap / unwrap plans and dry run', opts, async () => {
  const w = (await run('wrap', '5', '--address', TREASURY)).out;
  assert.equal(w.status, 'needs_confirmation');
  assert.equal(w.askHuman.startsWith('Wrap 5 VARA into 5 wVARA'), true);
  const dry = (await run('wrap', '5', '--address', TREASURY, '--confirm')).out;
  assert.equal(dry.status, 'dry_run');
  assert.match(dry.command, /VftNativeExchange\/Mint --args '\[\]' --value 5000000000000 --units raw/);
  const addr = await findHolder();
  const u = (await run('unwrap', '10', '--address', addr, '--confirm')).out;
  assert.equal(u.status, 'dry_run');
  assert.match(u.command, /VftNativeExchange\/Burn --args '\["10000000000000"\]'/);
});

test('--account path: a fresh empty local wallet is refused before any transaction', opts, async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(path.join(tmpdir(), 'rivrdex-test-'));
  const env = { ...process.env, VARA_WALLET_DIR: dir };
  const sh = (cmd, args) => new Promise((res) => execFile(cmd, args, { env, maxBuffer: 32 << 20 }, (e, out) => res({ code: e ? e.code : 0, out: JSON.parse(out) })));
  try {
    await sh(process.env.VARA_WALLET_BIN || 'vara-wallet', ['wallet', 'create', '--name', 'test-agent']);
    for (const args of [
      ['swap', 'wvara', 'usdt', '10', '--account', 'test-agent', '--min-out', '1', '--confirm'],
      ['wrap', '5', '--account', 'test-agent', '--confirm'],
    ]) {
      const { code, out } = await sh('node', [CLI, ...args]);
      assert.equal(code, 2, JSON.stringify(out).slice(0, 300));
      assert.ok(['INSUFFICIENT_BALANCE', 'LOW_VARA'].includes(out.code));
      assert.match(out.owner, /^0x[0-9a-f]{64}$/, 'account name resolved to its address');
    }
    const { out } = await sh('node', [CLI, 'swap', 'wvara', 'usdt', '1', '--account', 'nobody']);
    assert.equal(out.code, 'NO_ACCOUNT');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('balances lists non-zero tokens with USD', opts, async () => {
  const { out } = await run('balances', '--address', PAIR);
  assert.equal(out.VARA, '1');
  assert.equal(out.swapReady, false);
  const w = out.tokens.find((t) => t.symbol === 'WVARA');
  assert.ok(Number(w.balance) > 1000 && w.valueUsd > 0);
  const ss58 = (await run('balances', '--address', 'kGfcc7aPj48ZK8kmgDq2i5UdfLK8eeqo8HW3U11ZpGj2eDEv4')).out;
  assert.equal(ss58.owner, PAIR, 'SS58 input is normalized to hex');
  const plan = (await run('swap', 'wvara', 'usdt', '10', '--address', 'kGfcc7aPj48ZK8kmgDq2i5UdfLK8eeqo8HW3U11ZpGj2eDEv4')).out;
  assert.equal(plan.code, 'LOW_VARA', 'SS58 works through the whole swap check');
});

// ---------- v3: owner policy, auto mode, tamper detection, tools ----------

function ownerPolicy(policy) {
  const owner = G.createOwner('live-test-passphrase');
  fs.writeFileSync(path.join(process.env.RIVRDEX_HOME, 'owner.json'), JSON.stringify(owner));
  fs.writeFileSync(path.join(process.env.RIVRDEX_HOME, 'policy.json'), JSON.stringify(G.signPolicy({ ...G.DEFAULT_POLICY, ...policy }, owner, 'live-test-passphrase')));
}
const clearOwner = () => { for (const f of ['owner.json', 'policy.json']) fs.rmSync(path.join(process.env.RIVRDEX_HOME, f), { force: true }); };

test('auto mode, tampering and expiry, end to end (dry run)', { ...opts, concurrency: false }, async () => {
  const addr = await findHolder();
  const off = (await run('swap', 'wvara', 'usdt', '0.002', '--usd', '--auto', '--address', addr)).out;
  assert.equal(off.status, 'needs_confirmation', 'auto is off by default');
  assert.match(off.autoMode, /off/);

  ownerPolicy({ auto: { enabled: true, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } });
  const on = (await run('swap', 'wvara', 'usdt', '0.002', '--usd', '--auto', '--address', addr)).out;
  assert.equal(on.status, 'dry_run', JSON.stringify(on).slice(0, 300));
  assert.equal(on.mode, 'auto');
  assert.match(on.swap, /--gas-limit 250000000000/);
  const noFlag = (await run('swap', 'wvara', 'usdt', '0.002', '--usd', '--address', addr)).out;
  assert.equal(noFlag.status, 'needs_confirmation', 'without --auto the agent still asks');

  const doc = JSON.parse(fs.readFileSync(path.join(process.env.RIVRDEX_HOME, 'policy.json')));
  doc.policy.perTradeUsd = 1000;
  fs.writeFileSync(path.join(process.env.RIVRDEX_HOME, 'policy.json'), JSON.stringify(doc));
  const tampered = (await run('swap', 'wvara', 'usdt', '0.002', '--usd', '--auto', '--address', addr)).out;
  assert.equal(tampered.code, 'POLICY_TAMPERED', 'editing the signed policy blocks trading');

  ownerPolicy({ auto: { enabled: true, expiresAt: new Date(Date.now() - 1000).toISOString() } });
  const expired = (await run('swap', 'wvara', 'usdt', '0.002', '--usd', '--auto', '--address', addr)).out;
  assert.equal(expired.status, 'needs_confirmation');
  assert.match(expired.autoMode, /expired/);
  clearOwner();
});

test('pause blocks trading; status, history and doctor report it', { ...opts, concurrency: false }, async () => {
  assert.equal((await run('pause', '--reason', 'live test')).out.status, 'paused');
  const p = (await run('swap', 'wvara', 'usdt', '10', '--address', PAIR)).out;
  assert.ok(p.checks.some((c) => c.code === 'PAUSED'));
  const resume = await run('resume');
  assert.equal(resume.out.code, 'NO_OWNER', 'resume is owner-only');
  const st = (await run('status')).out;
  assert.equal(st.paused.reason, 'live test');
  assert.equal(st.auditLogIntact, true);
  const h = (await run('history', '--limit', '500')).out;
  assert.ok(h.entries.some((e) => e.event === 'pause'));
  assert.ok(h.entries.some((e) => e.event === 'refused' && e.cmd === 'swap'), 'swap refusals are audited');
  assert.ok(h.entries.some((e) => e.event === 'refused' && e.cmd === 'sweep' && e.code === 'NO_SWEEP_ADDRESS'), 'sweep refusals are audited');
  assert.equal(h.intact, true);
  const d = (await run('doctor')).out;
  assert.equal(d.checks.find((c) => c.name === 'not paused').ok, false);
  assert.equal(d.checks.find((c) => c.name === 'Vara mainnet RPC').ok, true);
  assert.equal(d.checks.find((c) => c.name === 'pair code pinned').ok, true);
  fs.rmSync(path.join(process.env.RIVRDEX_HOME, 'PAUSED'));
});

test('owner-only commands refuse from an agent shell', opts, async () => {
  for (const args of [['setup'], ['policy', 'set', 'perTradeUsd=100'], ['auto', 'on'], ['allow-once', '--usd', '50']]) {
    const { code, out } = await run(...args);
    assert.equal(code, 2);
    assert.ok(['HUMAN_ONLY', 'NO_OWNER'].includes(out.code), args.join(' '));
  }
});

test('allowances lists open approvals of a real holder', opts, async () => {
  const addr = await findHolder();
  const a = (await run('allowances', '--address', addr)).out;
  assert.ok(a.open.some((r) => r.pair === PAIR && r.symbol === 'WVARA'), 'holder approved wVARA to the main pair');
});

test('watch triggers on a met condition and times out on an impossible one', opts, async () => {
  const hit = (await run('watch', 'wvara', 'usdt', '--above', '0')).out;
  assert.equal(hit.status, 'triggered');
  assert.equal(hit.priceUnit, 'WUSDT per WVARA');
  const miss = (await run('watch', 'wvara', 'usdt', '--above', '1000000', '--for', '1')).out;
  assert.equal(miss.status, 'timeout');
});

test('quote shows safety facts: pair code pinned, deviation, TVL, verified tokens', opts, async () => {
  const q = (await run('quote', 'usdt', 'wvara', '1')).out;
  assert.equal(q.tokensVerified, true);
  assert.ok(q.poolTvlUsd > 100);
  assert.ok(q.priceDeviationPct === null || q.priceDeviationPct < 50);
  const pepe = (await run('quote', 'wvara', 'vpepe', '1')).out;
  assert.equal(pepe.tokensVerified, false);
  assert.ok(pepe.warnings.some((w) => w.code === 'TOKEN_NOT_ALLOWED'));
});
