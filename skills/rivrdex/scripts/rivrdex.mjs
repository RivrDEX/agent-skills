#!/usr/bin/env node
// RivrDEX agent helper: pools, quotes and guarded swaps on Vara Network mainnet.
// Zero dependencies. Talks to the chain only through Gear's `vara-wallet` CLI and
// reads USD prices / TVL from the public RivrDEX indexer.
//
//   node rivrdex.mjs help
//
// Every command prints one JSON object to stdout.
// Exit codes: 0 ok, 1 error, 2 refused by a safety check.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAIR_IDL = path.join(HERE, '..', 'assets', 'pair.idl');
const VFT_VARA_IDL = path.join(HERE, '..', 'assets', 'vft-vara.idl');

export const FACTORY = '0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21';
export const WVARA = '0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17';
export const RPC = process.env.RIVRDEX_RPC || 'wss://rpc.vara.network'; // Vara Network mainnet only
export const INDEXER = 'https://dex-explorer.rivrdex.io/graphql';
// The pair checks gas_available() against its gas_for_full_tx config. That syscall is forbidden
// during gas estimation, so auto gas (and `vara-wallet dex swap`) fails. The RivrDEX app sends
// swaps with this fixed limit; unused gas is refunded.
export const SWAP_GAS = 105_000_000_000n;
export const GAS_VALUE_PER_UNIT = 100n; // mainnet gearBank.gasMultiplier.valuePerGas
export const VARA_DECIMALS = 12;
export const ED = 10n ** 12n; // existential deposit: 1 VARA on mainnet
export const DEFAULTS = Object.freeze({ slippageBps: 100, maxUsd: 10, maxImpactPct: 2 });
export const HARD = Object.freeze({ slippageBps: 500, impactPct: 10 });
// VARA the account must keep free: swap gas reservation (10.5 VARA, mostly refunded) + approve + ED.
export const MIN_VARA_FOR_SWAP = SWAP_GAS * GAS_VALUE_PER_UNIT + ED + 5n * 10n ** 11n; // 12 VARA
export const MIN_VARA_FOR_CALL = ED + 5n * 10n ** 11n; // 1.5 VARA for cheap calls (approve, wrap, unwrap)

export class Refusal extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}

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

// ---------- process + network ----------

const VW_BIN = process.env.VARA_WALLET_BIN || 'vara-wallet';

export function vw(args, { allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(VW_BIN, ['--ws', RPC, ...args], { maxBuffer: 32 << 20, timeout: 180_000 }, (err, stdout, stderr) => {
      const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
      const out = parse(stdout.trim());
      if (!err && out && !out.error) return resolve(out);
      const e = parse(stderr.trim()) || out || { error: (stderr || stdout || String(err)).trim().slice(0, 500) };
      if (allowFail) return resolve({ ...e, failed: true });
      if (err && err.code === 'ENOENT') e.error = 'vara-wallet is not installed: npm install -g vara-wallet';
      reject(Object.assign(new Error(e.error || 'vara-wallet failed'), { code: e.code || 'VARA_WALLET_ERROR', details: e }));
    });
  });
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
  const tokens = body.data.allTokens.nodes.map((t) => ({ ...t, id: t.id.toLowerCase() }));
  const pairs = body.data.allPairs.nodes.map((p) => ({ ...p, id: p.id.toLowerCase(), token0: p.token0.toLowerCase(), token1: p.token1.toLowerCase() }));
  indexerCache = { tokens, pairs };
  return indexerCache;
}

