[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/zenganteng0987/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/zenganteng0987/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

# btc-race-24h-20261130-0200

A trading bot for the make.fun "Race a BTC trading bot live for 24 hours" bounty.
It trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, starting
from 1,000 USDC of paper money, long only.

## Strategy

Two engines share one long-only position, tracked as separate lots:

1. **BigDip** — the money maker. When the 60-minute range is wide (>= 100 bps)
   and the close has bounced 10-15 bps off the 60-minute low, it buys near-full
   size ($1000) and rides the recovery with a +300 bps take-profit, a 150 bps
   trailing stop, and a 150 bps hard stop. On the dev window it caught one
   washout (bought 08:25 UTC near the day's low) and rode the recovery for
   about +$32 before the trailing stop took it out near the top.
2. **SmallDip** — $100 lots that keep the bot trading through quiet stretches.
   When the 15-minute range is >= 50 bps and the close sits 2-10 bps above the
   15-minute low, it buys one $100 lot and exits at +100 bps, a 40 bps trailing
   stop, or a 30 bps hard stop. One lot at a time, with a 5-bar cooldown after
   each sale.

## Local dev grade

Dev window (24h, 1,440 bars, official `grade-local --driver process --worktree`):
**net PnL +$31.324394, 5 trades, max drawdown 1.0049%, fees $0.972729,
Sharpe 0.0396, win rate 33.3%**. Passes the dev gate (net PnL > $0) and meets
the race guardrails (≥ 1 trade, drawdown ≤ 25%). L1 regrade reproduced byte
for byte; result_sha256 3058a7a3bde24fa08328b6f37ea62d54974104d543f76fec181aeda2f50ae616.

## Run

`node main.ts` (Node 22+, type stripping, standard library only). The bot speaks
`agent-fun/bars-replay/v1` on stdin/stdout (via `vendor/makefun-bars.ts`, the kit's
SDK shim, unchanged). No network, no wall clock, no randomness: two runs on the
same data produce the same replies.
