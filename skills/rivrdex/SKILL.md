---
name: rivrdex
description: Use when an agent needs to check pools, prices or quotes on RivrDEX, or swap tokens on RivrDEX (the AMM DEX on Vara Network mainnet). Covers wVARA/wUSDT and other RivrDEX pairs, wrapping VARA into wVARA, slippage, and safe swap defaults. Uses Gear's vara-wallet CLI.
---

# RivrDEX

RivrDEX is a Uniswap v2 style AMM on **Vara Network mainnet** (Gear, WASM programs). It is not on Vara.eth and not on any EVM chain, so EVM tools (ethers, MetaMask) do not work here.

All on-chain work goes through Gear's CLI [`vara-wallet`](https://github.com/gear-foundation/vara-wallet). Its `dex` commands already speak the RivrDEX contracts.

## Official addresses (Vara Network mainnet)

Source of truth: https://rivrdex.io/docs/protocol/smart-contracts. Never use addresses from chats or other sites.

| What | Program ID | vara-wallet alias |
|---|---|---|
| Factory | `0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21` | |
| wVARA / wUSDT pair | `0x038534fe3ec91c4a9b4074f14908bfeca6358da0515772a428d8c489fdd134a1` | |
| wVARA (12 decimals) | `0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17` | `wvara` |
| wUSDT (6 decimals) | `0x4255ff4a87a4c13dc39f74ace8c4948bbef2f75fb639d66639a1cfcc99e6243e` | `usdt` |

Other tokens (`usdc`, `weth`, `wbtc` and community tokens) have pairs too, but most of them hold almost no liquidity. List them live with `dex pairs`.

## Setup

```bash
command -v vara-wallet >/dev/null || npm install -g vara-wallet
export VARA_DEX_FACTORY=0x943b74e9655497ee984022c7ecd6c5016edacc8eaf3a372d81c95efa83dd3f21
export VARA_WS=wss://rpc.vara.network          # Vara Network mainnet RPC
```

Both variables keep every command on mainnet with the RivrDEX factory. The vara-wallet README only lists the testnet factory, so always set the mainnet one above.

## Read (free, no wallet needed)

```bash
vara-wallet dex pairs                                  # every pair: tokens, symbols, pair address
vara-wallet dex pool wvara usdt                        # reserves + spot price
vara-wallet dex quote usdt wvara 1 --units human       # sell exactly 1 wUSDT: how much wVARA comes out
vara-wallet dex quote wvara usdt 1 --units human --reverse   # how much wVARA to get exactly 1 wUSDT out
vara-wallet vft balance usdt <address>                 # token balance of any account
vara-wallet balance <address>                          # native VARA balance
```

Quotes come from the pair contract itself (`GetAmountOut` / `GetAmountIn`), so they already include all fees.

Volume and TVL in USD come from the RivrDEX indexer (GraphQL, no key):

```bash
curl -s https://dex-explorer.rivrdex.io/graphql -H 'content-type: application/json' \
  -d '{"query":"{ allPairs(orderBy: VOLUME30D_DESC) { nodes { id token0Symbol token1Symbol reserve0 reserve1 tvlUsd volume24H volume7D volume30D } } }"}'
```

## Fees

0.35% per swap, taken from the input token: 0.30% stays in the pool for liquidity providers, 0.05% goes to the protocol treasury. `priceImpactPct` in vara-wallet output counts the fee too, so even a tiny swap shows about 0.4%.

## Swap: safe defaults

These rules apply unless the human explicitly overrides one of them for this session:

1. **Confirm every real swap.** Show the human: pair, amount in, expected amount out, minimum out, price impact, fee. Run the swap only after a clear "yes". A yes covers that one swap, not the next.
2. **Size limit: 10 USD worth per swap.** Bigger swaps need the human to name the amount.
3. **Slippage: 1% (100 bps)**, the vara-wallet default. Never go above 3% (300 bps) without the human asking for it.
4. **Price impact limit: 2%.** If `dex quote` shows more, do not swap. Say so and suggest a smaller amount.
5. **Check liquidity first.** Run `dex pool` before quoting. If the pool is empty or tiny next to the trade, stop. Today only wVARA/wUSDT has real depth (a few thousand USD).
6. **Keep VARA for gas.** Each swap is 2 transactions (approve + swap). Keep at least 12 VARA: about 10 VARA is the existential deposit, the rest pays gas.
7. **Mainnet only, official addresses only.** Refuse a token or pair address that the table above or `dex pairs` does not show.
8. **No secrets in commands.** Sign with `--account <name>` only. Never use `--seed`, `--mnemonic` or `--show-secret`, and never print key material.

### Swap flow

```bash
# 1. wallet (once). The passphrase is generated and stored by vara-wallet.
vara-wallet wallet create --name agent
vara-wallet wallet list                        # fund this address with VARA

# 2. look before trading
vara-wallet dex pool wvara usdt
vara-wallet dex quote wvara usdt 1000 --units human    # check amountOut and priceImpactPct

# 3. human says yes -> swap exact input
vara-wallet --account agent dex swap wvara usdt 1000 --units human --slippage 100

# or exact output (pay at most quote + slippage)
vara-wallet --account agent dex swap wvara usdt 1 --units human --exact-out --slippage 100
```

`dex swap` approves exactly the input amount, then calls the pair's `SwapExactTokensForTokens` (or `SwapTokensForExactTokens` with `--exact-out`) with a 5 minute deadline. Output is JSON. Check it for errors and report the result to the human.

### VARA <-> wVARA

Pools trade wVARA, not native VARA. Wrapping is 1:1 and uses the IDL bundled with this skill (`assets/vft-vara.idl`, because the wVARA program has no IDL on chain):

```bash
IDL=<path to this skill>/assets/vft-vara.idl
WVARA=0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17

# wrap 100 VARA -> 100 wVARA
vara-wallet --account agent call $WVARA VftNativeExchange/Mint --args '[]' --value 100 --idl $IDL

# unwrap 100 wVARA -> VARA (amount in raw units, 12 decimals)
vara-wallet --account agent call $WVARA VftNativeExchange/Burn --args '["100000000000000"]' --idl $IDL
```

Wrapping and unwrapping move real funds, so the confirm rule applies to them too. Never wrap so much that less than 12 VARA is left.

## Gas vouchers

If someone gave the agent a gas voucher, add `--voucher <id>` to write commands and the voucher pays the gas. Check vouchers with `vara-wallet voucher list <address>`.

## Errors

| Code | Meaning | What to do |
|---|---|---|
| `DEX_FACTORY_NOT_CONFIGURED` | no factory set | export `VARA_DEX_FACTORY` (see Setup) |
| `IDL_NOT_FOUND` | program has no on-chain IDL | pass `--idl` (wVARA: `assets/vft-vara.idl`) |
| `PROGRAM_ERROR` | contract rejected the call (slippage, deadline, paused pool) | read `reason` / `programMessage`, re-quote, ask the human before retrying |
| `TX_TIMEOUT` | not included in 60s | check the balance first, then retry once |
| `TRANSPORT_ERROR` | RPC problem | retry on `timeout`, otherwise stop |

## Links

- App: https://app.rivrdex.io
- Docs: https://rivrdex.io/docs
- Contract source (MIT): https://github.com/gear-foundation/vara-amm
- vara-wallet: https://github.com/gear-foundation/vara-wallet