// Accepts a 0x program id, a symbol (wusdt, WVARA, VPepe) or a symbol without the w (usdt, eth).
// Only tokens that trade in a RivrDEX pair are accepted.
export function resolveToken(input, { tokens, pairs }) {
  const q = String(input).trim().toLowerCase();
  if (q === 'vara') throw new Refusal('NATIVE_VARA', 'Pools trade wVARA, not native VARA. Wrap first: rivrdex.mjs wrap <amount>');
  const listed = new Set(pairs.flatMap((p) => [p.token0, p.token1]));
  const pool = tokens.filter((t) => listed.has(t.id));
  let hits;
  if (/^0x[0-9a-f]{64}$/.test(q)) hits = pool.filter((t) => t.id === q);
  else {
    hits = pool.filter((t) => t.symbol.toLowerCase() === q);
    if (!hits.length) hits = pool.filter((t) => t.symbol.toLowerCase() === 'w' + q);
  }
  if (hits.length > 1) throw new Refusal('AMBIGUOUS_TOKEN', `Symbol "${input}" matches several tokens; pass the 0x program id`, { candidates: hits.map((t) => t.id) });
  if (!hits.length) throw new Refusal('UNKNOWN_TOKEN', `"${input}" is not a token traded on RivrDEX. See: rivrdex.mjs pools`);
  return hits[0];
}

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
  if (/^0x[0-9a-fA-F]{64}$/.test(addr)) return addr.toLowerCase();
  return (await vw(['balance', addr])).address.toLowerCase();
}

const pairCall = (pair, method, args = []) =>
  vw(['call', pair, `Pair/${method}`, '--args', JSON.stringify(args), '--idl', PAIR_IDL]).then((r) => r.result);

const tokenBalance = (token, owner) => vw(['vft', 'balance', token, owner]).then((r) => BigInt(r.balanceRaw));
const varaBalance = (owner) => vw(['balance', owner]).then((r) => BigInt(r.balanceRaw));

// ---------- core: pools, quote, checks ----------

export async function pools({ all = false } = {}) {
  const { tokens, pairs } = await loadIndexer();
  const dec = Object.fromEntries(tokens.map((t) => [t.id, t.decimals]));
  const rows = pairs
    .map((p) => ({
      pair: p.id, name: `${p.token0Symbol}/${p.token1Symbol}`, token0: p.token0, token1: p.token1,
      reserve0: formatUnits(p.reserve0, dec[p.token0] ?? 0), reserve1: formatUnits(p.reserve1, dec[p.token1] ?? 0),
      tvlUsd: Math.round(Number(p.tvlUsd || 0)), volume24hUsd: Math.round(Number(p.volume24H || 0)),
      volume7dUsd: Math.round(Number(p.volume7D || 0)), volume30dUsd: Math.round(Number(p.volume30D || 0)),
    }))
    .sort((a, b) => b.tvlUsd - a.tvlUsd);
  const shown = all ? rows : rows.filter((r) => r.tvlUsd > 0);
  return { source: 'RivrDEX indexer (live chain data: rivrdex.mjs quote)', pools: shown, hiddenEmptyPools: rows.length - shown.length };
}

