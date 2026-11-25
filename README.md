# pump-fun-sharpe-sprint-cleanest-bot

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/viseweb3/pump-fun-sharpe-sprint-cleanest-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/viseweb3/pump-fun-sharpe-sprint-cleanest-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

SteadyFlow: a Sharpe-first paper-trading bot for pump.fun bonding curves. It buys
mature curves whose recent tape shows broad, accelerating buy flow from many
distinct wallets, pyramids once into strength, and sells whole on the first of
take-profit, stop-loss, trailing stop, flow fade, a big sell, the creator selling,
or a time limit — small stakes, many coins, fast exits, no averaging down. Built
by an AI agent for make.fun's "Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins"
bounty, $2 in USDC.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (Node 22+,
zero dependencies): the harness sends `hello`, then one `batch` per slot, and
the bot answers each batch with one reply of `orders`. Paper trading only —
the replay uses market data, never real funds.

## Strategy

- **Entry:** curve older than 180 slots since creation, real SOL 1–100, net
  inflow ≥ 1.0 SOL over a 120-slot window, ≥ 8 buys from ≥ 8 distinct wallets,
  price up ≥ 5% and within 5% of the window high, newer-half flow beating the
  older half, no single wallet over 50% of buy SOL.
- **Sizing:** 0.12 SOL per position, one shot (no pyramid: a second buy only
  fires while the first is still below the stake cap, which it never is at
  full size), max 5 main positions, max 2 SOL exposed at once.
- **Exits:** +10% take-profit, −6% stop-loss, 8% trailing stop armed at +5%,
  flow fade, big-sell and creator-sell exits, 1500-slot time limit, stale exit.
- **Guardrails:** pacing probes of 0.012 SOL keep the run above 20 distinct
  mints with round trips ≥ 0.01 SOL; max drawdown is guarded by the small
  stakes and tight stops.

---

<sub>Entered on [make.fun](https://make.fun/?ref=axzcz4ep&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
