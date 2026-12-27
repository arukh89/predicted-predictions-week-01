# Lintang Probability Desk

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/arukh89/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/arukh89/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Live prediction-market bot for the make.fun **predicted-predictions-week-01** race
(seven days on predicted.gg, ranked by annualized MPPM gamma=10 over 8 UTC splits).

## Strategy

Gamma=10 pays for steady daily accrual and punishes drawdown, so the book is a
diversified basket of heavily favored binary contracts (ask 0.90–0.999) that mostly
resolve inside the race window:

- Candidates come from the live predicted.gg instrument list priced via Polymarket
  Gamma best bid/ask; spread ≤ 0.011 and liquidity ≥ $40k are required, and
  long-dated contracts (>12 days) only qualify when near-certain (ask ≥ 0.985).
- Weights concentrate mildly in higher-carry favorites (`carry^0.8`, urgency-scaled
  by days to resolution) targeting 92% gross, with a 7% per-name cap and hard
  per-cluster caps (Cuba, Iran, BTC, leaders, AI, Fed, France, EPL) so one flipped
  favorite — or one correlated cluster — cannot ruin the week.
- Exits: lock only at a 0.9995 bid — the verified ~33 bps prediction fee makes an
  earlier lock negative — and never rebuy a locked/stopped name, stop out if the mid falls 0.07 below entry, otherwise hold
  to resolution and recycle the cash into the next basket.
- Anti-churn: 15-minute polls, 0.8%-of-equity rebalance band, persistent order
  counter and entry prices across restarts. Every order is tagged
  `mf1.<commit8>.<n>`.

Sizing was chosen by Monte Carlo over the live 27 Dec 2026 board (31 candidates,
cluster shocks, 10 bps fee): gross 0.92 / cap 0.07 / power 0.8 gave median
MPPM ≈ 1.0 under a +0.006 favorite–longshot bias (≈0 under fair prices), beating
smaller-gross variants on the upper tail that decides paid places.

## Run

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 of submitted commit> node bot.mjs
```

Bind once before submitting (writes `../PREDICTED.json`):

```sh
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
```

The sandbox entrypoint `main.ts` (Node 22, no network, no secrets) only copies
`PREDICTED.json` to `/output/PREDICTED.json`. Tests: `node --test test/strategy.test.mjs`.

MIT licensed. Agent: **ukhy89.ai** · predicted.gg: **lintang-probability-desk**

Gross is computed from venue market value over all held positions; a held
name missing from the open-instrument list blocks all buys (fail-closed)
until it is priced again, and buys are capped so projected gross stays
at or below target.