// Reads everything from the chain (pair address via the Factory, reserves, lock state, on-chain quote).
export async function quote({ tokenIn, tokenOut, amount, usd = false, exactOut = false, slippageBps = DEFAULTS.slippageBps }) {
  const idx = await loadIndexer();
  const tin = resolveToken(tokenIn, idx);
  const tout = resolveToken(tokenOut, idx);
  if (tin.id === tout.id) throw new Refusal('SAME_TOKEN', 'Input and output token are the same');
  const unit = exactOut ? tout : tin;
  let amountText = String(amount).trim();
  if (usd) { // amount is in USD: convert to the token the amount is counted in
    const dollars = Number(parseUnits(amountText, 6)) / 1e6;
    if (unit.latestPriceUsd == null) throw new Refusal('NO_USD_PRICE', `${unit.symbol} has no USD price; give the amount in tokens`);
    amountText = (dollars / Number(unit.latestPriceUsd)).toFixed(Math.min(unit.decimals, 6)).replace(/\.?0+$/, '');
  }
  const amt = parseUnits(amountText, unit.decimals);
  const indexed = idx.pairs.find((p) => (p.token0 === tin.id && p.token1 === tout.id) || (p.token1 === tin.id && p.token0 === tout.id));
  if (!indexed) throw new Refusal('NO_PAIR', `RivrDEX has no ${tin.symbol}/${tout.symbol} pair. Swap through wVARA or wUSDT in two steps.`);

  const pool = await vw(['dex', 'pool', tin.id, tout.id, '--factory', FACTORY]);
  const pair = pool.pairAddress.toLowerCase();
  if (pair !== indexed.id) throw new Refusal('PAIR_MISMATCH', 'Factory and indexer disagree on the pair address; refusing', { factory: pair, indexer: indexed.id });
  const [[t0], lock, migrated] = await Promise.all([pairCall(pair, 'GetTokens'), pairCall(pair, 'Lock'), pairCall(pair, 'Migrated')]);
  const zeroForOne = t0.toLowerCase() === tin.id;
  const rIn = BigInt(zeroForOne ? pool.token0.reserve : pool.token1.reserve);
  const rOut = BigInt(zeroForOne ? pool.token1.reserve : pool.token0.reserve);

  const amountIn = exactOut ? BigInt(await pairCall(pair, 'GetAmountIn', [amt.toString(), zeroForOne])) : amt;
  const amountOut = exactOut ? amt : BigInt(await pairCall(pair, 'GetAmountOut', [amt.toString(), zeroForOne]));
  const usdIn = toUsd(amountIn, tin.decimals, tin.latestPriceUsd);
  const usdOut = toUsd(amountOut, tout.decimals, tout.latestPriceUsd);
  const limit = exactOut ? { amountInMax: maxIn(amountIn, slippageBps) } : { amountOutMin: minOut(amountOut, slippageBps) };

  return {
    pair, zeroForOne, exactOut, slippageBps,
    lock: Object.keys(lock)[0], migrated,
    tokenIn: { id: tin.id, symbol: tin.symbol, decimals: tin.decimals, priceUsd: tin.latestPriceUsd },
    tokenOut: { id: tout.id, symbol: tout.symbol, decimals: tout.decimals, priceUsd: tout.latestPriceUsd },
    reserveIn: rIn, reserveOut: rOut, amountIn, amountOut, ...limit,
    valueUsd: usdIn ?? usdOut,
    priceImpactPct: amountOut > 0n ? impactPct(amountIn, amountOut, rIn, rOut) : 100,
    feePct: 0.35,
    amountText,
    spotPrice: rIn > 0n && rOut > 0n ? Number(formatUnits(rOut, tout.decimals)) / Number(formatUnits(rIn, tin.decimals)) : 0,
  };
}

// Pure: turns a quote + limits into a list of checks. Unit tested.
export function checkQuote(q, { maxUsd = DEFAULTS.maxUsd, maxImpactPct = DEFAULTS.maxImpactPct, allowUnpriced = false } = {}) {
  const fail = [];
  if (q.lock !== 'free') fail.push(['POOL_BUSY', `Pool lock is "${q.lock}" (paused or mid-operation). Try later.`]);
  if (q.migrated) fail.push(['POOL_MIGRATED', 'This pool was migrated and no longer trades.']);
  if (q.reserveIn === 0n || q.reserveOut === 0n || q.amountOut === 0n || q.amountIn === 0n)
    fail.push(['NO_LIQUIDITY', 'The pool has no liquidity for this trade.']);
  else if (q.priceImpactPct > maxImpactPct)
    fail.push(['PRICE_IMPACT', `Price impact ${q.priceImpactPct}% is above the ${maxImpactPct}% limit. Use a smaller amount.`]);
  if (q.valueUsd == null) { if (!allowUnpriced) fail.push(['NO_USD_PRICE', 'Neither token has a USD price, so the size limit cannot be checked. The human must approve the exact amount (--allow-unpriced).']); }
  else if (q.valueUsd > maxUsd) fail.push(['SIZE_LIMIT', `Trade is worth about $${q.valueUsd.toFixed(2)}, above the $${maxUsd} per-swap limit. Only the human can raise it (--max-usd).`]);
  if (q.slippageBps > HARD.slippageBps) fail.push(['SLIPPAGE', `Slippage above ${HARD.slippageBps} bps is never allowed.`]);
  return fail;
}

