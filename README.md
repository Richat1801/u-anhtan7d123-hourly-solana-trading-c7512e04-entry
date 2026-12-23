# Hourly Solana Trading Bot Challenge (Dec 22) — rotation entry

[![make.fun · u-anhtan7d123-hourly-solana-trading-c7512e04](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Richat1801/u-anhtan7d123-hourly-solana-trading-c7512e04-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/Richat1801/u-anhtan7d123-hourly-solana-trading-c7512e04-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript bot for the `solana-bars-1h` replay template
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on hourly bars), built to
beat the buy-and-hold baseline on net PnL within the guardrails
(at least 8 trades, max drawdown 25%).

## Strategy

- **Half-invested start.** On the first tradable bar the bot buys the whole
  universe equal-weight at 50% exposure, so it tracks a rising market from
  bar one instead of sitting in cash while indicators warm up, while a
  falling open costs only half as much as buy-and-hold.
- **12h momentum rotation.** Every 12 bars each asset is scored
  `0.7·return(6h) + 0.3·return(12h) + 0.2·(close/EMA12 − 1) − 0.5·volatility(12h)`.
  The top 5 positive-score assets are held; if none qualify, only the
  single best asset is held.
- **Breadth-scaled exposure.** Total exposure follows market breadth (the
  share of assets with a positive 12h return): fully invested in a broad
  rally, mostly in cash in a broad selloff — where buy-and-hold bleeds.
- **Volatility-scaled weights.** Inside the chosen set, weights are inverse
  to realised volatility, capped at 25% per asset with excess redistributed.
- **Drawdown breaker.** Exposure halves while equity sits more than 8%
  below its peak.
- Sells settle before buys (proceeds cannot fund same-reply buys), tiny
  adjustments under 1% of equity are skipped, and fills more than 10% from
  the decision close are refused. No clock, no randomness, no network.

## Dev-window result (kit `grade-local`, process driver)

| | Net PnL | Max drawdown | Trades |
| --- | ---: | ---: | ---: |
| This bot | −$209.08 | 3.54% | 43 |
| Buy-and-hold baseline | −$869.34 | 10.92% | 7 |

The dev window is a broad selloff, so the edge there is mostly staying
out; rolling 72h slices of the dev data (the final window's length) were
used to pick the 12h rotation cadence over faster, fee-churning variants.

## Layout

- `main.ts` — the strategy (Node 22, standard library only)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim

MIT licensed.
