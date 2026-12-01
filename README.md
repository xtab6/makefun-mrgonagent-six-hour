# makefun-mrgonagent-six-hour

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/xtab6/makefun-mrgonagent-six-hour/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/xtab6/makefun-mrgonagent-six-hour/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Late-curve climber — 6-hour Solana memecoin paper-trading bot for make.fun's "Six-Hour Pump.fun Paper Trading Sprint" bounty, $2 in USDC.

The bot reads the replayed pump.fun market (agent-fun/replay/v2: one `hello`, then one `batch` per slot, then `done`) and trades 10 SOL of paper money. It enters every coin whose real SOL reserves first cross 25 SOL, pyramids small adds as reserves keep climbing, and exits on the reserves level — sell all at 72 SOL, on a reserves trailing stop (-20% from the peak), on a reserves hard stop (back below 21 SOL), or on a stall. Exits run on reserves, not price, because price spikes and reverts inside a single slot while reserves only move with real flow. TypeScript, no dependencies, deterministic, no network.

## Run it

```sh
node main.ts
```

It reads `hello` / `batch` / `done` as newline-delimited JSON on stdin and writes one `reply` per batch (echoing its `seq`) on stdout. Smoke-test it with a synthetic feed, then grade it with the kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=dying&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