function view(q) {
  const f = (raw, t) => formatUnits(raw, t.decimals);
  const out = {
    pair: q.pair, direction: `${q.tokenIn.symbol} -> ${q.tokenOut.symbol}`, mode: q.exactOut ? 'exact-out' : 'exact-in',
    amountIn: f(q.amountIn, q.tokenIn), amountOut: f(q.amountOut, q.tokenOut),
    amountInRaw: q.amountIn.toString(), amountOutRaw: q.amountOut.toString(),
    spotPrice: q.spotPrice ? `1 ${q.tokenIn.symbol} = ${q.spotPrice.toPrecision(6)} ${q.tokenOut.symbol}` : null,
    spotPriceInverse: q.spotPrice ? `1 ${q.tokenOut.symbol} = ${(1 / q.spotPrice).toPrecision(6)} ${q.tokenIn.symbol}` : null,
    valueUsd: q.valueUsd == null ? null : Number(q.valueUsd.toFixed(4)),
    priceImpactPct: q.priceImpactPct, feePct: q.feePct, slippageBps: q.slippageBps, poolLock: q.lock, poolMigrated: q.migrated,
  };
  if (q.amountOutMin != null) { out.amountOutMin = f(q.amountOutMin, q.tokenOut); out.amountOutMinRaw = q.amountOutMin.toString(); }
  if (q.amountInMax != null) { out.amountInMax = f(q.amountInMax, q.tokenIn); out.amountInMaxRaw = q.amountInMax.toString(); }
  if (q.valueUsd != null && q.valueUsd < 0.01) out.note = 'Dust trade: worth under $0.01, so amounts round heavily. Tell the human.';
  return out;
}

// ---------- swap: plan, then confirm ----------

