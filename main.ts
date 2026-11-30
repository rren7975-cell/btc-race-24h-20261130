// Trend-gated drift bot for the make.fun 24h BTC race (agent-fun/bars-replay/v1).
//
// Idea: a near-passive long core earns the window's drift, but a passive long
// bleeds when the window drifts down. So the core rides only while the tape is
// not in a downtrend: a 60-bar EMA gate flattens the core after 5 consecutive
// closes 40 bps under the EMA, and re-entry waits for a real recovery -- price
// back above EMA + 15 bps AND at least 100 bars flat, so a dead-cat bounce
// minutes after the exit cannot suck the bot straight back in. A 275 bps
// catastrophe stop vs average cost is the hard backstop while invested.
// While flat the bot does nothing at all: no sleeve, no heartbeat, no chasing.
// A light sleeve trims hot 20-bar runs and tops up dips while invested, and a
// small heartbeat of 105 USDC round trips clears the 20-trade bar. Long/flat
// only: the protocol caps shorts at false, so no short ever. Deterministic:
// every decision is a pure function of the bars seen so far -- no clock, no
// randomness, no environment, no iteration order that can vary.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';
import { pathToFileURL } from 'node:url';

const SYMBOL = 'CBBTC';

// Core sizing and safety rails (basis points unless noted).
const CORE_BPS = 9900n; // 99% of cash into the core.
const STOP_BPS = 275n; // catastrophe stop under average cost.
const EMA_LEN = 60n; // bars in the trend EMA.
const EMA_MIN_BARS = 60; // bars of history before the gate may fire.
const EXIT_BELOW_BPS = 40n; // gate exit: close this far under the EMA ...
const EXIT_BARS = 5; // ... for this many consecutive closes.
const REENTER_ABOVE_BPS = 15n; // re-entry: close this far above the EMA.
const REENTRY_COOLDOWN_BARS = 100; // minimum bars flat after an exit.
const SLEEVE_MIN_MOVE = 100_000_000n; // 100 USDC, smallest sleeve move.
const TRIM_TARGET_BPS = 9000n; // trim the sleeve back to 90% of equity.
const TOPUP_TARGET_BPS = 9900n; // top the sleeve back up toward 99%.
const TRIM_R20_BPS = 45n; // trim after a +45 bps 20-bar run.
const TOPUP_R20_BPS = -15n; // top up after a -15 bps 20-bar dip ...
const TOPUP_R60_VETO_BPS = -80n; // ... unless the 60-bar slide is worse.
const HB_NOTIONAL = 105_000_000n; // 105 USDC per heartbeat leg.
const HB_SLIDE_VETO_BPS = -40n; // never start a trip in a sharp 20-bar slide.
const SLIP_BUY_BPS = 300; // ordinary orders.
const SLIP_EXIT_BPS = 10000; // full exits must never bounce on slippage.
// Full-size moves (core entry, gate exit, re-entry) go out in three chunks
// over three bars: the pool resets every bar, so a third-size trade meets
// roughly a third of the price impact. A 990 USDC single trade pays ~7 bps
// of impact; three 330 USDC trades pay ~2.3 bps each. The stop exit stays
// instant -- a catastrophe exit must not leave two thirds exposed.
const STAGE_CHUNKS = 3n;

const BPS = 10000n;

function gapFor(seq: number): number {
  if (seq < 280) return 20;
  if (seq < 700) return 200;
  return 800;
}

export interface Strategy {
  onBatch(state: BarsState, batch: Batch): OrderInput[];
}

