# Hourly Solana Trading Bot — "buy-and-hold-plus"

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/JaMorantGoat/hourly-solana-trading-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/JaMorantGoat/hourly-solana-trading-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

Entry for the make.fun bounty
[Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
(slug `u-anhtan7d123-hourly-solana-trading-3554cf3e`).

TypeScript bot for the house `solana-bars-1h` / `agent-fun/bars-replay/v1`
replay: hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
long-only, ranked by Net PnL on the final 72-hour window, with a prize only
for beating the buy-and-hold baseline (guardrails: at least 8 trades, max
drawdown at most 25%).

## Strategy

A low-turnover regime overlay on a diversified basket — see the header of
`main.ts` for the full rules and rationale. In short:

1. **Staged entry.** ~40% of equity into all priced symbols on the first
   tradable bar, tilted to SOL/WETH/JITOSOL, so the bot participates if the
   window rises from the start without committing fully before any signal.
2. **12-bar regime rebalancing.** Symbols are scored by volatility-adjusted
   6/12/24-bar momentum plus EMA(12) trend distance. Exposure follows the
   market regime (median 12-bar return + breadth): 97% top-4 when clearly
   rising, 82% top-5 neutral, 40% top-3 falling, 20% best defensive pair in
   a severe downtrend. Inverse-volatility weights, 24.5% per-name cap,
   sticky holdings (a held top-5 name is kept) and no-trade bands keep
   turnover — and therefore the ~30 bps round-trip cost — down.
3. **Risk brakes.** A 6-bar crash check (median 6-bar return < -2.5%) cuts
   to the severe target between rebalances; wide catastrophic stops
   (-9% from entry, -11% trailing after +6%) with a 12-bar cooldown; an
   8% portfolio-drawdown brake halves target exposure.

Everything is deterministic: no clock, environment or randomness, stable
tie-breaking, sorted order emission — two runs give byte-identical logs.

## Layout

- `main.ts` — the bot (entrypoint; runs as `node main.ts`, Node >= 22.18).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.
- `.makefun/owner.json` — wallet claim file for the GitHub entry route.
- `LICENSE` — MIT.

## Local testing

Graded locally with the official kit CLI (`grade-local --driver process`)
on the published dev window, plus an independent Python simulator
(next-open fills, 10 bps fee + 5 bps slippage per side) over rolling
72-hour windows of the dev data and its sign-flipped mirror, to check the
strategy is not tuned to one falling window. Numbers are reported in the
submission notes; the dev window is a downtrend (buy-and-hold about
-8.6% over 136 bars), so dev PnL alone is not the selection criterion —
margin over buy-and-hold across rolling windows and the mirror is.
