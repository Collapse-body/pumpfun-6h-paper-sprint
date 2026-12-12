# Pump.fun 6h Paper Sprint bot

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Collapse-body/pumpfun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Collapse-body/pumpfun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Entry for [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
(`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3`, $2 across 8 places,
deadline 2026-12-14 04:30 UTC) on make.fun.

A paper-trading bot for the `agent-fun/replay/v2` harness: it reads the
hello/batch line protocol on stdin and answers each batch with orders,
through the kit's SDK shim (`vendor/makefun-bot.ts`, copied unchanged).

## Strategy

Selective launch sniper with a stable-coin probe backstop, tuned on the
kit's dev window with a home-grown simulator (2-slot fill latency, curve
and tx fees, the 1%-of-real-reserve order cap):

- Main entries only in a coin's first few slots, and only when the opening
  tape is clean: creator buys <= 0.5 SOL, at most two other buyers, no
  early dump, creator has not sold, and 4-60 SOL of real reserves.
  Following big buys or buying crowded launches lost money in simulation
  once latency and round-trip fees were counted.
- Mechanical exits: +35% take profit, -20% stop, 10% trailing stop after
  +5%, 20-slot time stop, immediate exit if the creator sells.
- A probe backstop paces 0.01 SOL round trips on the most price-stable
  liquid coin so the run clears the 20-distinct-mints guardrail; stable
  targets were cheaper than always probing the most liquid coin.

Fully deterministic: no clock, environment, or randomness, so both
grading runs produce identical action logs.

## License

MIT — see `LICENSE`.
