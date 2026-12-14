# Pump.fun 6h Paper Replay Bot

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/imusic-487/pump6h-replay-bot-20261214/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/imusic-487/pump6h-replay-bot-20261214/reward.svg)

A deterministic paper-trading bot for the make.fun
[Pump.fun 6h Free Paper Replay](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
bounty: 10 SOL of paper money on a replayed pump.fun bonding-curve window, ranked by
net PnL after fees. Paper only; no real funds are traded.

## Strategy

Curve fees (~1.25% a side) plus tx fees punish churn, and most new coins die, so the
bot trades rarely, small, and only once per coin, in two sleeves:

1. **Confirmed momentum, creator still holding.** A curve at least 250 slots old with
   3–85 SOL of real reserve, whose last 60 slots show at least a dozen distinct buyers
   and at least 1 SOL of net inflow, price up 3–40% and still near its window high.
   Any sell by the coin's creator disqualifies it — a creator who already dumped is
   the clearest rug tell on the tape.
2. **Dip on an old curve.** A curve at least 1000 slots old, price 15–35% below its
   1500-slot high, at least 5 SOL of real reserve, creator still holding.

Stakes are 0.1 SOL (momentum) and 0.15 SOL (dip), further capped by the harness's
1%-of-real-reserve order cap, so size scales with liquidity. Buy slippage is tight
(150 bps) so a fill that chased the price during the 2-slot latency is refused rather
than bought high. Exits are mechanical per sleeve — take profit, stop loss, trailing
stop, stale-tape exit, hard time limit — comparing the position's liquidation value
against its cost.

Small 0.012 SOL guardrail probes keep the run above the minimum bar (round trips of
at least 0.01 SOL on at least 20 coins) if the sleeves trade too rarely in a quiet
6-hour window.

Everything is a pure function of the batch stream: no clock, no randomness, no I/O, so
two executions produce byte-identical action logs.

## Layout

- `main.ts` — the bot (Node 22, TypeScript run as-is).
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim, vendored byte for byte from
  the competition kit.
