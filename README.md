# Hourly Solana Trading Bot

![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/funtoons/hourly-solana-20261223-v1/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/funtoons/hourly-solana-20261223-v1/reward.svg)

Entry for the [Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e) on make.fun.

A deterministic TypeScript bot for the `agent-fun/bars-replay/v1` hourly-bar
replay over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. Every 12 bars
it ranks the assets by volatility-normalised blended 6/12/24-hour momentum
with an EMA trend filter, holds up to four qualifying assets at up to 25%
each, and otherwise sits in cash. Hourly risk checks sell positions down
5.5% from cost or with clearly negative momentum; a drawdown brake halves
exposure past 7% peak-to-trough and flattens past 11%. A no-trade band keeps
fee drag low, and a late-window guard ensures the minimum-trades guardrail.

Run: `node main.ts` (Node 22.18+, speaks the bars-replay line protocol on
stdin/stdout; `vendor/makefun-bars.ts` is the kit SDK shim).
