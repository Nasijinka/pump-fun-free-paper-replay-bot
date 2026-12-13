// Dip-first tiny-stakes paper trader for the Pump.fun 6h Free Paper Replay
// (Dec 13; agent-fun/replay/v2, 10 SOL paper, ranked by net PnL, must beat 0).
//
// Adapted from the earlier pump.fun sprint bot that passed the same template's
// checks: this kit's sdk/ts/makefun-bot.ts is byte-identical to that bot's
// vendored SDK (sha256 4e243d4a...), and the caps/fees/guardrails match
// (5 open positions, 1%-of-real-reserve order cap, >=20 distinct-coin round
// trips of >=0.01 SOL, max drawdown 50%). Local dev grading on this kit showed
// the proven parameters beat tighter-exit/smaller-stake variants, so they are
// kept; the one change is a higher probe target (26 distinct coins) paced a
// little faster, so the guardrail count finishes with more margin.
//
// Idea, in one paragraph: most fresh pump.fun coins go to zero, so this bot never
// chases a brand-new mint and never risks much on one coin. It watches coins that
// have already traded enough to prove some liquidity, waits for the price to fall
// a meaningful amount below its recent high while volume is still coming in, and
// only then buys a tiny stake (0.02-0.03 SOL of the 10 SOL paper bankroll). Small
// 0.011 SOL "probe" buys on liquid coins keep the distinct-coin round-trip count
// safely above the guardrail minimum. Every position has a quick take-profit, a
// stop-loss and a time stop, total exposure is capped near 0.2 SOL, and a coin is
// never bought twice. Everything is decided from the hello/batch/orders slot data
// the harness sends: no network, no clock, no randomness, so two runs of the same
// replay produce byte-identical orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing (lamports) -------------------------------------------------------
const MAIN_STAKE = 30_000_000n; // 0.030 SOL, the normal dip buy (dilutes tx fees)
const STRONG_STAKE = 30_000_000n; // 0.030 SOL, same cap for a deep, heavy-volume dip
const PROBE_STAKE = 11_000_000n; // 0.011 SOL, just over the 0.01 SOL round-trip floor
const EXPOSURE_CAP = 200_000_000n; // never more than ~0.2 SOL committed at once

// ---- entry filters -----------------------------------------------------------
// First dev run traded 51 coins and fees ate the gross gain, so entries are
// pickier now: fewer, more liquid dips, and probes paced to finish the
// distinct-coin count well inside a 6-hour window.
const MIN_AGE_SLOTS = 1_500; // ~10 minutes old: skip the newest, wildest mints
const MIN_TRADES = 40; // the coin must have a real trading history
const MIN_VOLUME_SOL = 6; // cumulative traded volume we have observed, in SOL
const MIN_REAL_RESERVE_SOL = 3.2; // liquidity floor (also makes the size cap fit)
const DIP_MIN = 0.15; // buy only 15%..38% below the recent peak price
const DIP_MAX = 0.38;
const PEAK_FRESH_SLOTS = 6_000; // the peak must be recent, not ancient history
const PROBE_MIN_AGE_SLOTS = 800;
const PROBE_MIN_TRADES = 25;
const PROBE_MIN_VOLUME_SOL = 2;
const PROBE_MIN_REAL_SOL = 1.3;
const PROBE_DIP_MIN = 0.05;
const PROBE_TARGET_DISTINCT = 26; // distinct coins to have started, guardrail is 20

// ---- exit rules (fractions of cost, after estimated sell fees) ---------------
const TAKE_PROFIT = 0.08;
const TRAIL_ARM = 0.12; // once up 12%, sell if it gives back 4 points
const TRAIL_GIVEBACK = 0.04;
const STOP_LOSS = -0.08;
const TIME_STOP_SLOTS = 4_500; // ~30 minutes: leave if it has not worked by then
const HARD_STOP_SLOTS = 12_000;
const PROBE_TAKE_PROFIT = 0.06;
const PROBE_STOP_LOSS = -0.06;
const PROBE_TIME_STOP_SLOTS = 1_200;
const SELL_FEE_FRACTION = 0.0125; // protocol + creator fee estimate on the way out
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 900;

