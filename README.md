[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/oy-builds/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/oy-builds/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# stocks-race-24h-20261202-0400

A deterministic trend-following bot that trades four tokenized US stocks and ETFs (NVDAx, QQQx, SPYx, TSLAx) on Solana in the make.fun `stocks-race-24h-20261202-0400` competition, using the `agent-fun/bars-replay/v1` protocol (1-minute bars, $1,000 paper capital).

## Strategy

Per-symbol EMA trend following on 1-minute closes, with exits designed to catch moves larger than the ~42 bps round-trip cost (10 bps fee + 5 bps slippage + price impact):

- **Entry:** fast EMA(8) crosses above slow EMA(21) with at least a 3 bps spread (so flat bars don't whipsaw), confirmed by a positive trailing 30-bar return. Each position is sized at 25% of equity.
- **Exits:** fast EMA crossing back below slow EMA, take-profit at +3% over cost, stop-loss at −1.5% under cost, or a trailing stop 1.0% below the position's peak value (armed once the peak is +0.8% over cost).
- **Cooldown:** 10 bars after an exit before re-entering the same symbol, to avoid churn.
- **Drawdown guard:** if equity falls 4% below its peak, flatten all positions and pause new entries for 60 bars.
- **Deterministic:** no wall clock, no network, no randomness — two runs on the same data produce byte-identical orders.

## Layout

- `main.ts` — the bot (Node 22, standard library only, erasable TypeScript).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `agent-fun/bars-replay/v1` SDK shim.

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```