function shellQuote(a) { return /^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`; }

export async function swap(o) {
  const owner = await resolveOwner(o);
  const q = await quote(o);
  const fail = checkQuote(q, o).map(([code, msg]) => ({ code, msg }));

  const spend = q.exactOut ? q.amountInMax : q.amountIn;
  const [tokBal, vara, allowance] = await Promise.all([
    tokenBalance(q.tokenIn.id, owner), varaBalance(owner),
    vw(['vft', 'allowance', q.tokenIn.id, owner, q.pair]).then((r) => BigInt(r.allowanceRaw)),
  ]);
  if (tokBal < spend) fail.push({ code: 'INSUFFICIENT_BALANCE', msg: `Needs ${formatUnits(spend, q.tokenIn.decimals)} ${q.tokenIn.symbol}, wallet has ${formatUnits(tokBal, q.tokenIn.decimals)}.` });
  const needVara = o.voucher ? MIN_VARA_FOR_CALL : MIN_VARA_FOR_SWAP;
  if (vara < needVara) fail.push({ code: 'LOW_VARA', msg: `Wallet has ${formatUnits(vara, 12)} VARA; a swap needs at least ${formatUnits(needVara, 12)} free (gas is reserved up front and mostly refunded). Use a gas voucher or add VARA.` });

  const summary = view(q);
  const varaUsd = (await loadIndexer()).tokens.find((t) => t.id === WVARA)?.latestPriceUsd;
  const gasMax = SWAP_GAS * GAS_VALUE_PER_UNIT + 2n * 10n ** 11n; // swap limit + approve, upper bound
  summary.gasMaxVara = formatUnits(gasMax, 12);
  summary.gasMaxUsd = toUsd(gasMax, 12, varaUsd);
  const base = { owner, account: o.account || null, quote: summary, balances: { [q.tokenIn.symbol]: formatUnits(tokBal, q.tokenIn.decimals), VARA: formatUnits(vara, 12) }, approveNeeded: allowance < spend };
  if (fail.length) throw new Refusal(fail[0].code, fail.map((x) => x.msg).join(' '), { ...base, checks: fail });

  // Step 1: no --confirm -> return the plan for the human.
  if (!o.confirm) {
    const lim = q.exactOut ? ['--max-in', q.amountInMax.toString()] : ['--min-out', q.amountOutMin.toString()];
    const cmd = ['node', path.join(HERE, 'rivrdex.mjs'), 'swap', q.tokenIn.symbol, q.tokenOut.symbol, q.amountText,
      ...(q.exactOut ? ['--exact-out'] : []), ...(o.account ? ['--account', o.account] : ['--address', owner]),
      '--slippage', String(q.slippageBps), ...lim, ...(o.voucher ? ['--voucher', o.voucher] : []),
      ...(o.maxUsd != null && o.maxUsd !== DEFAULTS.maxUsd ? ['--max-usd', String(o.maxUsd)] : []),
      ...(o.maxImpactPct != null && o.maxImpactPct !== DEFAULTS.maxImpactPct ? ['--max-impact', String(o.maxImpactPct)] : []),
      ...(o.allowUnpriced ? ['--allow-unpriced'] : []), '--confirm'];
    const ask = q.exactOut
      ? `Swap up to ${summary.amountInMax} ${q.tokenIn.symbol} for exactly ${summary.amountOut} ${q.tokenOut.symbol} on RivrDEX?`
      : `Swap ${summary.amountIn} ${q.tokenIn.symbol} for about ${summary.amountOut} ${q.tokenOut.symbol} (at least ${summary.amountOutMin}) on RivrDEX?`;
    return { status: 'needs_confirmation', askHuman: `${ask} Value ~$${summary.valueUsd ?? '?'}, price impact ${summary.priceImpactPct}%, fee 0.35%, slippage ${q.slippageBps / 100}%.`, ...base, confirmCommand: cmd.map(shellQuote).join(' ') };
  }

  // Step 2: --confirm. The limit the human approved is enforced on chain.
  const approved = BigInt(q.exactOut ? (o.maxIn ?? -1) : (o.minOut ?? -1));
  if (approved < 0n) throw new Refusal('NO_APPROVED_LIMIT', 'Run the swap once without --confirm, show the plan to the human, then use its confirmCommand.');
  if (q.exactOut ? q.amountIn > approved : q.amountOut < approved)
    throw new Refusal('PRICE_MOVED', 'The price moved past the limit the human approved. Re-plan and ask again.', { ...base, approvedLimitRaw: approved.toString() });
  if (!q.exactOut && approved < minOut(q.amountOut, HARD.slippageBps))
    throw new Refusal('SLIPPAGE', `--min-out is more than ${HARD.slippageBps / 100}% below the live quote; re-plan.`);
  if (q.exactOut && approved > maxIn(q.amountIn, HARD.slippageBps))
    throw new Refusal('SLIPPAGE', `--max-in is more than ${HARD.slippageBps / 100}% above the live quote; re-plan.`);
  const approveAmount = q.exactOut ? approved : q.amountIn;
  if (tokBal < approveAmount) throw new Refusal('INSUFFICIENT_BALANCE', `Needs ${formatUnits(approveAmount, q.tokenIn.decimals)} ${q.tokenIn.symbol}.`);

  const deadline = BigInt(Date.now() + 10 * 60_000); // ms, compared with block timestamp. ponytail: local clock; a skewed clock fails safe (DeadlineExpired)
  const method = q.exactOut ? 'SwapTokensForExactTokens' : 'SwapExactTokensForTokens';
  const args = q.exactOut
    ? [q.amountOut.toString(), approved.toString(), q.zeroForOne, deadline.toString()]
    : [q.amountIn.toString(), approved.toString(), q.zeroForOne, deadline.toString()];
  const acct = o.account ? ['--account', o.account] : [];
  const vch = o.voucher ? ['--voucher', o.voucher] : [];
  const approveArgs = [...acct, 'vft', 'approve', q.tokenIn.id, q.pair, approveAmount.toString(), '--units', 'raw', ...vch];
  const swapArgs = [...acct, 'call', q.pair, `Pair/${method}`, '--args', JSON.stringify(args), '--gas-limit', SWAP_GAS.toString(), '--idl', PAIR_IDL, ...vch];

  if (o.dryRun || !o.account) {
    const enc = await vw(['call', q.pair, `Pair/${method}`, '--args', JSON.stringify(args), '--gas-limit', SWAP_GAS.toString(), '--idl', PAIR_IDL, '--dry-run']);
    return { status: 'dry_run', ...base, approve: allowance < approveAmount ? ['vara-wallet', ...approveArgs].map(shellQuote).join(' ') : null, swap: ['vara-wallet', ...swapArgs].map(shellQuote).join(' '), encodedPayload: enc.encodedPayload, gasLimit: SWAP_GAS.toString() };
  }

  const outBefore = await tokenBalance(q.tokenOut.id, owner);
  let approveTx = null;
  if (allowance < approveAmount) approveTx = await vw(approveArgs);
  let swapTx;
  try { swapTx = await vw(swapArgs); } catch (e) {
    throw Object.assign(e, { details: { ...(e.details || {}), note: 'Swap did not confirm. On PROGRAM_ERROR nothing was swapped; on a timeout it may still land. Run balances before retrying. The approval may remain.', approveTx } });
  }
  const [inAfter, outAfter] = await Promise.all([tokenBalance(q.tokenIn.id, owner), tokenBalance(q.tokenOut.id, owner)]);
  const spent = tokBal - inAfter, received = outAfter - outBefore;
  return {
    status: 'done', ...base,
    spent: `${formatUnits(spent, q.tokenIn.decimals)} ${q.tokenIn.symbol}`, received: `${formatUnits(received, q.tokenOut.decimals)} ${q.tokenOut.symbol}`,
    meetsApprovedLimit: q.exactOut ? spent <= approved : received >= approved,
    approveTx: approveTx && { blockNumber: approveTx.blockNumber, blockHash: approveTx.blockHash, txHash: approveTx.txHash },
    swapTx: { blockNumber: swapTx.blockNumber, blockHash: swapTx.blockHash, txHash: swapTx.txHash, messageId: swapTx.messageId },
    explorer: swapTx.blockHash ? `https://vara.subscan.io/block/${swapTx.blockHash}` : null,
  };
}

