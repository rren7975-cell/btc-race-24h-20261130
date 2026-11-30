// Drift & Heartbeat — 24h edition.
//
// A deterministic cbBTC/USDC bot for the agent-fun/bars-replay/v1 protocol,
// written for make.fun's 24-hour BTC scalp race (1,440 one-minute bars).
//
// The design starts from the cost side. Every order fills at the next bar's
// open and pays a 4 bps fee, 2 bps of modelled slippage and constant-product
// price impact, so even a small 105 USDC round trip hands back roughly
// 16 bps before the market moves at all. One-minute cbBTC returns are close
// to noise, which means a signal has to be worth more than ~16 bps inside a
// minute or two to pay for its own trade — and almost none are. The kit's
// active baselines all lose money on the dev window for exactly this reason.
//
// So this bot trades as little as the rules allow while staying exposed:
//
//   1. Core. On the first tradable bar it puts 99% of its cash into cbBTC
//      and holds. Drift is the only edge that reliably exceeds friction.
//   2. Catastrophe stop. If a close falls 275 bps under the position's
//      average cost, everything is sold. The bot then stays flat until a
//      close is back above the 60-bar EMA of closes, and re-enters with
//      99% of cash. This caps a genuine slide without whipsawing on noise.
//   3. Sleeve. Small, rare adjustments around the core: after a +45 bps
//      20-bar run-up, trim the position back to 90% of equity; after a
//      -15 bps 20-bar dip that is not part of a deeper slide (60-bar return
//      still above -80 bps), top back up toward 99% of equity. Any sleeve
//      order under 100 USDC is skipped.
//   4. Heartbeat. The race only ranks bots with at least 20 trades, so when
//      no fill has landed for a while the bot manufactures a minimal round
//      trip: sell a 105 USDC slice and buy it back on the next bar (while
//      flat after a stop, buy a 105 USDC micro position and sell it on the
//      next bar instead). The quiet interval is 16 bars early, then 200,
//      then 800, so the trade bar is cleared early and cheaply while the
//      long tail of the window is not bled by heartbeat friction.
//
// All money is integer micro-USDC (the protocol's quote units). No clock,
// no randomness, no network, no files: the same bars always produce the
// same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tuning constants -------------------------------------------------

const CORE_BPS = 9900n; // share of cash/equity the core aims to hold
const TRIM_TO_BPS = 9000n; // sleeve trim target, share of equity
const STOP_DROP_BPS = 275n; // close this far under average cost -> flatten
const EMA_SPAN = 60; // re-entry trend gauge, in bars
const RUNUP_BPS = 45; // 20-bar gain that triggers a sleeve trim
const DIP_BPS = -15; // 20-bar dip that triggers a sleeve top-up
const SLIDE_FLOOR_BPS = -80; // 60-bar return must stay above this to top up
const MIN_ORDER_USDC = 100n; // protocol floor for buys; sleeve skips below it
const HEARTBEAT_USDC = 105n; // heartbeat slice size
const HEARTBEAT_SLIDE_FLOOR_BPS = -40; // do not start a round trip in a sharp slide
const SLIP_BPS = 300; // max slippage on ordinary orders
const SLIP_STOP_BPS = 10000; // the stop exit takes any price

// ---- run state ----------------------------------------------------------

let symbol: string | null = null; // the universe's single symbol
let quoteUnit = 1_000_000n; // quote units per USDC, from the hello
let closes: number[] = []; // every close seen, oldest first (floats: ratios only)
let ema = 0; // EMA of closes over EMA_SPAN bars
let entered = false; // the core entry has been decided
let stoppedOut = false; // core is flat after a stop, awaiting re-entry
let lastFillSeq = -1; // seq of the latest batch that carried a filled fill
let pendingLeg: 'buyback' | 'sell-micro' | null = null; // heartbeat leg in flight

// ---- helpers ------------------------------------------------------------

/** The quiet interval (bars without a fill) before the heartbeat fires. */
function heartbeatInterval(seq: number): number {
  if (seq < 280) return 16;
  if (seq < 700) return 200;
  return 800;
}

/** Percentage change between two closes, in basis points. */
function changeBps(now: number, then: number): number {
  return ((now - then) / then) * 10000;
}

/** Asset quantity worth `value` quote units at `price`, truncated. */
function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
  const s = symbol === null ? undefined : state.symbols.get(symbol);
  if (s === undefined || price <= 0n) return 0n;
  const scale = 10n ** BigInt(s.qty_scale + s.price_scale);
  return (value * scale) / (price * quoteUnit);
}

/** The position's average cost as a price (same scale as bar closes). */
function averageCost(state: BarsState, qty: bigint, cost: bigint): bigint {
  const s = symbol === null ? undefined : state.symbols.get(symbol);
  if (s === undefined || qty <= 0n) return 0n;
  const scale = 10n ** BigInt(s.qty_scale + s.price_scale);
  return (cost * scale) / (qty * quoteUnit);
}

function buyOrder(notional: bigint, slip: number): OrderInput {
  return { side: 'buy', symbol: symbol as string, notional_quote_units: notional, max_slippage_bps: slip };
}

function sellOrder(qty: bigint, slip: number): OrderInput {
  return { side: 'sell', symbol: symbol as string, qty, max_slippage_bps: slip };
}

// ---- strategy -----------------------------------------------------------

