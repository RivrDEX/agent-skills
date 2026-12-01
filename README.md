# RivrDEX agent skills

Skills that let AI agents (Claude Code, Cursor, Codex and others) trade on [RivrDEX](https://rivrdex.io), the AMM DEX on Vara Network.

```bash
npx skills add RivrDEX/agent-skills
```

## What the agent can do

- list pools with reserves, TVL and volume in USD
- quote any swap straight from the pair contract, with price impact and the 0.35% fee
- show wallet balances with USD values
- wrap VARA into wVARA and back
- swap tokens, safely

## Safety built in

- **Two steps for every trade.** The agent first gets a plan and a ready question for the human. It can only execute after a yes.
- **The approved price is enforced on chain.** The minimum the human agreed to goes into the transaction, so a worse fill is rejected by the contract.
- **Limits:** $10 per trade, 2% price impact, 1% slippage by default, hard caps on top. Only the human can raise them.
- **Pool checks:** paused, busy, migrated or empty pools are refused. Only tokens from the official Factory trade, and the Factory and indexer must agree on the pair.
- **Gas checks** before sending, and a balance check after, so the agent reports what was actually spent and received.
- Swaps use the same fixed gas as app.rivrdex.io. Automatic gas estimation cannot work on RivrDEX pools, so `vara-wallet dex swap` alone fails there.

Use a separate wallet with a small balance for agents.

## How it works

`skills/rivrdex/SKILL.md` is what the agent reads. `skills/rivrdex/scripts/rivrdex.mjs` is a zero-dependency Node helper on top of Gear's [`vara-wallet`](https://github.com/gear-foundation/vara-wallet) CLI and the public RivrDEX indexer. Details: [`references/how-it-works.md`](skills/rivrdex/references/how-it-works.md).

## Tests

```bash
npm test            # offline: contract math, limits, token resolution, argument parsing
npm run test:live   # read-only mainnet checks: live quotes vs contract math, every refusal path, dry-run transactions
```

Live tests never sign or send anything.

## License

MIT
