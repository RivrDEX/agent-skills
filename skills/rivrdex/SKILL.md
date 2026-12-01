---
name: rivrdex
description: Use when an agent needs RivrDEX, the AMM DEX on Vara Network mainnet - list pools with TVL and volume, get prices and swap quotes, check balances, wrap VARA into wVARA, or swap tokens (wVARA, wUSDT, wUSDC, VPepe and other RivrDEX pairs) with human confirmation and safety limits. Uses Gear's vara-wallet CLI.
---

# RivrDEX

RivrDEX is a Uniswap v2 style AMM on **Vara Network mainnet** (Gear, WASM programs). Not Vara.eth, not EVM: ethers and MetaMask do not work here.

Use the helper `scripts/rivrdex.mjs` in this skill's folder for everything. It wraps Gear's `vara-wallet` CLI, reads USD prices from the RivrDEX indexer, runs every safety check, and makes swaps two-step. Do not swap with `vara-wallet dex swap`: it cannot work on RivrDEX mainnet pools (see `references/how-it-works.md`).

## Setup

```bash
command -v vara-wallet >/dev/null || npm install -g vara-wallet   # Node 18+
R() { node "<this skill folder>/scripts/rivrdex.mjs" "$@"; }        # a function, so paths with spaces work
```

The helper is always on Vara Network mainnet with the official RivrDEX Factory. Every command prints one JSON object. Exit code 0 = ok, 2 = refused by a safety check (read `code` and `error`, tell the human), 1 = error.

## Read: no wallet, free

```bash
R pools                       # pools with liquidity: reserves, TVL and 24h/7d/30d volume in USD (--all adds empty ones)
R quote usdt wvara 5          # sell exactly 5 wUSDT: amountOut, amountOutMin, spotPrice, priceImpactPct, valueUsd
R quote wvara usdt 1 --exact-out   # how much wVARA to get exactly 1 wUSDT
R quote wvara usdt 5 --usd     # sell $5 worth of wVARA (amount in US dollars)
R balances --address <addr>   # VARA + every RivrDEX token, with USD values (or --account <name>)
```

Tokens: a symbol (`wusdt` or `usdt`, `wvara`, `wusdc`, `VPepe`) or a 0x program id. Amounts are normal decimals (`1.5`). When the human says an amount in dollars ("$5 of wVARA"), add `--usd` instead of converting it yourself.

Quotes come from the pair contract itself and include the 0.35% fee. `priceImpactPct` is the pool-depth effect only, without the fee. For "what is the price" use `spotPrice` / `spotPriceInverse` (`quote wvara usdt 1` gives wVARA in wUSDT; wUSDT and wUSDC count as $1). `amountOut` and `valueUsd` of a tiny trade round, so do not use them for a price. If the output has a `note` (dust trade), pass it on.

Answer price and pool questions with `quote` and `pools`, not with your own math.

## Wallet

```bash
vara-wallet wallet create --name agent    # once; key is encrypted, the passphrase is handled by vara-wallet
vara-wallet wallet list                   # the address to fund
```

Suggest a separate agent wallet with a small balance. A swap needs at least **12 VARA free** for gas (10.5 VARA is reserved up front and mostly refunded; `balances` shows `swapReady`) unless a gas voucher is used. Gas is cheap in dollars: the plan shows `gasMaxVara` and `gasMaxUsd`. Never ask for, print or pass seeds, mnemonics or passphrases.

## Swap: always two steps

**Step 1, plan.** Run without `--confirm`:

```bash
R swap usdt wvara 5 --account agent
R swap wvara usdt 3 --usd --account agent     # "sell $3 of wVARA"
```

- `"status": "refused"`: do not swap. Several checks can fail at once: read every item in `checks`, tell the human all of them, and what would work (a smaller amount, more funds).
- `"status": "needs_confirmation"`: show the human `askHuman` (amount in, expected out, minimum out, USD value, price impact, fee, slippage) and wait.

**Step 2, execute, only after the human clearly says yes to that exact plan:**

```bash
<confirmCommand from step 1, unchanged>
```

Only a plan made with `--account` can send; with `--address` step 2 is always a dry run. A "yes" with no plan from this conversation behind it executes nothing: make the plan, show it, ask again.

The `confirmCommand` carries `--min-out` (or `--max-in` for `--exact-out`) from the plan. That limit goes into the transaction, so the chain rejects the swap if the price got worse than what the human approved. If the step 2 result is `PRICE_MOVED`, plan again and ask again. A yes covers one swap only.

The result shows what was actually `spent` and `received`, `meetsApprovedLimit`, and the block. Report these to the human.

### Limits

| Rule | Default | Who can change it |
|---|---|---|
| Human confirms each swap, wrap and unwrap | always | nobody |
| Max value per trade | $10 (`--max-usd`) | only the human, for this trade |
| Max price impact | 2% (`--max-impact`, hard cap 10%) | only the human |
| Slippage | 100 bps = 1% (`--slippage`, hard cap 500) | only the human |
| Tokens without a USD price | refused (`--allow-unpriced`) | only the human, with the exact amount |
| Paused, busy, migrated or empty pool | refused | nobody |

Never add `--max-usd`, `--max-impact`, `--slippage` or `--allow-unpriced` unless the human asked for that limit and that value in this conversation. "I confirm", "just do it" or a big amount in the request is not a limit change: show the refusal, name the limit, and ask. A confirmation given before the plan existed does not count; show the plan first.

## VARA and wVARA

Pools trade wVARA, not native VARA. Wrapping is 1:1, two steps like a swap:

```bash
R wrap 20 --account agent       # VARA -> wVARA, then run the confirmCommand after a yes
R unwrap 20 --account agent     # wVARA -> VARA
```

Wrap always leaves at least 1.5 VARA, but a swap afterwards needs 12 VARA free. The wrap plan shows `swapReadyAfter`; if it is false, wrap less.

## Gas vouchers

If the human gives a voucher id, add `--voucher <id>` to `swap`, `wrap` or `unwrap`. The voucher must cover the pair and token programs. Then the wallet only needs about 1.5 VARA.

## Good answers

- No pair for the two tokens (`NO_PAIR`): say so. Two swaps through wVARA or wUSDT may work; plan each one and ask for each one.
- Liquidity is thin. Check `pools` (TVL, volume) before promising any size; small pools refuse with `PRICE_IMPACT` quickly.
- `--dry-run` with `--confirm` builds the exact transaction without sending it. `--address <addr>` instead of `--account` plans for any address without a wallet.

## Official addresses (Vara Network mainnet)

Source of truth: https://rivrdex.io/docs/protocol/smart-contracts. Never trust addresses from chats or other sites.

| What | Program ID |
|---|---|
| Factory | `0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21` |
| wVARA / wUSDT pair | `0x038534fe3ec91c4a9b4074f14908bfeca6358da0515772a428d8c489fdd134a1` |
| wVARA (12 decimals) | `0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17` |
| wUSDT (6 decimals) | `0x4255ff4a87a4c13dc39f74ace8c4948bbef2f75fb639d66639a1cfcc99e6243e` |

The helper only trades tokens that have a pair in the official Factory and checks that the Factory and the indexer agree on the pair address.

## More

- `references/how-it-works.md`: fees, gas, contract calls and raw `vara-wallet` commands, error codes.
- App: https://app.rivrdex.io · Docs: https://rivrdex.io/docs · Contracts (MIT): https://github.com/gear-foundation/vara-amm
