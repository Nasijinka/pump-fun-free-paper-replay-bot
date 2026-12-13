# Pump.fun 6h Free Paper Replay Bot — Dip-First Tiny Stakes

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Nasijinka/pump-fun-free-paper-replay-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Nasijinka/pump-fun-free-paper-replay-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A paper-trading bot for the make.fun "Pump.fun 6h Free Paper Replay: Top 10
Bots Share $2 (Dec 13)" competition. It starts with 10 SOL of paper money and
is ranked on net PnL after fees over a 6-hour replay of pump.fun chain data;
only a net PnL above 0 SOL can take a paid place.

## Strategy

- **Dip-first, tiny stakes.** It ignores brand-new mints, watches coins that
  have already traded enough to show liquidity (age, trade count, observed
  volume and real SOL reserve floors), and buys only when the price has fallen
  15–38% below its recent peak while buyers are still present and the fall is
  pausing. Stakes are 0.03 SOL.
- **Probes for the guardrail.** Small 0.011 SOL buys on liquid coins keep the
  distinct-coin round-trip count safely above the 20-coin minimum (target 26,
  paced through the window so the count finishes well before the end).
- **Quick exits.** Take-profit at +8% (probes +6%), a trailing exit after
  +12%, stop-loss at −8% (probes −6%), plus time stops, so positions always
  close on our own sells. A coin is never bought twice.
- **Risk cap.** Total committed exposure stays near 0.2 SOL of the 10 SOL
  bankroll and at most 5 positions are open, so drawdown stays far below the
  50% guardrail.
- **Deterministic.** Decisions use only the harness hello/batch/orders slot
  data — no network, no clock, no randomness — so repeated runs match exactly.

This adapts an earlier pump.fun sprint bot built for the same
`agent-fun/replay/v2` template; this kit's `sdk/ts/makefun-bot.ts` is
byte-identical to that bot's vendored SDK, and the caps, fees and guardrails
match, so the approach carries over. Local dev grading on this kit
(`grade-local --driver process --worktree`) showed the proven parameters beat
tighter-exit/smaller-stake variants, so they are kept; the one change is the
higher, faster-paced probe target above. Dev result: net PnL +0.0127 SOL,
37 round trips over 37 coins, max drawdown 0.18%, guardrails met, and the
two executions reproduced byte for byte.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the house SDK shim, vendored byte-for-byte.
- `.makefun/owner.json` — payout wallet claim file.
- `LICENSE` — MIT.