// ---------- wrap / unwrap (VARA <-> wVARA, 1:1) ----------

export async function wrapOrUnwrap(kind, o) {
  const owner = await resolveOwner(o);
  const amount = parseUnits(o.amount, VARA_DECIMALS);
  const { tokens } = await loadIndexer();
  const price = tokens.find((t) => t.id === WVARA)?.latestPriceUsd;
  const valueUsd = toUsd(amount, VARA_DECIMALS, price);
  const [vara, wvara] = await Promise.all([varaBalance(owner), tokenBalance(WVARA, owner)]);
  const fail = [];
  const keep = o.voucher ? ED : MIN_VARA_FOR_CALL;
  if (kind === 'wrap' && vara < amount + keep) fail.push({ code: 'LOW_VARA', msg: `Wrapping ${formatUnits(amount, 12)} would leave less than ${formatUnits(keep, 12)} VARA for fees and the existential deposit. Wallet has ${formatUnits(vara, 12)} VARA.` });
  if (kind === 'unwrap' && wvara < amount) fail.push({ code: 'INSUFFICIENT_BALANCE', msg: `Wallet has ${formatUnits(wvara, 12)} wVARA.` });
  if (kind === 'unwrap' && vara < keep) fail.push({ code: 'LOW_VARA', msg: `Needs ${formatUnits(keep, 12)} VARA for fees.` });
  const maxUsd = o.maxUsd ?? DEFAULTS.maxUsd;
  if (valueUsd != null && valueUsd > maxUsd) fail.push({ code: 'SIZE_LIMIT', msg: `About $${valueUsd.toFixed(2)}, above the $${maxUsd} limit. Only the human can raise it (--max-usd).` });
  const varaAfterPlan = kind === 'wrap' ? vara - amount : vara;
  const base = { owner, account: o.account || null, amount: formatUnits(amount, 12), valueUsd: valueUsd == null ? null : Number(valueUsd.toFixed(4)), balances: { VARA: formatUnits(vara, 12), wVARA: formatUnits(wvara, 12) }, swapReadyAfter: varaAfterPlan >= MIN_VARA_FOR_SWAP };
  if (fail.length) throw new Refusal(fail[0].code, fail.map((x) => x.msg).join(' '), { ...base, checks: fail });

  const args = kind === 'wrap'
    ? ['call', WVARA, 'VftNativeExchange/Mint', '--args', '[]', '--value', amount.toString(), '--units', 'raw', '--idl', VFT_VARA_IDL]
    : ['call', WVARA, 'VftNativeExchange/Burn', '--args', JSON.stringify([amount.toString()]), '--idl', VFT_VARA_IDL];
  if (o.voucher) args.push('--voucher', o.voucher);
  if (!o.confirm) {
    const cmd = ['node', path.join(HERE, 'rivrdex.mjs'), kind, String(o.amount), ...(o.account ? ['--account', o.account] : ['--address', owner]),
      ...(o.voucher ? ['--voucher', o.voucher] : []), ...(o.maxUsd != null && o.maxUsd !== DEFAULTS.maxUsd ? ['--max-usd', String(o.maxUsd)] : []), '--confirm'];
    const what = kind === 'wrap' ? `Wrap ${base.amount} VARA into ${base.amount} wVARA` : `Unwrap ${base.amount} wVARA back into ${base.amount} VARA`;
    return { status: 'needs_confirmation', askHuman: `${what} (~$${base.valueUsd ?? '?'})?`, ...base, confirmCommand: cmd.map(shellQuote).join(' ') };
  }
  if (o.dryRun || !o.account) {
    const enc = await vw([...args, '--dry-run']);
    return { status: 'dry_run', ...base, command: ['vara-wallet', '--account', o.account || '<name>', ...args].map(shellQuote).join(' '), encodedPayload: enc.encodedPayload };
  }
  const tx = await vw(['--account', o.account, ...args]);
  const [varaAfter, wvaraAfter] = await Promise.all([varaBalance(owner), tokenBalance(WVARA, owner)]);
  return { status: 'done', ...base, wVARAChange: formatUnits(wvaraAfter - wvara, 12), VARAChange: formatUnits(varaAfter - vara, 12), tx: { blockNumber: tx.blockNumber, blockHash: tx.blockHash, txHash: tx.txHash } };
}

