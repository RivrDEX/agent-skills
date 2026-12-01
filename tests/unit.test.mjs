// Offline tests: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseUnits, formatUnits, getAmountOut, getAmountIn, minOut, maxIn, impactPct,
  resolveToken, checkQuote, parseArgs, Refusal, MIN_VARA_FOR_SWAP, DEFAULTS, HARD,
} from '../skills/rivrdex/scripts/rivrdex.mjs';

// Real mainnet state of wVARA/wUSDT on 2026-11-30 and the on-chain answers to it.
const R_WVARA = 5338936950811087196n;
const R_WUSDT = 2008168521n;

test('parseUnits / formatUnits round trip and edge cases', () => {
  assert.equal(parseUnits('1', 6), 1_000_000n);
  assert.equal(parseUnits('1.5', 12), 1_500_000_000_000n);
  assert.equal(parseUnits('0.000001', 6), 1n);
  assert.equal(parseUnits(' 2 ', 6), 2_000_000n);
  for (const bad of ['', '-1', '1e6', 'abc', '1.', '.5', '0', '0.0', '1,5']) assert.throws(() => parseUnits(bad, 6), Refusal, bad);
  assert.throws(() => parseUnits('0.0000001', 6), /more than 6 decimals/);
  assert.equal(formatUnits(1_500_000_000_000n, 12), '1.5');
  assert.equal(formatUnits(1n, 6), '0.000001');
  assert.equal(formatUnits(0n, 6), '0');
  assert.equal(formatUnits(-1_500_000n, 6), '-1.5');
  assert.equal(formatUnits(42n, 0), '42');
  for (const s of ['123.456789', '0.1', '99999999999.000001']) assert.equal(formatUnits(parseUnits(s, 6), 6), s);
});

test('getAmountOut matches the contract (incl. 0.05% treasury) on real reserves', () => {
  // on-chain Pair/GetAmountOut(1 wUSDT, wUSDT->wVARA) = 2647994873645912
  assert.equal(getAmountOut(1_000_000n, R_WUSDT, R_WVARA), 2647994873645912n);
  // on-chain quote for 100 wVARA -> wUSDT = 37481
  assert.equal(getAmountOut(100n * 10n ** 12n, R_WVARA, R_WUSDT), 37481n);
  assert.equal(getAmountOut(1n, 0n, 10n), 0n);
});

test('getAmountIn matches the contract and inverts getAmountOut', () => {
  // on-chain Pair/GetAmountIn(1 wUSDT out, wVARA->wUSDT) = 2669273028659496
  assert.equal(getAmountIn(1_000_000n, R_WVARA, R_WUSDT), 2669273028659496n);
  for (const out of [1n, 1000n, 1_000_000n, 100_000_000n]) {
    const inn = getAmountIn(out, R_WVARA, R_WUSDT);
    assert.ok(getAmountOut(inn, R_WVARA, R_WUSDT) >= out, `in for ${out} is enough`);
  }
  assert.equal(getAmountIn(R_WUSDT, R_WVARA, R_WUSDT), 0n, 'cannot buy the whole reserve');
});

test('slippage bounds', () => {
  assert.equal(minOut(10_000n, 100), 9_900n);
  assert.equal(minOut(10_000n, 0), 10_000n);
  assert.equal(maxIn(10_000n, 100), 10_100n);
  assert.equal(maxIn(1n, 1), 2n, 'maxIn rounds up');
  assert.equal(minOut(1n, 1), 0n, 'minOut rounds down');
});

test('price impact excludes the fee and grows with size', () => {
  const small = 1_000n;
  assert.ok(impactPct(small, getAmountOut(small, R_WUSDT, R_WVARA), R_WUSDT, R_WVARA) < 0.01);
  const big = 200_000_000n; // 200 wUSDT into a ~2,008 wUSDT pool
  const i = impactPct(big, getAmountOut(big, R_WUSDT, R_WVARA), R_WUSDT, R_WVARA);
  assert.ok(i > 8 && i < 10, `~9%, got ${i}`);
  assert.equal(impactPct(1n, 0n, 1n, 1n), 100);
});

const IDX = {
  tokens: [
    { id: '0x29c4', symbol: 'WVARA', decimals: 12, latestPriceUsd: 0.000376 },
    { id: '0x4255', symbol: 'WUSDT', decimals: 6, latestPriceUsd: 1 },
    { id: '0xd50e', symbol: 'VPepe', decimals: 12, latestPriceUsd: 0.00005 },
    { id: '0xaaaa', symbol: 'DUP', decimals: 12 },
    { id: '0xbbbb', symbol: 'DUP', decimals: 12 },
    { id: '0xcccc', symbol: 'UNLISTED', decimals: 12 },
  ].map((t) => ({ ...t, id: t.id.padEnd(66, '0') })),
  pairs: [['0x29c4', '0x4255'], ['0x29c4', '0xd50e'], ['0xaaaa', '0x29c4'], ['0xbbbb', '0x29c4']]
    .map(([a, b]) => ({ token0: a.padEnd(66, '0'), token1: b.padEnd(66, '0') })),
};

