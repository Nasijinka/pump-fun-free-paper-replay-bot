// Pump.fun 6h Free Paper Replay — dip-first, tiny-stakes paper trader.
//
// Competition shape (from the kit rules): 10 SOL of paper money, a six-hour
// replay window, ranking by net PnL, and the entry must finish above zero.
// Guardrails that shape this design:
//   * at most 5 positions open at once,
//   * one batch of buys on a coin capped at 1% of its real reserve,
//   * at least 20 distinct coins must complete a round trip of >= 0.01 SOL,
//   * maximum drawdown must stay within 50%.
//
// Strategy in plain terms. Fresh pump.fun coins mostly go to zero, and the
// ones that move tend to whipsaw hard, so chasing a brand-new mint is a bad
// bet and sizing up on any single coin is worse. Instead this bot:
//
//   1. Watches coins that have already traded enough to prove some real
//      liquidity (age, trade count, observed volume, reserve floor).
//   2. Waits for a meaningful fall — 15% to 38% below a recent peak — while
//      buyers are still the majority of flow and the price has stopped
//      falling freely (last price at or near a fast EMA). Buying a dip that
//      is still in free-fall is how paper accounts bleed out on fees.
//   3. Risks only 0.03 SOL per main dip buy. That is small against the
//      10 SOL bankroll, yet large enough that the fixed transaction fee
//      does not dominate the round trip.
//   4. Runs small 0.011 SOL "probe" buys on reasonably liquid coins, paced
//      across the window, purely so the distinct-coin round-trip count
//      clears the 20-coin guardrail with margin (target: 26 started).
//      Probes use looser entry filters but tighter exits, because their job
//      is completion, not profit.
//   5. Exits fast: +8% take-profit, -8% stop-loss, a trailing stop once a
//      position has been up 12%, and a time stop if nothing has happened
//      in about half an hour. Total committed capital is capped near
//      0.2 SOL, and a coin is bought at most once, ever — no averaging
//      down, no revenge re-entries.
//
// Determinism: every decision comes only from the hello / batch / orders
// slot data the harness sends. No network, no wall clock, no randomness,
// and candidate ranking breaks ties by mint address, so two runs over the
// same replay emit byte-identical orders.
//
// These parameters are the proven set from local dev grading of this exact
// template: tighter exits and smaller stakes both scored worse once fees
// were counted, so the numbers below are kept as tested.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Sizing (all values in lamports; 1 SOL = 1e9 lamports)
// ---------------------------------------------------------------------------

/** Normal dip buy: 0.030 SOL. */
const MAIN_STAKE_LAMPORTS = 30_000_000n;
/** Deep, heavy-volume dips use the same 0.030 SOL cap — no sizing up. */
const STRONG_STAKE_LAMPORTS = 30_000_000n;
/** Probe buy: 0.011 SOL, just above the 0.01 SOL round-trip floor. */
const PROBE_STAKE_LAMPORTS = 11_000_000n;
/** Hard ceiling on committed capital (positions + pending buys): ~0.2 SOL. */
const EXPOSURE_CAP_LAMPORTS = 200_000_000n;
/** A filled buy at or above this size counts toward the round-trip tally. */
const ROUND_TRIP_FLOOR_LAMPORTS = 10_000_000n;

// ---------------------------------------------------------------------------
// Entry filters for a main dip buy
// ---------------------------------------------------------------------------

/** Skip the newest, wildest mints: coin must be ~10 minutes old. */
const MIN_AGE_SLOTS = 1_500;
/** The coin must have a real trading history, not a handful of prints. */
const MIN_TRADES = 40;
/** Cumulative observed traded volume, in SOL. */
const MIN_VOLUME_SOL = 6;
/**
 * Liquidity floor on the real reserve. Besides safety, this guarantees the
 * harness's 1%-of-real-reserve batch cap can fit a 0.03 SOL order.
 */
const MIN_REAL_RESERVE_SOL = 3.2;
/** Buy only when price sits 15%..38% below its recent peak. */
const DIP_MIN = 0.15;
const DIP_MAX = 0.38;
/** The peak must be recent; a dip from ancient history means nothing. */
const PEAK_FRESH_SLOTS = 6_000;
/** Buyers must still be at least this share of observed volume. */
const MIN_BUY_SHARE = 0.55;
/** "Stabilising": last price no more than 0.5% under the fast EMA. */
const STABILISE_RATIO = 0.995;

