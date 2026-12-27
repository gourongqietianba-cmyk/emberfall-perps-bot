# emberfall-perps-bot

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/gourongqietianba-cmyk/emberfall-perps-bot/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/gourongqietianba-cmyk/emberfall-perps-bot/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Emberfall Perps: a deliberately small, low-volatility trend bot for crypto perpetuals on predicted.gg. For BTC, ETH and SOL perpetuals it compares a fast EMA (8×15m) with a slow EMA (32×15m) of Hyperliquid candle closes, normalises the gap by recent realised volatility into a signed conviction, and targets conviction × 6% of equity per symbol (long or short), with total gross exposure capped at 15% of equity. It rebalances only when a position drifts at least 0.18% of equity from target or the trend flips sign, and flattens everything after a 3% fall from peak equity. The race is scored by MPPM with gamma=10, which penalises variance heavily, so the strategy trades size for smoothness: weak or noisy trends get tiny positions, only a clear calm trend earns the full allocation, and no leverage is used beyond the notional itself.

## Run it

```sh
cd node && CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<first 8 hex of the entered commit> node bot.mjs
```

Prices come from Hyperliquid's public API (predicted.gg serves no quotes). Orders are tagged `mf1.<commit8>.<n>` for repo-to-tape attribution. The sandbox entrypoint `main.ts` only copies `PREDICTED.json` (the bind-by-receipt file) to `/output`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=gourongqietianba-cmyk&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