test('resolveToken: symbols, w-prefix, ids, refusals', () => {
  assert.equal(resolveToken('usdt', IDX).symbol, 'WUSDT');
  assert.equal(resolveToken('WUSDT', IDX).symbol, 'WUSDT');
  assert.equal(resolveToken('wvara', IDX).symbol, 'WVARA');
  assert.equal(resolveToken('vpepe', IDX).symbol, 'VPepe');
  assert.equal(resolveToken('0x4255'.padEnd(66, '0').toUpperCase().replace('0X', '0x'), IDX).symbol, 'WUSDT');
  const code = (fn) => { try { fn(); } catch (e) { return e.code; } };
  assert.equal(code(() => resolveToken('vara', IDX)), 'NATIVE_VARA');
  assert.equal(code(() => resolveToken('dup', IDX)), 'AMBIGUOUS_TOKEN');
  assert.equal(code(() => resolveToken('unlisted', IDX)), 'UNKNOWN_TOKEN', 'tokens without a RivrDEX pair are refused');
  assert.equal(code(() => resolveToken('0x' + '1'.repeat(64), IDX)), 'UNKNOWN_TOKEN');
  assert.equal(code(() => resolveToken('btc', IDX)), 'UNKNOWN_TOKEN');
});

const okQuote = { lock: 'free', migrated: false, reserveIn: 10n, reserveOut: 10n, amountIn: 1n, amountOut: 1n, priceImpactPct: 0.5, valueUsd: 5, slippageBps: 100 };
const codes = (q, lim) => checkQuote({ ...okQuote, ...q }, lim).map(([c]) => c);

test('checkQuote: passes a normal small trade', () => assert.deepEqual(codes({}), []));
test('checkQuote: refuses oversize, high impact, empty or busy pools', () => {
  assert.deepEqual(codes({ valueUsd: 10.01 }), ['SIZE_LIMIT']);
  assert.deepEqual(codes({ valueUsd: 10 }), [], 'exactly at the limit is fine');
  assert.deepEqual(codes({ valueUsd: 50 }, { maxUsd: 100 }), [], 'human-raised limit');
  assert.deepEqual(codes({ priceImpactPct: 2.01 }), ['PRICE_IMPACT']);
  assert.deepEqual(codes({ reserveIn: 0n, priceImpactPct: 100 }), ['NO_LIQUIDITY'], 'no double report for empty pools');
  assert.deepEqual(codes({ amountOut: 0n }), ['NO_LIQUIDITY']);
  assert.deepEqual(codes({ lock: 'paused' }), ['POOL_BUSY']);
  assert.deepEqual(codes({ lock: 'busy' }), ['POOL_BUSY']);
  assert.deepEqual(codes({ migrated: true }), ['POOL_MIGRATED']);
  assert.deepEqual(codes({ slippageBps: 501 }), ['SLIPPAGE']);
  assert.deepEqual(codes({ valueUsd: null }), ['NO_USD_PRICE']);
  assert.deepEqual(codes({ valueUsd: null }, { allowUnpriced: true }), []);
  assert.deepEqual(codes({ valueUsd: 20, priceImpactPct: 5, lock: 'paused' }).sort(), ['POOL_BUSY', 'PRICE_IMPACT', 'SIZE_LIMIT']);
});

test('parseArgs: flags, values, validation', () => {
  const { cmd, pos, o } = parseArgs(['swap', 'usdt', 'wvara', '1', '--account', 'agent', '--slippage', '50', '--confirm', '--min-out', '123']);
  assert.equal(cmd, 'swap');
  assert.deepEqual(pos, ['usdt', 'wvara', '1']);
  assert.deepEqual(o, { account: 'agent', slippageBps: 50, confirm: true, minOut: '123' });
  const code = (a) => { try { parseArgs(a); } catch (e) { return e.code; } };
  assert.equal(code(['swap', '--slippage', '501']), 'BAD_ARGS', 'hard slippage cap');
  assert.equal(code(['swap', '--slippage', '1.5']), 'BAD_ARGS', 'bps are integers');
  assert.equal(code(['swap', '--slippage', '-1']), 'BAD_ARGS');
  assert.equal(code(['swap', '--max-impact', '11']), 'BAD_ARGS', 'hard impact cap');
  assert.equal(code(['swap', '--min-out', '1.5']), 'BAD_ARGS');
  assert.equal(code(['swap', '--account']), 'BAD_ARGS');
  assert.equal(code(['swap', '--account', '--confirm']), 'BAD_ARGS', 'flag cannot be a value');
  assert.equal(code(['swap', '--seed', 'x']), 'BAD_ARGS', 'unknown/secret flags rejected');
  assert.equal(code(['swap', '--address', 'not-an-address']), 'BAD_ARGS');
  assert.equal(parseArgs(['balances', '--address', 'kGm75WJqz5DE6fd5wjjvWPvdpSZvWmzddPpbZsqNGThbsUu38']).o.address.length, 49);
});

test('gas reserve constant = 105e9 gas * 100 + 1 VARA ED + 0.5 VARA', () => {
  assert.equal(MIN_VARA_FOR_SWAP, 12n * 10n ** 12n);
  assert.equal(DEFAULTS.slippageBps, 100);
  assert.equal(HARD.slippageBps, 500);
});