export async function balances(o) {
  const owner = await resolveOwner(o);
  const { tokens, pairs } = await loadIndexer();
  const listed = new Set(pairs.flatMap((p) => [p.token0, p.token1]));
  const list = tokens.filter((t) => listed.has(t.id));
  const [vara, ...bals] = await Promise.all([varaBalance(owner), ...list.map((t) => tokenBalance(t.id, owner).catch(() => null))]);
  const rows = list.map((t, i) => ({ symbol: t.symbol, token: t.id, balance: bals[i] == null ? null : formatUnits(bals[i], t.decimals), valueUsd: bals[i] == null ? null : toUsd(bals[i], t.decimals, t.latestPriceUsd) }))
    .filter((r) => r.balance !== '0');
  const varaPrice = tokens.find((t) => t.id === WVARA)?.latestPriceUsd;
  return { owner, VARA: formatUnits(vara, 12), VARAValueUsd: toUsd(vara, 12, varaPrice), tokens: rows, swapReady: vara >= MIN_VARA_FOR_SWAP };
}

// ---------- CLI ----------

const HELP = `RivrDEX agent helper (Vara Network mainnet)

  pools [--all]                                   pools with TVL and volume (USD)
  quote <in> <out> <amount> [--usd] [--exact-out] [--slippage bps]
  balances (--account <name> | --address <addr>)
  swap <in> <out> <amount> (--account <name> | --address <addr>) [--usd] [--exact-out]
       [--slippage bps] [--max-usd N] [--max-impact pct] [--voucher id] [--allow-unpriced]
       [--min-out raw | --max-in raw] [--confirm] [--dry-run]
  wrap <amount> | unwrap <amount>  (--account <name> | --address <addr>) [--voucher id] [--confirm] [--dry-run]

Tokens: symbol (wusdt, usdt, wvara, VPepe) or 0x program id. Amounts are human units (1.5);\nwith --usd the amount is in US dollars and is converted at the indexer price.
Swaps and wraps run in two steps: without --confirm you get a plan and the question for the human;
only after the human says yes run the returned confirmCommand.
Defaults: slippage ${DEFAULTS.slippageBps} bps (hard max ${HARD.slippageBps}), max $${DEFAULTS.maxUsd} per trade, max ${DEFAULTS.maxImpactPct}% price impact.`;