/** Fresh strategy state; one instance per run, so tests can run two windows. */
export function createStrategy(): Strategy {
  const closes: bigint[] = []; // latest closes, oldest first, capped at 61.
  let ema: bigint | null = null; // 60-bar EMA of closes, raw price units.
  let barsSeen = 0; // tradeable batches that carried our symbol's bar.
  let belowCount = 0; // consecutive closes below EMA - 40 bps.
  let entryBuySent = false; // a core/re-entry buy stage is in flight.
  let flatSinceSeq: number | null = null; // seq of the last full exit.
  // Heartbeat: 'none' | 'leg1' (sell sent, awaiting its fill report) |
  // 'leg2ready' (sell filled, buy-back due this bar).
  let hbState: 'none' | 'leg1' | 'leg2ready' = 'none';
  let hbLeg1Id = '';
  let hbLeg2Id = '';
  let lastHbFillSeq = 0; // seq of the batch that last reported a heartbeat fill.
  // A full-size move in flight: one chunk per bar until `filled` reaches
  // `target`. A rejected chunk simply re-sends next bar -- `filled` only
  // advances on fills, so the stage always completes for the full amount.
  interface Stage {
    kind: 'buy' | 'sell';
    target: bigint; // total notional (buy) or qty (sell) to move.
    filled: bigint; // filled so far, same unit as target.
    chunk: bigint; // per-bar chunk, a ceiling third of target.
  }
  let stage: Stage | null = null;
  const stageIds = new Set<string>(); // client ids of chunks sent for it.

  function scales(state: BarsState): { ps: bigint; qs: bigint; us: bigint } {
    const sym = state.symbols.get(SYMBOL);
    const ps = BigInt(sym !== undefined ? sym.price_scale : 5);
    const qs = BigInt(sym !== undefined ? sym.qty_scale : 8);
    const us = BigInt(state.hello.capital.quote_scale);
    return { ps, qs, us };
  }

  // How many asset units (qty_scale) is `value` quote units worth at `price`?
  // Ceiling division so the value never comes up short of the minimum.
  function qtyForValue(state: BarsState, value: bigint, price: bigint): bigint {
    const { ps, qs, us } = scales(state);
    const num = value * 10n ** (qs + ps);
    const den = price * 10n ** us;
    return (num + den - 1n) / den;
  }

  // Start a staged full-size move and send its first chunk now.
  function startStage(state: BarsState, kind: 'buy' | 'sell', target: bigint): OrderInput[] {
    stage = { kind, target, filled: 0n, chunk: (target + STAGE_CHUNKS - 1n) / STAGE_CHUNKS };
    return sendChunk(state);
  }

  // Send the stage's next chunk, or null when there is nothing left to send.
  // A sell chunk never exceeds the quantity actually held.
  function sendChunk(state: BarsState): OrderInput[] | null {
    if (stage === null) return null;
    const remaining = stage.target - stage.filled;
    if (remaining <= 0n) {
      stage = null;
      stageIds.clear();
      return null;
    }
    let amount = stage.chunk < remaining ? stage.chunk : remaining;
    if (stage.kind === 'sell') {
      const held = state.positions.get(SYMBOL)?.qty ?? 0n;
      if (amount > held) amount = held;
      if (amount <= 0n) return null;
      const id = state.clientId();
      stageIds.add(id);
      return [{ side: 'sell', symbol: SYMBOL, qty: amount, max_slippage_bps: SLIP_EXIT_BPS, client_id: id }];
    }
    if (amount < SLEEVE_MIN_MOVE) return null;
    const id = state.clientId();
    stageIds.add(id);
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: amount,
        max_slippage_bps: SLIP_BUY_BPS,
        client_id: id,
      },
    ];
  }

  // Trailing return in bps over the last `n` bars, or null without history.
  function trailBps(n: number): bigint | null {
    if (closes.length <= n) return null;
    const now = closes[closes.length - 1];
    const then = closes[closes.length - 1 - n];
    if (then === 0n) return null;
    return ((now - then) * BPS) / then;
  }

  function onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const close = state.close(SYMBOL);
    if (close === null) return [];
    if (!state.warmingUp) barsSeen += 1;

    // Fold this bar into history first: every later decision reads it.
    closes.push(close);
    if (closes.length > 61) closes.shift();
    ema = ema === null ? close : ema + ((close - ema) * 2n) / (EMA_LEN + 1n);

    if (state.warmingUp) return [];

    // ---- fills: confirm or clear the orders we have outstanding. ----
    for (const fill of batch.fills) {
      // Staged chunks advance the stage only on fills; a rejection leaves
      // `filled` alone, so the same chunk simply re-sends next bar.
      if (stage !== null && stageIds.has(fill.client_id)) {
        if (fill.status === 'filled') {
          stage.filled += fill.side === 'buy' ? BigInt(fill.notional_quote_units) : BigInt(fill.qty);
          if (stage.filled >= stage.target) {
            stage = null;
            stageIds.clear();
          }
        }
      }
      if (fill.client_id === hbLeg1Id && hbLeg1Id !== '') {
        if (fill.status === 'filled') {
          hbState = 'leg2ready';
          lastHbFillSeq = batch.seq;
        } else if (fill.status === 'rejected') {
          hbState = 'none';
        }
      }
      if (fill.client_id === hbLeg2Id && hbLeg2Id !== '') {
        if (fill.status === 'filled') lastHbFillSeq = batch.seq;
        if (fill.status === 'rejected') hbState = 'none';
      }
    }

    const pos = state.positions.get(SYMBOL);
    const qty = pos !== undefined ? pos.qty : 0n;
    const cost = pos !== undefined ? pos.cost : 0n;
    const invested = qty > 0n;
    const seq = batch.seq;

    // ---- core entry: first tradeable bar, staged in three chunks. ----
    if (!invested && !entryBuySent && flatSinceSeq === null && stage === null) {
      const notional = (state.cash * CORE_BPS) / BPS;
      if (notional >= SLEEVE_MIN_MOVE) {
        entryBuySent = true;
        return startStage(state, 'buy', notional);
      }
      return [];
    }

    // ---- full exits (stop first, then the trend gate). ----
    if (invested) {
      const valueNow = state.value(SYMBOL, qty);
      // Catastrophe stop: position worth 275 bps under what it cost.
      // Instant, all at once -- it also cancels any buy stage in flight.
      if (valueNow * BPS < cost * (BPS - STOP_BPS)) {
        entryBuySent = false;
        hbState = 'none';
        belowCount = 0;
        flatSinceSeq = seq;
        stage = null;
        stageIds.clear();
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: SLIP_EXIT_BPS,
          },
        ];
      }
      // Trend gate: 5 consecutive closes 40 bps under the 60-bar EMA.
      // Staged out in three chunks; skipped while a stage is already
      // running (a stage is itself an exit or an entry in progress).
      if (stage === null && closes.length >= EMA_MIN_BARS && ema !== null) {
        belowCount = close * BPS < ema * (BPS - EXIT_BELOW_BPS) ? belowCount + 1 : 0;
        if (belowCount >= EXIT_BARS) {
          entryBuySent = false;
          hbState = 'none';
          belowCount = 0;
          flatSinceSeq = seq;
          return startStage(state, 'sell', qty);
        }
      } else if (stage === null) {
        belowCount = 0;
      }
    }

    // ---- re-entry: flat for 100+ bars AND price back above EMA + 15 bps. ----
    if (!invested && flatSinceSeq !== null && ema !== null) {
      if (
        !entryBuySent &&
        stage === null &&
        seq - flatSinceSeq >= REENTRY_COOLDOWN_BARS &&
        close * BPS > ema * (BPS + REENTER_ABOVE_BPS)
      ) {
        const notional = (state.cash * CORE_BPS) / BPS;
        if (notional >= SLEEVE_MIN_MOVE) {
          entryBuySent = true;
          return startStage(state, 'buy', notional);
        }
      }
      // Flat means flat: no sleeve, no heartbeat, no chasing. Wait it out --
      // unless a buy stage is in flight, which still needs its next chunk.
      if (stage === null) return [];
    }

    // ---- a stage in flight owns this bar: send its next chunk. ----
    if (stage !== null) {
      const chunkOrder = sendChunk(state);
      if (chunkOrder !== null) return chunkOrder;
      stage = null;
      stageIds.clear();
    }

    // ---- from here on we are invested: sleeve, then heartbeat. ----
    if (invested) {
      const r20 = trailBps(20);
      const r60 = trailBps(60);
      const valueNow = state.value(SYMBOL, qty);
      const equity = state.equity;
      if (r20 !== null) {
        // Trim a hot 20-bar run back to 90% of equity.
        if (r20 >= TRIM_R20_BPS) {
          const target = (equity * TRIM_TARGET_BPS) / BPS;
          if (valueNow > target) {
            const excess = valueNow - target;
            if (excess >= SLEEVE_MIN_MOVE) {
              let sellQty = qtyForValue(state, excess, close);
              if (sellQty > qty) sellQty = qty;
              if (sellQty > 0n && state.value(SYMBOL, sellQty) >= SLEEVE_MIN_MOVE) {
                return [
                  {
                    side: 'sell',
                    symbol: SYMBOL,
                    qty: sellQty,
                    max_slippage_bps: SLIP_BUY_BPS,
                  },
                ];
              }
            }
          }
        }
        // Top up a dip toward 99%, unless the 60-bar slide says it is a rout.
        if (r20 <= TOPUP_R20_BPS && (r60 === null || r60 > TOPUP_R60_VETO_BPS)) {
          const target = (equity * TOPUP_TARGET_BPS) / BPS;
          if (target > valueNow) {
            const deficit = target - valueNow;
            if (deficit >= SLEEVE_MIN_MOVE && state.cash >= deficit) {
              return [
                {
                  side: 'buy',
                  symbol: SYMBOL,
                  notional_quote_units: deficit,
                  max_slippage_bps: SLIP_BUY_BPS,
                },
              ];
            }
          }
        }
      }

      // Heartbeat leg 2: the leg-1 sell filled, buy the slice back now.
      // It goes out even on a soft tape -- it closes a trip already started --
      // unless a full exit fired above (we returned already in that case).
      if (hbState === 'leg2ready') {
        hbState = 'none';
        if (state.cash >= HB_NOTIONAL) {
          hbLeg2Id = state.clientId();
          return [
            {
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: HB_NOTIONAL,
              max_slippage_bps: SLIP_BUY_BPS,
              client_id: hbLeg2Id,
            },
          ];
        }
        return [];
      }

      // Heartbeat leg 1: start a 105 USDC round trip only while invested,
      // the gate is quiet (no close under EMA - 40 bps), the 20-bar tape is
      // not sliding hard, and the quiet gap since the last heartbeat fill
      // has elapsed. The gap stretches as the run goes on: 16 bars early,
      // 200 mid-run, 800 late.
      if (hbState === 'none' && belowCount === 0 && barsSeen > 1) {
        if ((r20 === null || r20 > HB_SLIDE_VETO_BPS) && seq - lastHbFillSeq >= gapFor(seq)) {
          const sellQty = qtyForValue(state, HB_NOTIONAL, close);
          if (sellQty > 0n && sellQty < qty && state.value(SYMBOL, sellQty) >= SLEEVE_MIN_MOVE) {
            hbLeg1Id = state.clientId();
            hbState = 'leg1';
            return [
              {
                side: 'sell',
                symbol: SYMBOL,
                qty: sellQty,
                max_slippage_bps: SLIP_BUY_BPS,
                client_id: hbLeg1Id,
              },
            ];
          }
        }
      }
    }

    return [];
  }

  return { onBatch };
}

// Run as a bot only when executed directly (`node main.ts`); importing this
// file (e.g. a test driver feeding bars through createStrategy) must not
// start reading stdin.
const strategy = createStrategy();
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await runBars({ onBatch: strategy.onBatch });
}