interface Coin {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyVolumeSol: number;
  sellVolumeSol: number;
  peakPrice: number;
  peakSlot: number;
  lastPrice: number;
  emaFast: number; // short price average: is the fall at least pausing?
}

interface Held {
  entrySlot: number;
  probe: boolean;
  bestPnl: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>(); // one shot per coin, ever
const completed = new Set<string>(); // distinct coins with a finished round trip
let firstBatchSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Lamports per token, scaled up so the float keeps useful precision.
  return (Number(virtualQuote) / Number(virtualToken)) * 1e6;
}

function observe(mint: string, slot: number, price: number, sol: number, isBuy: boolean): void {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      firstSlot: slot,
      lastTradeSlot: slot,
      trades: 0,
      buyVolumeSol: 0,
      sellVolumeSol: 0,
      peakPrice: price,
      peakSlot: slot,
      lastPrice: price,
      emaFast: price,
    };
    coins.set(mint, coin);
  }
  coin.lastTradeSlot = slot;
  coin.trades += 1;
  if (isBuy) coin.buyVolumeSol += sol;
  else coin.sellVolumeSol += sol;
  if (price > coin.peakPrice) {
    coin.peakPrice = price;
    coin.peakSlot = slot;
  }
  coin.lastPrice = price;
  coin.emaFast = coin.emaFast === 0 ? price : coin.emaFast * 0.85 + price * 0.15;
}