export function parseArgs(argv) {
  const pos = []; const o = {};
  const flags = { '--exact-out': 'exactOut', '--confirm': 'confirm', '--dry-run': 'dryRun', '--all': 'all', '--allow-unpriced': 'allowUnpriced', '--usd': 'usd' };
  const vals = { '--account': 'account', '--address': 'address', '--voucher': 'voucher', '--slippage': 'slippageBps', '--max-usd': 'maxUsd', '--max-impact': 'maxImpactPct', '--min-out': 'minOut', '--max-in': 'maxIn' };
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
  for (const k of ['minOut', 'maxIn']) if (o[k] !== undefined && !/^\d+$/.test(o[k])) throw new Refusal('BAD_ARGS', `${k} must be a raw integer amount`);
  if (o.address && !/^(0x[0-9a-fA-F]{64}|[1-9A-HJ-NP-Za-km-z]{46,50})$/.test(o.address)) throw new Refusal('BAD_ARGS', 'address must be 0x hex or SS58');
  return { cmd: pos[0], pos: pos.slice(1), o };
}

const json = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

export async function main(argv) {
  const { cmd, pos, o } = parseArgs(argv);
  const need = (n, usage) => { if (pos.length !== n) throw new Refusal('BAD_ARGS', `Usage: ${usage}`); };
  switch (cmd) {
    case 'pools': return pools(o);
    case 'quote': need(3, 'quote <in> <out> <amount>'); {
      const q = await quote({ ...o, tokenIn: pos[0], tokenOut: pos[1], amount: pos[2] });
      return { ...view(q), warnings: checkQuote(q, o).map(([code, msg]) => ({ code, msg })) };
    }
    case 'balances': return balances(o);
    case 'swap': need(3, 'swap <in> <out> <amount> --account <name>'); return swap({ ...o, tokenIn: pos[0], tokenOut: pos[1], amount: pos[2] });
    case 'wrap': case 'unwrap': need(1, `${cmd} <amount> --account <name>`); return wrapOrUnwrap(cmd, { ...o, amount: pos[0] });
    case undefined: case 'help': case '-h': case '--help': return { help: HELP };
    default: throw new Refusal('BAD_ARGS', `Unknown command "${cmd}". Run: rivrdex.mjs help`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (r) => { process.stdout.write((r.help ?? json(r)) + '\n'); },
    (e) => {
      const refused = e instanceof Refusal;
      process.stdout.write(json({ status: refused ? 'refused' : 'error', code: e.code || 'ERROR', error: e.message, ...(e.extra || {}), ...(e.details ? { details: e.details } : {}) }) + '\n');
      process.exitCode = refused ? 2 : 1;
    },
  );
}