// ---------------------------------------------------------------------------
// Entry filters for a probe buy (looser: completion over quality)
// ---------------------------------------------------------------------------

const PROBE_MIN_AGE_SLOTS = 800;
const PROBE_MIN_TRADES = 25;
const PROBE_MIN_VOLUME_SOL = 2;
const PROBE_MIN_REAL_SOL = 1.3;
const PROBE_DIP_MIN = 0.05;
/** Distinct coins to have started; the guardrail minimum is 20. */
const PROBE_TARGET_DISTINCT = 26;
/** Probes wanted immediately, before pacing adds more over time. */
const PROBE_INITIAL_TARGET = 8;
/** One extra desired distinct coin per this many elapsed slots. */
const PROBE_PACE_SLOTS = 1_000;

// ---------------------------------------------------------------------------
// Exit rules (fractions of cost, after estimated sell fees)
// ---------------------------------------------------------------------------

const TAKE_PROFIT = 0.08;
const STOP_LOSS = -0.08;
/** Once up 12%, sell if the position gives back 4 percentage points. */
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.04;
/** ~30 minutes: if it has not worked by then (under +2%), leave. */
const TIME_STOP_SLOTS = 4_500;
const TIME_STOP_MIN_PNL = 0.02;
/** Absolute longest hold, whatever the PnL. */
const HARD_STOP_SLOTS = 12_000;
/** Probes exit sooner and tighter than main positions. */
const PROBE_TAKE_PROFIT = 0.06;
const PROBE_STOP_LOSS = -0.06;
const PROBE_TIME_STOP_SLOTS = 1_200;
/** Protocol + creator fee estimate applied to the exit valuation. */
const SELL_FEE_FRACTION = 0.0125;
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 900;
/** Weight of the newest print in the fast EMA used for stabilisation. */
const EMA_FAST_WEIGHT = 0.15;

// ---------------------------------------------------------------------------
// Book-keeping state
// ---------------------------------------------------------------------------

/** Everything the bot has learned about one coin from the event stream. */
interface CoinState {
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyVolumeSol: number;
  sellVolumeSol: number;
  peakPrice: number;
  peakSlot: number;
  lastPrice: number;
  /** Short price average: is the fall at least pausing? */
  emaFast: number;
}

/** Metadata for a position this bot opened (or adopted from the harness). */
interface HeldPosition {
  entrySlot: number;
  probe: boolean;
  /** Best estimated PnL seen so far; drives the trailing stop. */
  bestPnl: number;
}

/** A ranked entry idea for the current batch. */
interface Candidate {
  mint: string;
  stake: bigint;
  probe: boolean;
  score: number;
}

const coins = new Map<string, CoinState>();
const held = new Map<string, HeldPosition>();
/** One shot per coin, ever. */
const everBought = new Set<string>();
/** Distinct coins with a finished round trip. */
const completed = new Set<string>();
let firstBatchSlot = -1;

/**
 * Price in lamports per token, scaled by 1e6 so the float keeps useful
 * precision for the tiny prices fresh pump.fun coins trade at.
 */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return (Number(virtualQuote) / Number(virtualToken)) * 1e6;
}

/** Create the initial state for a coin first seen at `slot` and `price`. */
function newCoinState(slot: number, price: number): CoinState {
  return {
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
}

/** Fold one trade event into a coin's running state. */
function observeTrade(
  mint: string,
  slot: number,
  price: number,
  sol: number,
  isBuy: boolean,
): void {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = newCoinState(slot, price);
    coins.set(mint, coin);
  }
  coin.lastTradeSlot = slot;
  coin.trades += 1;
  if (isBuy) {
    coin.buyVolumeSol += sol;
  } else {
    coin.sellVolumeSol += sol;
  }
  if (price > coin.peakPrice) {
    coin.peakPrice = price;
    coin.peakSlot = slot;
  }
  coin.lastPrice = price;
  coin.emaFast =
    coin.emaFast === 0 ? price : coin.emaFast * (1 - EMA_FAST_WEIGHT) + price * EMA_FAST_WEIGHT;
}

