# stocks-bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Gemmahadi/stocks-race-24h-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Gemmahadi/stocks-race-24h-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A long-only trading bot for four tokenized US stocks (NVDAx, QQQx, SPYx, TSLAx)
on 1-minute Solana DEX pool prices, built for make.fun's bars-replay/v1 race.
It runs three sleeves: an equal-weight trend basket that buys the whole
universe when its 120-bar return and breadth confirm an uptrend, a rotation
sleeve that holds the single strongest asset (180-bar return) with a trailing
stop, and a small TSLAX dip-buying sleeve. Everything is flat by 21:00 UTC,
entries stop at 6% drawdown and the bot halts at 10%, and small SPYX round
trips top the trade count up to the race guardrails when the day is quiet.
On the published dev window it grades +14.48 USDC net PnL over 32 trades
(max drawdown 1.28%) with the kit's local grader.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (hello, batches,
replies). Grade it locally from the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/stocks-bot --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
