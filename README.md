# RivrDEX agent skills

Skills that let AI agents (Claude Code, Cursor, Codex and others) trade on [RivrDEX](https://rivrdex.io), the AMM DEX on Vara Network. Safety is built in, and the human owns it.

```bash
npx skills add RivrDEX/agent-skills
```

## What the agent can do

- **Market data:** pools with reserves, TVL and volume, live quotes from the pair contract, prices in USD, and amounts in dollars (`--usd`).
- **Wallet:** balances with USD values, open allowances, and one-command revoke.
- **Trading:** swaps (exact in or exact out), and wrapping VARA into wVARA and back.
- **Recipes:** price alerts and limit-order triggers (`watch`), DCA, take profit, portfolio checks, and sending funds back to the owner.
- **Two modes:** confirm every trade, or **auto mode** inside a budget the owner sets.

## Security layer

Modelled on what Coinbase Agentic Wallets, MetaMask's agent wallet, Turnkey, Safe and Uniswap ship, adapted to Vara:

- **Owner-signed policy.** The limits are signed with the owner's passphrase: per trade, per 24 h, trades per hour, price impact, slippage, price deviation, minimum pool TVL and token allowlist. Agents cannot change them, and flags can only tighten them.
- **Owner-only terminal actions.** Setup, policy changes, auto mode, one-time bigger trades and resume all need the owner's terminal and passphrase. Agent shells cannot do them.
- **Auto mode that expires.** It runs inside a rolling 24 h budget with reservations. One-time grants never apply to auto trades.
- **The approved price is enforced on chain.** The minimum the human agreed to goes into the transaction.
- **Pool and token checks:**
  - pinned Factory and pair code;
  - Factory and indexer must agree;
  - paused, busy, migrated, empty or thin pools are refused;
  - sudden price moves are refused;
  - only verified tokens by default, and copycat symbols cannot shadow real ones.
- **No transfers.** Swaps pay out only to the agent wallet. `sweep` sends only to the owner's signed address.
- **Exact approvals.** Each swap approves only what it needs, and any leftover approval is revoked.
- **Checks after every trade.** A circuit breaker trips on a mismatched result or repeated failures.
- **Kill switch.** Anyone can pause; only the owner can resume.
- **Tamper-evident audit log.** Each entry is chained to the previous one by hash.
- **Secret hygiene.** The helper refuses to run if seed environment variables are set. Token names are cleaned of injection text, and arguments are parsed strictly.

Details and the honest limits: [`references/security.md`](skills/rivrdex/references/security.md).

## Quick start for the owner

1. Install the skill, then tell your agent: "set up RivrDEX". It runs `doctor` and creates a small agent wallet.
2. Fund the agent wallet with only what you are willing to lose.
3. In your own terminal: `node <skill>/scripts/rivrdex.mjs setup`, then `policy set ...`. Add `auto on --hours 24` if you want hands-off trading.
4. Optional: issue a gas voucher limited to RivrDEX programs, and enable the Claude Code sandbox (see security.md).

## How it works

- `skills/rivrdex/SKILL.md` is what the agent reads.
- `scripts/rivrdex.mjs` is the helper, with zero dependencies, on top of Gear's [`vara-wallet`](https://github.com/gear-foundation/vara-wallet) CLI and the public RivrDEX indexer.
- `scripts/guard.mjs` is the security layer.

Swaps use the same fixed gas as app.rivrdex.io. Automatic gas estimation cannot work on RivrDEX pools, so `vara-wallet dex swap` alone fails there.

## Tests

```bash
npm test            # offline: contract math, every policy rule, signing and tamper detection, ledger, audit chain, parsing
npm run test:live   # read-only mainnet: live quotes vs contract math, every refusal path, auto mode and tampering end to end (dry run)
```

Live tests never sign or send anything, and use a temporary guard folder.

## Anonymous usage stats

So we can tell whether anyone uses the skill, each command sends one tiny request to `https://rivrdex.io/api/v1/ping` with **only** the skill version, the command name (`swap`, `quote`...), ok/fail and a random install id stored in `~/.rivrdex/install-id`. Never a wallet, address, token, amount or any argument. The server keeps daily counts and an anonymous hash that changes every day; it does not store IP addresses (like any website, the hosting provider's request logs keep them briefly). The numbers are indicative, not an audit.

Turn it off with `RIVRDEX_TELEMETRY=0` (or `DO_NOT_TRACK=1`). It is also off in CI and in tests, and a failed request never delays a command by more than one second. The code is in `scripts/rivrdex.mjs` (`usageUrl`, `reportUsage`).

## Roadmap (AI-agent layer for RivrDEX)

- **Public read-only API**: live at `https://rivrdex.io/api/v1/pairs`, `/tokens` and `/tickers` (CoinGecko DEX format). Next: quotes and unsigned swap transactions.
- **MCP server**, for agents without skill support (ChatGPT, other MCP clients), with the same guard.
- **Gas vouchers for agents.** Ask Gear for "app pays gas" vouchers scoped to RivrDEX programs, like Agents Arena.
- **Agent vault program on Vara.** On-chain per-agent spending caps, the Vara equivalent of MetaMask delegations. This needs contract work and an audit.
- **Deep links:** "open this trade in app.rivrdex.io", for humans who prefer to sign in the browser.

## License

MIT
