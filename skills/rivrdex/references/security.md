# RivrDEX agent security model

The threat is not the agent being evil. The threat is the agent being *tricked*: a prompt injection in a web page, a token name or a message, a hallucinated amount, or a bug. In May 2026 an injected post made a trading agent send roughly $150K+ to an attacker (Grok/Bankr). MetaMask calls prompt injection "an open research problem" and designs to limit damage instead. So does this skill: **the agent decides what to trade, the human's policy decides what is possible.**

## Layers

| Layer | What it stops | Where |
|---|---|---|
| Signed owner policy | An agent raising its own limits, enabling auto mode, or editing limits on disk. An edited or unsigned policy blocks all trading (`POLICY_TAMPERED`) | `guard.mjs`: ed25519 key encrypted with the owner passphrase (scrypt + AES-256-GCM) |
| Owner-only terminal actions | `setup`, `policy set`, `auto on`, `allow-once`, `resume` read the passphrase from `/dev/tty`; agent shells have no terminal (`HUMAN_ONLY`) | `guard.mjs` `askTty` |
| Flags only tighten | `--max-usd 1000` from a tricked agent; limits are always `min(policy, flag)` | `effectiveLimits` |
| Per-trade cap + rolling 24 h budget with reservations | Draining in one trade or many small ones; budget is reserved *before* sending, failed-for-sure trades release it, timeouts keep it | `ledger.jsonl` |
| Rate limit | Loops and runaway agents (default 6 trades/hour) | policy `maxTradesPerHour` |
| Auto mode with expiry | Forgotten standing permission; auto turns itself off when `expiresAt` passes, and never uses one-time grants | policy `auto` |
| Two-step confirm with on-chain limit | Executing a different trade than the one the human approved; `--min-out` / `--max-in` from the plan goes into the transaction, a worse fill reverts | `swap` |
| Hard slippage cap (5%) | Sandwich-friendly orders, even if the policy allowed more | `HARD` |
| Price impact cap | Selling into an empty pool | policy `maxImpactPct` |
| Price-deviation check | Trading right after someone moved the pool price (manipulation, sandwich bait): live pool price vs last indexed price | policy `maxPriceDeviationPct` |
| Minimum pool TVL | Thin, easily moved pools | policy `minPoolTvlUsd` |
| Verified-token default | Copycat or rug tokens; a community token can never shadow a verified symbol | `VERIFIED_TOKENS`, policy `tokens` |
| Pinned Factory and pair code | Fake pairs; the pair must come from the official Factory, match the indexer, and run the known pair code | `PAIR_CODE_ID` |
| Pool state check | Paused, busy (mid-operation) or migrated pools | `Pair/Lock`, `Pair/Migrated` |
| Output only to self | Funds sent to an attacker; swaps pay the agent wallet, there is no transfer command; `sweep` pays only the signed `sweepTo` address | `swap`, `sweep` |
| Approval hygiene | Leftover allowances; approve exactly what the swap needs, revoke what is left; `allowances` / `revoke` to audit | `swap`, `revoke` |
| Post-trade verification + circuit breaker | Silent failures; balances are compared to the plan, a mismatch or 3 failures in an hour pause trading until the owner resumes | `swap`, `onFailure` |
| Kill switch | Anything that looks wrong; anyone can `pause`, only the owner can `resume` | `PAUSED` |
| Tamper-evident audit log | Hidden activity; every plan, refusal and trade is logged, each line chained to the previous hash | `audit.jsonl`, `history` |
| Secret hygiene | `VARA_SEED` / `VARA_MNEMONIC` silently overriding the chosen wallet; the helper refuses to run while they are set | `main` |
| Input hygiene | Injection text in token names (cleaned to 16 printable chars), strict argument parsing, no shell interpolation (`execFile`) | `cleanSymbol`, `parseArgs` |

## Owner checklist

In your own terminal, not through the agent:

```bash
R() { node ~/.claude/skills/rivrdex/scripts/rivrdex.mjs "$@"; }   # adjust the path to where the skill is installed
R setup                                  # choose a passphrase (not your wallet seed); write down the fingerprint
R policy set perTradeUsd=10 dailyUsd=50  # your limits
R policy set sweepTo=<your main wallet address>
R auto on --hours 24                     # only if you want the agent to trade without asking
R status                                 # the fingerprint must match the one you wrote down
```

- Fund the agent wallet with only what you are willing to lose. The hot wallet balance is the real ceiling.
- `R pause` stops everything at once. `R resume` (with your passphrase) restarts.
- Check `R history` sometimes. `auditLogIntact: false` means someone edited the log.

## Gas voucher scoped to RivrDEX (optional)

A Vara voucher pays gas and fees for the agent wallet, but only for the programs you list (up to 32). It cannot limit amounts or methods, so the policy above still matters. From your own wallet:

```bash
vara-wallet --account <your-wallet> voucher issue <agent-address> 20 --duration 28800 \
  --programs 0x038534fe3ec91c4a9b4074f14908bfeca6358da0515772a428d8c489fdd134a1,0x29c42c668012b1ce20720e4615229215023281ef4676fdc77bf047d7fbcb9d17,0x4255ff4a87a4c13dc39f74ace8c4948bbef2f75fb639d66639a1cfcc99e6243e
```

- This gives the agent 20 VARA of gas for about 24 hours (28,800 blocks), valid only for the wVARA/wUSDT pair, wVARA and wUSDT.
- Always pass `--programs`: without it the voucher works for any program.
- You can only revoke a voucher after it expires, so keep durations short. Unspent VARA comes back to you then.
- The agent then adds `--voucher <id>` to its commands.

## Sandboxing the agent (recommended)

Every file the helper writes is owned by your OS user, and the agent runs as that same user. So the agent *could* delete the guard files, which falls back to safe defaults, or replace them with its own owner key. The signature stops quiet edits, but not a deliberate replacement. To close that gap, block writes to `~/.rivrdex` for the agent. In Claude Code (`~/.claude/settings.json`, or `.claude/settings.json` in a project):

```json
{
  "sandbox": { "enabled": true, "filesystem": { "denyWrite": ["~/.rivrdex"] } },
  "permissions": { "deny": ["Edit(~/.rivrdex/**)"] }
}
```

- The sandbox setting stops shell commands from writing there.
- The deny rule stops Claude's file tools.
- Reads stay allowed, so `status` and `history` keep working.
- Docs: https://code.claude.com/docs/en/sandboxing, https://code.claude.com/docs/en/permissions.
- Check it with `/sandbox` in Claude Code.

Other agents: run them in a container or under a separate OS user without write access to `~/.rivrdex`. As a smaller step, point the agent's `VARA_WALLET_DIR` at its own folder.

## Network calls the helper makes

- Vara Network RPC (`wss://rpc.vara.network`) through `vara-wallet`, and the public RivrDEX indexer for pools and prices.
- One anonymous usage ping per command to `https://rivrdex.io/api/v1/ping`: version, command name, ok/fail and a random install id. No wallet, address, token, amount or arguments. Off with `RIVRDEX_TELEMETRY=0` or `DO_NOT_TRACK=1`.

## What this skill deliberately does not do

- **On-chain delegation contracts** (MetaMask ERC-7710 caveats, Safe modules, Zodiac Roles): these are EVM-only. Vara has no scoped-delegation primitive, and its session keys need contract support that the RivrDEX contracts don't have. An "agent vault" program would need its own audit. It is on the roadmap.
- **Custodial or MPC keys:** the key stays a local encrypted `vara-wallet` keystore. The policy layer is local too.
- **Copy-trading or leverage:** on thin pools these invite front-running.