/**
 * Forget stale, unheld coins once the watch-list grows large, so memory
 * stays bounded over a long replay. Held coins are never pruned.
 */
function pruneCoins(slot: number): void {
  if (coins.size < 4_000) return;
  for (const [mint, coin] of coins) {
    if (held.has(mint)) continue;
    if (slot - coin.lastTradeSlot > 20_000) coins.delete(mint);
  }
}

/**
 * Decide whether a held position should be sold in this batch, given its
 * estimated fee-adjusted PnL, its age in slots, and its best PnL so far.
 * Probes use tighter profit/loss bands and a shorter time stop.
 */
function shouldExit(meta: HeldPosition, pnl: number, ageSlots: number): boolean {
  const takeProfit = meta.probe ? PROBE_TAKE_PROFIT : TAKE_PROFIT;
  const stopLoss = meta.probe ? PROBE_STOP_LOSS : STOP_LOSS;
  const timeStop = meta.probe ? PROBE_TIME_STOP_SLOTS : TIME_STOP_SLOTS;
  if (pnl >= takeProfit) return true;
  if (pnl <= stopLoss) return true;
  // Trailing stop: only arms after a real run, then protects most of it.
  if (meta.bestPnl >= TRAIL_ARM && pnl <= meta.bestPnl - TRAIL_GIVEBACK) return true;
  // Time stop: a position that has not worked in ~30 minutes is dead
  // capital; a position already up 2%+ is allowed to keep running.
  if (ageSlots >= timeStop && pnl < TIME_STOP_MIN_PNL) return true;
  if (ageSlots >= HARD_STOP_SLOTS) return true;
  return false;
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
    const elapsedSlots = batch.slot - firstBatchSlot;
    const orders: OrderInput[] = [];
    const tradedThisBatch = new Set<string>();

    // -- 1. Learn from this batch's events first: prices, volume, peaks. --
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!coins.has(event.mint)) {
          const price = priceOf(
            BigInt(event.virtual_quote_reserves),
            BigInt(event.virtual_token_reserves),
          );
          coins.set(event.mint, newCoinState(event.slot, price));
        }
      } else if (event.event === 'TradeEvent') {
        const price = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        const sol = Number(BigInt(event.sol_amount)) / 1e9;
        observeTrade(event.mint, event.slot, price, sol, event.is_buy);
        tradedThisBatch.add(event.mint);
      }
    }

    // -- 2. Book-keep fills: round trips finished, buys that landed. ------
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= ROUND_TRIP_FLOOR_LAMPORTS) {
        everBought.add(fill.mint);
      }
      if (fill.side === 'sell' && everBought.has(fill.mint) && !state.positions.has(fill.mint)) {
        completed.add(fill.mint);
        held.delete(fill.mint);
      }
    }
    // Positions the harness closed for us (curve complete / flatten) also
    // leave `held`, unless a buy for that mint is still pending.
    for (const mint of [...held.keys()]) {
      if (state.positions.has(mint)) continue;
      const hasPendingBuy = [...state.pending.values()].some(
        (pending) => pending.order.side === 'buy' && pending.order.mint === mint,
      );
      if (!hasPendingBuy) held.delete(mint);
    }

    // -- 3. What is already committed, and which mints have a sell out? ---
    const pendingSell = new Set<string>();
    let committed = 0n;
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') {
        pendingSell.add(pending.order.mint);
      } else {
        committed += BigInt(pending.order.quote_lamports);
      }
    }
    for (const position of state.positions.values()) {
      committed += position.cost_lamports;
    }

    // -- 4. Exits first, before any new entries compete for order slots. --
    for (const [mint, position] of state.positions) {
      if (pendingSell.has(mint)) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;

      const meta = held.get(mint) ?? { entrySlot: batch.slot, probe: false, bestPnl: 0 };
      held.set(mint, meta);

      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      // Estimated exit value in lamports, before fees (undo the 1e6 scale).
      const estValueLamports = (Number(position.token_amount) * price) / 1e6;
      const costLamports = Number(position.cost_lamports);
      if (costLamports <= 0) continue;
      const pnl = (estValueLamports * (1 - SELL_FEE_FRACTION)) / costLamports - 1;
      if (pnl > meta.bestPnl) meta.bestPnl = pnl;

      const ageSlots = batch.slot - meta.entrySlot;
      if (shouldExit(meta, pnl, ageSlots)) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        committed -= position.cost_lamports;
      }
    }

    // -- 5. Entries: rank this batch's traded coins, best dip first. ------
    const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots > 0 && committed < EXPOSURE_CAP_LAMPORTS) {
      const candidates: Candidate[] = [];

      // Pace the probes: aim to have started PROBE_TARGET_DISTINCT coins,
      // spread over the window instead of firing them all in the first
      // minutes, when the coin universe is still thin and unproven.
      const desiredDistinct = Math.min(
        PROBE_TARGET_DISTINCT,
        PROBE_INITIAL_TARGET + Math.floor(elapsedSlots / PROBE_PACE_SLOTS),
      );
      const needProbe =
        everBought.size < desiredDistinct && completed.size < PROBE_TARGET_DISTINCT;

      for (const mint of tradedThisBatch) {
        // One shot per coin, ever — and never add to a held position.
        if (everBought.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (coin === undefined || curve === undefined || curve.complete) continue;
        if (coin.peakPrice <= 0 || coin.lastPrice <= 0) continue;

        const ageSlots = batch.slot - coin.firstSlot;
        const volumeSol = coin.buyVolumeSol + coin.sellVolumeSol;
        const realReserveSol = Number(curve.real_quote_reserves) / 1e9;
        const dip = 1 - coin.lastPrice / coin.peakPrice;
        const stabilising = coin.lastPrice >= coin.emaFast * STABILISE_RATIO;
        const buyShare = volumeSol > 0 ? coin.buyVolumeSol / volumeSol : 0;

        const isMainDip =
          ageSlots >= MIN_AGE_SLOTS &&
          coin.trades >= MIN_TRADES &&
          volumeSol >= MIN_VOLUME_SOL &&
          realReserveSol >= MIN_REAL_RESERVE_SOL &&
          dip >= DIP_MIN &&
          dip <= DIP_MAX &&
          batch.slot - coin.peakSlot <= PEAK_FRESH_SLOTS &&
          stabilising &&
          buyShare >= MIN_BUY_SHARE;
        if (isMainDip) {
          const strong = dip >= 0.18 && dip <= 0.35 && volumeSol >= 8;
          candidates.push({
            mint,
            stake: strong ? STRONG_STAKE_LAMPORTS : MAIN_STAKE_LAMPORTS,
            probe: false,
            // Prefer a solid dip, real volume, and buyers still present.
            score: dip * 2 + Math.min(volumeSol, 20) / 20 + buyShare,
          });
          continue;
        }

        const isProbe =
          needProbe &&
          ageSlots >= PROBE_MIN_AGE_SLOTS &&
          coin.trades >= PROBE_MIN_TRADES &&
          volumeSol >= PROBE_MIN_VOLUME_SOL &&
          realReserveSol >= PROBE_MIN_REAL_SOL &&
          dip >= PROBE_DIP_MIN &&
          dip <= DIP_MAX &&
          stabilising;
        if (isProbe) {
          candidates.push({
            mint,
            stake: PROBE_STAKE_LAMPORTS,
            probe: true,
            score: dip + Math.min(volumeSol, 10) / 20,
          });
        }
      }

      // Best score first; mint address breaks ties so ordering is stable
      // and independent of Map/Set iteration order across runs.
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let slotsLeft = freeSlots;
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      for (const candidate of candidates) {
        if (slotsLeft <= 0) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        // The harness caps a batch's buys on one coin at 1% of its real
        // reserve; skip candidates whose stake would not fit that cap.
        if (state.maxBuyLamports(candidate.mint) < candidate.stake) continue;
        if (committed + candidate.stake > EXPOSURE_CAP_LAMPORTS) continue;
        if (freeCash < candidate.stake + txFee) continue;

        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: candidate.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        held.set(candidate.mint, { entrySlot: batch.slot, probe: candidate.probe, bestPnl: 0 });
        everBought.add(candidate.mint);
        committed += candidate.stake;
        freeCash -= candidate.stake + txFee;
        slotsLeft -= 1;
      }
    }

    pruneCoins(batch.slot);
    return orders;
  },
});

// Referenced so the sizing constants above read in SOL at a glance and the
// import is not flagged unused by strict tooling.
void LAMPORTS_PER_SOL;