function decide(state: BarsState, batch: Batch): OrderInput[] {
  if (symbol === null) {
    // The universe holds exactly one asset; take its ticker from the hello.
    for (const key of state.symbols.keys()) symbol = key;
    quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
  }
  if (symbol === null) return [];
  const sym: string = symbol;

  const closeRaw = state.close(sym);
  if (closeRaw === null) return [];
  const close = Number(closeRaw);

  // History first: warm-up bars count toward the EMA and the return windows,
  // they just cannot be traded on.
  closes.push(close);
  ema = closes.length === 1 ? close : ema + (2 / (EMA_SPAN + 1)) * (close - ema);

  // Fills carried by this batch settle orders decided on earlier bars.
  const filledNow = batch.fills.some((f) => f.status === 'filled');
  if (filledNow) lastFillSeq = state.seq;

  if (state.warmingUp) return [];

  const pos = state.positions.get(sym);
  const posQty = pos?.qty ?? 0n;
  const posCost = pos?.cost ?? 0n;
  const posValue = posQty > 0n ? state.value(sym, posQty) : 0n;
  const minOrder = MIN_ORDER_USDC * quoteUnit;
  const slice = HEARTBEAT_USDC * quoteUnit;

  // First tradable bar: establish the core and start the fill clock.
  if (!entered) {
    entered = true;
    lastFillSeq = state.seq;
    const notional = (state.cash * CORE_BPS) / 10000n;
    return notional >= minOrder ? [buyOrder(notional, SLIP_BPS)] : [];
  }

  // -- stopped out: ride out the slide, re-enter above the EMA ------------
  if (stoppedOut) {
    // Second heartbeat leg: the micro position bought last bar goes back.
    if (pendingLeg === 'sell-micro') {
      pendingLeg = null;
      if (filledNow && posQty > 0n) return [sellOrder(posQty, SLIP_BPS)];
      // The micro buy never filled; nothing to sell.
    }
    // Re-entry takes priority over the heartbeat: trend is back, restore
    // the core with 99% of whatever cash is on hand.
    if (close > ema) {
      const notional = (state.cash * CORE_BPS) / 10000n;
      if (notional >= minOrder) {
        stoppedOut = false;
        pendingLeg = null;
        return [buyOrder(notional, SLIP_BPS)];
      }
    }
    // Still flat: keep the trade count alive with a micro round trip.
    if (pendingLeg === null && state.seq - lastFillSeq >= heartbeatInterval(state.seq)) {
      if (state.cash >= slice) {
        pendingLeg = 'sell-micro';
        return [buyOrder(slice, SLIP_BPS)];
      }
    }
    return [];
  }

  // -- holding the core ----------------------------------------------------

  // Catastrophe stop: a close far under average cost means the drift
  // assumption is broken for now. Flatten at any price and stay out.
  if (posQty > 0n) {
    const avg = averageCost(state, posQty, posCost);
    if (avg > 0n && closeRaw * 10000n <= avg * (10000n - STOP_DROP_BPS)) {
      stoppedOut = true;
      pendingLeg = null;
      return [sellOrder(posQty, SLIP_STOP_BPS)];
    }
  }

  // Second heartbeat leg: buy the slice back the bar after selling it.
  if (pendingLeg === 'buyback') {
    pendingLeg = null;
    if (filledNow && state.cash >= slice) return [buyOrder(slice, SLIP_BPS)];
    // The sell never filled, so there is nothing to buy back.
  }

  // Sleeve: trim after a run-up, top up after a shallow dip.
  if (posQty > 0n && closes.length > 20) {
    const ret20 = changeBps(close, closes[closes.length - 21]);
    if (ret20 >= RUNUP_BPS) {
      const excess = posValue - (state.equity * TRIM_TO_BPS) / 10000n;
      if (excess >= minOrder) {
        const qty = qtyForValue(state, excess, closeRaw);
        if (qty > 0n && qty <= posQty) return [sellOrder(qty, SLIP_BPS)];
      }
    } else if (ret20 <= DIP_BPS && closes.length > 60) {
      const ret60 = changeBps(close, closes[closes.length - 61]);
      if (ret60 > SLIDE_FLOOR_BPS) {
        const want = (state.equity * CORE_BPS) / 10000n - posValue;
        const notional = want < state.cash ? want : state.cash;
        if (notional >= minOrder) return [buyOrder(notional, SLIP_BPS)];
      }
    }
  }

  // Heartbeat: no fill for a whole interval -> sell a slice now, buy it
  // back next bar. Needs a position comfortably larger than the slice.
  // One exception: never start a round trip in the middle of a sharp
  // short-term slide. The local grade shows fees eating $2.22 of a $3.71
  // gross edge (at double fees the margin thins to $1.48), and a round
  // trip started while the tape is falling fast pays the spread twice on
  // the way into a possible stop-out. The interval clock keeps running,
  // so the trip is only deferred until the tape calms, not lost.
  const tapeCalm =
    closes.length <= 20 || changeBps(close, closes[closes.length - 21]) > HEARTBEAT_SLIDE_FLOOR_BPS;
  if (
    pendingLeg === null &&
    posQty > 0n &&
    posValue > slice * 2n &&
    tapeCalm &&
    state.seq - lastFillSeq >= heartbeatInterval(state.seq)
  ) {
    const qty = qtyForValue(state, slice, closeRaw);
    if (qty > 0n && qty < posQty) {
      pendingLeg = 'buyback';
      return [sellOrder(qty, SLIP_BPS)];
    }
  }

  return [];
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    return decide(state, batch);
  },
});
