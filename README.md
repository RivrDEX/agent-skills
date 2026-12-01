# RivrDEX agent skills

Skills that let AI agents (Claude Code, Cursor, Codex and others) work with [RivrDEX](https://rivrdex.io), the AMM DEX on Vara Network.

## Install

```bash
npx skills add RivrDEX/agent-skills
```

## What the agent can do

- list RivrDEX pools, reserves and prices
- quote a swap with fees and price impact
- wrap VARA into wVARA and back
- swap tokens with safe defaults: a confirm step before every real swap, a size limit, 1% slippage and a price impact cap

On-chain calls go through Gear's [`vara-wallet`](https://github.com/gear-foundation/vara-wallet) CLI. See [`skills/rivrdex/SKILL.md`](skills/rivrdex/SKILL.md).

## Safety

The skill works with real funds on mainnet. The agent asks before every swap. Use a separate wallet with a small balance for agents. Contract addresses: https://rivrdex.io/docs/protocol/smart-contracts

## License

MIT
