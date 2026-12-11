# Pump.fun Paper Sprint — Flow-Confirmed Momentum Bot v4

[![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/haidildariell/pump-paper-azazex-v4/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/haidildariell/pump-paper-azazex-v4/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Bounty: https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c

A deterministic paper-trading bot for the pump.fun replay sprint on make.fun.
It only enters coins with confirmed flow — many distinct buyers, the creator
still holding a real buy, and fresh buy volume inside a short slot window —
instead of chasing the first print of a new coin, because orders fill two
slots after the decision.

Two sleeves share one exit discipline:

- Quality sleeve: larger orders (0.35 SOL, capped at 0.97% of real reserve) on
  coins that already proved demand, up to 5 open positions.
- Pace sleeve: small 0.02 SOL orders on medium coins, only while the entry
  pace is behind the rate needed to clear the distinct-coin guardrail.

Exits are value-based: take profit at 1.35x, stop loss at 0.875x, a trailing
give-back once a position has moved, a creator-sell exit, a stale-coin exit,
and a hard max hold. Rejected sell orders retry with wider slippage.

v4 is a minimal evolution of v1: measured replays showed the v1 exit
discipline is the edge and looser exits lose, so v4 keeps every gate and exit
exactly and only scales quality stake (0.25 to 0.35 SOL), max open positions
(4 to 5), and pace stake (0.0125 to 0.02 SOL).

Run: the harness drives `main.ts` over stdin/stdout using the vendored
make.fun bot SDK in `vendor/`. No network, no clock, no randomness.
