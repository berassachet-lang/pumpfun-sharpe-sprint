# Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins

![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)
![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/berassachet-lang/pumpfun-sharpe-sprint/rank.svg)
![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/berassachet-lang/pumpfun-sharpe-sprint/reward.svg)

Entry for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on [make.fun](https://make.fun).

## Strategy

Ranked by **hourly Sharpe ratio**, not by raw PnL — so this bot trades for small,
steady, low-variance gains instead of chasing moonshots. Two legs, both buying
only coins whose real SOL reserve has climbed to a level where slow migration
becomes likely, and only while the reserve is still at or near its own peak:

- **Leg A "sprint":** real SOL ≥ 50, size 0.12 SOL. Sell all at +60% vs the
  average fill price; stop-loss at −15% vs the fill-time price.
- **Leg B "feeder":** real SOL ≥ 25, size 0.0105 SOL. Sell all at +50%;
  stop-loss at −10%. Buys the volume the 20-coin guardrail needs, at the
  smallest size that still counts as a round trip (≥ 0.01 SOL).

Both legs: buy slippage 500 bps, sell slippage 3000 bps (exits must execute),
max 5 open positions, one buy per mint per leg, never re-buy a mint a leg
already traded. Fully deterministic: no clock, no randomness, no network —
iteration order is first-seen order, driven only by the harness event stream.

## Why this shape

The dev dataset showed that most coins that complete the bonding curve do it
inside a single slot — before any batch-end decision can act — so chasing
completers at high thresholds is mostly uncatchable. The coins that climb
slowly past 25–50 SOL of real reserve, on the other hand, keep rising often
enough that a +50–60% take-profit banks the run before the dump, while a
tight stop-loss cuts the losers before they crater. Small sizes keep hourly
equity moves tiny, which is exactly what the Sharpe ranking rewards.

## Dev-window behaviour (local simulator on the kit dataset)

Net PnL +0.320 SOL, Sharpe (hourly) +0.218, max drawdown 1.9%, 98 round trips
on 98 distinct mints; all four six-hour chunks PnL-positive. See STATUS.md in
the build workspace for the harness grade-local numbers.

## Files

- `main.ts` — the bot (entrypoint, run with `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 shim (verbatim copy)

## License

MIT — see [LICENSE](LICENSE).
