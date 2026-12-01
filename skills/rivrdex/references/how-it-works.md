# How RivrDEX works for agents

For the security model see `security.md`.

Read this when the helper is not enough, or something fails.

## Contracts

- **Factory** creates pairs and maps a token pair to its Pair program. Query: `Factory/GetPair`, `Factory/Pairs`.
- **Pair** holds both reserves, is the LP token itself, and executes swaps directly. There is no router.
- Tokens are VFT programs (Gear's fungible token standard). wVARA is native VARA wrapped 1:1.

Swaps are asynchronous: the Pair pulls the input token with `TransferFrom`, waits for the reply, then sends the output token. That is why the input token must be approved for the Pair first, and why a swap is two transactions (approve, then swap). The helper approves exactly the amount being swapped.

## Fees

0.35% of the input per swap: 0.30% stays in the pool for liquidity providers (Uniswap v2 `997/1000`), 0.05% goes to the protocol treasury. Contract math (`amm_math.rs`):

```
treasury  = amount_in * 5 / 10000
in_pool   = amount_in - treasury
amount_out = in_pool * 997 * reserve_out / (reserve_in * 1000 + in_pool * 997)
```

`Pair/GetAmountOut` and `Pair/GetAmountIn` return exactly this; the helper's tests check it against mainnet.

## Gas

- Mainnet: 1 gas = 100 units = 1e-10 VARA. Existential deposit: 1 VARA.
- `approve`, `wrap`, `unwrap`: about 1.2 to 1.4 billion gas, roughly 0.14 VARA.
- `swap`: sent with a fixed **250 billion gas**, the same as app.rivrdex.io (checked on mainnet swaps, December 2026). 25 VARA is reserved when the transaction is sent; unused gas comes back. Less gas fails with `NotEnoghAttachedGas`.

Why fixed gas: the Pair checks `gas_available()` against its `gas_for_full_tx` setting before a swap. Gear forbids that syscall during gas estimation, so automatic estimation fails with `Unable to call a forbidden function`. `vara-wallet dex swap` always estimates, so on RivrDEX mainnet it approves (and pays for that) and then fails. Swap through the helper, or with `vara-wallet call ... --gas-limit 250000000000`.

## Raw vara-wallet commands

The helper prints the exact commands with `--confirm --dry-run`. For reference:

```bash
export VARA_WS=wss://rpc.vara.network
IDL=<skill>/assets/pair.idl          # Pair programs have no IDL on chain
PAIR=0x038534fe3ec91c4a9b4074f14908bfeca6358da0515772a428d8c489fdd134a1

vara-wallet call $PAIR Pair/GetReserves --args '[]' --idl $IDL
vara-wallet call $PAIR Pair/GetTokens   --args '[]' --idl $IDL      # token0, token1
vara-wallet call $PAIR Pair/GetAmountOut --args '["1000000", false]' --idl $IDL   # 1 wUSDT (token1) -> wVARA
vara-wallet call $PAIR Pair/Lock --args '[]' --idl $IDL              # {"free":null} when ready

# approve, then swap 1 wUSDT -> wVARA (is_token0_to_token1 = false), deadline in ms
vara-wallet --account agent vft approve usdt $PAIR 1000000
vara-wallet --account agent call $PAIR Pair/SwapExactTokensForTokens \
  --args '["1000000","<min_out_raw>",false,"<now_ms + 600000>"]' --gas-limit 250000000000 --idl $IDL

# wrap 5 VARA / unwrap 5 wVARA (wVARA has no IDL on chain either)
vara-wallet --account agent call 0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17 \
  VftNativeExchange/Mint --args '[]' --value 5 --idl <skill>/assets/vft-vara.idl
vara-wallet --account agent call 0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17 \
  VftNativeExchange/Burn --args '["5000000000000"]' --idl <skill>/assets/vft-vara.idl
```

`--units` on `call` only scales `--value`; `--args` are always raw integers.

## Data

- Indexer (GraphQL, no key): https://dex-explorer.rivrdex.io/graphql. `allPairs` has reserves, `tvlUsd`, `volume24H/7D/30D`; `allTokens` has `latestPriceUsd`. Order enum example: `VOLUME30D_DESC`.
- Chain data is the source of truth for trading; the indexer is for USD values and listings.

## Helper refusal codes (exit 2)

| Code | Meaning |
|---|---|
| `SIZE_LIMIT` / `DAILY_LIMIT` / `RATE_LIMIT` | over the owner's per-trade, 24 h or per-hour limit |
| `PRICE_IMPACT` / `SLIPPAGE` | over the owner's impact or slippage limit (slippage hard cap 5%) |
| `PRICE_DEVIATION` | pool price moved away from the last indexed price; possible manipulation, wait |
| `THIN_POOL` / `NO_LIQUIDITY` | pool TVL under the owner's minimum, or empty |
| `TOKEN_NOT_ALLOWED` | community token while the policy allows verified tokens only, or not on the owner's list |
| `NO_PAIR` / `PAIR_MISMATCH` / `PAIR_CODE_UNKNOWN` | no direct pair; Factory and indexer disagree; pair runs unknown code |
| `POOL_BUSY` / `POOL_MIGRATED` | pool paused, mid-operation or migrated |
| `NO_USD_PRICE` | trade cannot be valued, so limits cannot be checked |
| `INSUFFICIENT_BALANCE` / `LOW_VARA` | not enough tokens, or not enough VARA for gas |
| `PRICE_MOVED` | live price is worse than the limit the human approved |
| `NO_APPROVED_LIMIT` | `--confirm` without the plan's `--min-out` / `--max-in` |
| `PAUSED` | kill switch or circuit breaker is on; the owner must `resume` |
| `POLICY_TAMPERED` | signed policy or owner key was changed or removed; the owner must `setup --reset` |
| `HUMAN_ONLY` / `NO_OWNER` / `WRONG_PASSPHRASE` | owner-only action from an agent shell; no owner key yet; wrong passphrase |
| `NO_SWEEP_ADDRESS` | the owner has not set `sweepTo` |
| `UNSAFE_ENV` | `VARA_SEED` or `VARA_MNEMONIC` is set in the environment |
| `UNKNOWN_TOKEN` / `AMBIGUOUS_TOKEN` / `NATIVE_VARA` / `SAME_TOKEN` | token input problems |
| `NO_ACCOUNT` / `BAD_ARGS` / `BAD_AMOUNT` | input problems |

Errors (exit 1) carry vara-wallet's `code`, for example `PROGRAM_ERROR` with `programMessage` (`DeadlineExpired`, `InsufficientAmount`, `AnotherTxInProgress`, `TokenTransferFailed`), `TX_TIMEOUT` or `TRANSPORT_ERROR`. After any failed swap, check `balances` before retrying.