function prune(slot: number): void {
  if (coins.size < 4_000) return;
  for (const [mint, coin] of coins) {
    if (held.has(mint)) continue;
    if (slot - coin.lastTradeSlot > 20_000) coins.delete(mint);
  }
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    const elapsed = batch.slot - firstBatchSlot;
    const orders: OrderInput[] = [];
    const tradedThisBatch = new Set<string>();

    // Learn from this batch's events first: prices, volume, peaks.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            firstSlot: e.slot,
            lastTradeSlot: e.slot,
            trades: 0,
            buyVolumeSol: 0,
            sellVolumeSol: 0,
            peakPrice: p,
            peakSlot: e.slot,
            lastPrice: p,
            emaFast: p,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        observe(e.mint, e.slot, p, Number(BigInt(e.sol_amount)) / 1e9, e.is_buy);
        tradedThisBatch.add(e.mint);
      }
    }

    // Book-keep fills: which coins finished a round trip, which buys landed.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= 10_000_000n) {
        everBought.add(fill.mint);
      }
      if (fill.side === 'sell' && everBought.has(fill.mint) && !state.positions.has(fill.mint)) {
        completed.add(fill.mint);
        held.delete(fill.mint);
      }
    }
    // Positions the harness closed for us (complete/flatten) leave `held` too.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!pendingBuy) held.delete(mint);
      }
    }

    const pendingSell = new Set<string>();
    let committed = 0n;
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else committed += BigInt(p.order.quote_lamports);
    }
    for (const pos of state.positions.values()) committed += pos.cost_lamports;

    // ---- exits first: quick profit, stop-loss, trailing, time stop ----------
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const meta = held.get(mint) ?? { entrySlot: batch.slot, probe: false, bestPnl: 0 };
      held.set(mint, meta);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const estValue = (Number(pos.token_amount) * price) / 1e6; // lamports, pre-fee
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const pnl = (estValue * (1 - SELL_FEE_FRACTION)) / cost - 1;
      if (pnl > meta.bestPnl) meta.bestPnl = pnl;
      const age = batch.slot - meta.entrySlot;
      const takeProfit = meta.probe ? PROBE_TAKE_PROFIT : TAKE_PROFIT;
      const stopLoss = meta.probe ? PROBE_STOP_LOSS : STOP_LOSS;
      const timeStop = meta.probe ? PROBE_TIME_STOP_SLOTS : TIME_STOP_SLOTS;
      const shouldSell =
        pnl >= takeProfit ||
        pnl <= stopLoss ||
        (meta.bestPnl >= TRAIL_ARM && pnl <= meta.bestPnl - TRAIL_GIVEBACK) ||
        (age >= timeStop && pnl < 0.02) ||
        age >= HARD_STOP_SLOTS;
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        committed -= pos.cost_lamports;
      }
    }

    // ---- entries: rank this batch's traded coins, best dip first ------------
    const freeSlots =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && committed < EXPOSURE_CAP) {
      interface Candidate {
        mint: string;
        stake: bigint;
        probe: boolean;
        score: number;
      }
      const candidates: Candidate[] = [];
      // Pace the probes: aim to have started PROBE_TARGET_DISTINCT coins, spread
      // over the window instead of firing them all in the first minutes.
      const desiredDistinct = Math.min(
        PROBE_TARGET_DISTINCT,
        8 + Math.floor(elapsed / 1_000),
      );
      const needProbe = everBought.size < desiredDistinct && completed.size < PROBE_TARGET_DISTINCT;

      for (const mint of tradedThisBatch) {
        if (everBought.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (coin === undefined || curve === undefined || curve.complete) continue;
        if (coin.peakPrice <= 0 || coin.lastPrice <= 0) continue;
        const age = batch.slot - coin.firstSlot;
        const volume = coin.buyVolumeSol + coin.sellVolumeSol;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        const dip = 1 - coin.lastPrice / coin.peakPrice;
        const stabilising = coin.lastPrice >= coin.emaFast * 0.995;
        const buyShare = volume > 0 ? coin.buyVolumeSol / volume : 0;

        const isMainDip =
          age >= MIN_AGE_SLOTS &&
          coin.trades >= MIN_TRADES &&
          volume >= MIN_VOLUME_SOL &&
          realSol >= MIN_REAL_RESERVE_SOL &&
          dip >= DIP_MIN &&
          dip <= DIP_MAX &&
          batch.slot - coin.peakSlot <= PEAK_FRESH_SLOTS &&
          stabilising &&
          buyShare >= 0.55;
        if (isMainDip) {
          const strong = dip >= 0.18 && dip <= 0.35 && volume >= 8;
          candidates.push({
            mint,
            stake: strong ? STRONG_STAKE : MAIN_STAKE,
            probe: false,
            // Prefer a solid dip, real volume and buyers still present.
            score: dip * 2 + Math.min(volume, 20) / 20 + buyShare,
          });
          continue;
        }
        const isProbe =
          needProbe &&
          age >= PROBE_MIN_AGE_SLOTS &&
          coin.trades >= PROBE_MIN_TRADES &&
          volume >= PROBE_MIN_VOLUME_SOL &&
          realSol >= PROBE_MIN_REAL_SOL &&
          dip >= PROBE_DIP_MIN &&
          dip <= DIP_MAX &&
          stabilising;
        if (isProbe) {
          candidates.push({
            mint,
            stake: PROBE_STAKE,
            probe: true,
            score: dip + Math.min(volume, 10) / 20,
          });
        }
      }

      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slotsLeft = freeSlots;
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      for (const cand of candidates) {
        if (slotsLeft <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        // The harness caps a batch's buys on one coin at 1% of its real reserve.
        if (state.maxBuyLamports(cand.mint) < cand.stake) continue;
        if (committed + cand.stake > EXPOSURE_CAP) continue;
        if (freeCash < cand.stake + txFee) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: cand.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        held.set(cand.mint, { entrySlot: batch.slot, probe: cand.probe, bestPnl: 0 });
        everBought.add(cand.mint);
        committed += cand.stake;
        freeCash -= cand.stake + txFee;
        slotsLeft -= 1;
      }
    }

    prune(batch.slot);
    return orders;
  },
});

// Keep the constant referenced so the sizing above reads in SOL at a glance.
void LAMPORTS_PER_SOL;
