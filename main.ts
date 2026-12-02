// Trend bot for the stocks-race-24h competition: strict EMA trend entries,
// an RSI dip entry, and pyramiding into winners.
//
// Strategy (original design, tuned on the kit's dev window with an offline
// lab, then verified with the kit's own grader):
//   - Two independent entry signals, one position per symbol, max 2 tranches:
//       1. EMA(8) crosses above EMA(21) with at least a 2 bps spread and a
//          positive trailing 15-bar return (momentum confirmation).
//       2. RSI(14) dips below 40 while the close sits above EMA(50) — a dip
//          buy inside the day trend.
//     Each entry buys 25% of equity.
//   - Pyramid: once the first tranche is +0.7% over its cost and the fast
//     EMA is still above the slow one, add a second 25% tranche (capped by
//     the 50% max-weight rule, so the second tranche is sized to the room).
//   - Exits, per tranche: EMA(8) crosses back below EMA(21), take-profit at
//     +4% over the tranche's cost, stop-loss at -2% under it, or a trailing
//     stop 1.0% below the tranche's peak value (armed once the peak is
//     +0.8% over cost).
//   - 10-bar re-entry cooldown per symbol after an exit, to avoid churn.
//   - Equity drawdown guard: if equity falls 4% below its peak, flatten all
//     positions and pause new entries for 60 bars.
//   - A full round trip costs ~42 bps (10 bps fee + 5 bps slippage + price
//     impact), so every rule is sized to catch moves comfortably larger than
//     that. Earlier iterations on the dev window: loose/fast signals churned
//     100+ trades for about -$40; the strict filter alone made +$4.34 on 6
//     trades; adding the RSI entry and the pyramid reaches 20+ trades while
//     staying profitable.
//   - Deterministic: no clock, no network, no randomness; only bar closes,
//     fill reports, hello parameters and fixed constants drive decisions.
//     Tranches are tracked from the harness's own fill reports (each sell
//     carries a client id mapped to the tranche it closes), so the bot's
//     view of what it holds always matches the replay.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type Fill, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_LEN = 8;
const SLOW_LEN = 21;
const TREND_LEN = 50;
const RSI_LEN = 14;
const MOMENTUM_BARS = 15;
/** Minimum fast-slow spread to enter on the EMA cross, in bps of price. */
const MIN_SPREAD_BPS = 2;
/** RSI dip entry: RSI below this while the close is above EMA(50). */
const RSI_ENTRY_BELOW = 40;
/** Take profit: tranche value >= 104% of its cost. */
const TAKE_PROFIT_BPS = 400;
/** Stop loss: tranche value <= 98% of its cost. */
const STOP_LOSS_BPS = 200;
/** Trailing stop: exit when value falls this far below its peak, in bps. */
const TRAIL_BPS = 100;
/** Arm the trailing stop once peak value is this far above cost, in bps. */
const TRAIL_ARM_BPS = 80;
/** Pyramid: add a second tranche once the first is this far over cost, in bps. */
const PYRAMID_UP_BPS = 70;
/** Max tranches per symbol (2 x 25% = 50% = the max-weight cap). */
const MAX_TRANCHES = 2;
/** Bars to wait after an exit before re-entering the same symbol. */
const COOLDOWN_BARS = 10;
/** Equity drawdown guard: flatten + pause entries for this many bars. */
const GUARD_DD_BPS = 400;
const GUARD_PAUSE_BARS = 60;
/** Target weight per tranche, in bps of equity. */
const TARGET_WEIGHT_BPS = 2500;
const MAX_SLIPPAGE_BPS = 100;

interface Tranche {
  qty: bigint;
  cost: bigint;
  peakValue: bigint;
}

interface Series {
  fast: number | null;
  slow: number | null;
  trend: number | null;
  closes: number[];
  /** RSI state (Wilder's): first changes, then smoothed averages. */
  rsiFirst: number[];
  rsiGain: number | null;
  rsiLoss: number | null;
  lastClose: number | null;
  tranches: Tranche[];
  /** Last batch seq on which this symbol's position fully exited (cooldown). */
  lastExitSeq: number;
}

const series = new Map<string, Series>();

/** Sell orders in flight: client_id -> the tranche they close. */
const pendingSells = new Map<string, { symbol: string; qty: bigint; clearAll: boolean }>();
let sellCounter = 1;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = {
      fast: null, slow: null, trend: null, closes: [],
      rsiFirst: [], rsiGain: null, rsiLoss: null, lastClose: null,
      tranches: [], lastExitSeq: -1_000_000,
    };
    series.set(symbol, s);
  }
  return s;
}

function ema(prev: number | null, close: number, len: number): number {
  if (prev === null) return close;
  const a = 2 / (len + 1);
  return close * a + prev * (1 - a);
}

function pushClose(s: Series, close: number): { prevFast: number | null; prevSlow: number | null } {
  const prev = { prevFast: s.fast, prevSlow: s.slow };
  s.fast = ema(s.fast, close, FAST_LEN);
  s.slow = ema(s.slow, close, SLOW_LEN);
  s.trend = ema(s.trend, close, TREND_LEN);
  s.closes.push(close);
  if (s.closes.length > MOMENTUM_BARS + 1) s.closes.shift();
  if (s.lastClose !== null) {
    const change = close - s.lastClose;
    if (s.rsiGain === null || s.rsiLoss === null) {
      s.rsiFirst.push(change);
      if (s.rsiFirst.length === RSI_LEN) {
        s.rsiGain = s.rsiFirst.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_LEN;
        s.rsiLoss = s.rsiFirst.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_LEN;
      }
    } else {
      s.rsiGain = (s.rsiGain * (RSI_LEN - 1) + (change > 0 ? change : 0)) / RSI_LEN;
      s.rsiLoss = (s.rsiLoss * (RSI_LEN - 1) + (change < 0 ? -change : 0)) / RSI_LEN;
    }
  }
  s.lastClose = close;
  return prev;
}

function rsi(s: Series): number | null {
  if (s.rsiGain === null || s.rsiLoss === null) return null;
  const moved = s.rsiGain + s.rsiLoss;
  return moved === 0 ? 50 : (100 * s.rsiGain) / moved;
}

/** Fold the batch's fill reports into the tranche book. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills as Fill[]) {
    if (f.side === 'buy' && f.status === 'filled') {
      const s = getSeries(f.symbol);
      const cost = BigInt(f.notional_quote_units);
      s.tranches.push({ qty: BigInt(f.qty), cost, peakValue: cost });
      continue;
    }
    if (f.side !== 'sell') continue;
    const pending = pendingSells.get(f.client_id);
    pendingSells.delete(f.client_id);
    if (f.status !== 'filled' || pending === undefined) continue; // rejected: tranche stays
    const s = getSeries(f.symbol);
    if (pending.clearAll) {
      s.tranches = [];
    } else {
      const idx = s.tranches.findIndex((t) => t.qty === pending.qty);
      if (idx >= 0) s.tranches.splice(idx, 1);
    }
    if (s.tranches.length === 0) s.lastExitSeq = batch.seq;
  }
}

/** Quantities of this symbol's tranches with a sell already in flight. */
function exitingQtys(symbol: string): Set<bigint> {
  const out = new Set<bigint>();
  for (const p of pendingSells.values()) if (p.symbol === symbol && !p.clearAll) out.add(p.qty);
  return out;
}

let peakEquity = 0n;
let guardUntilSeq = -1;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const { caps, fees } = state.hello;
    const orders: OrderInput[] = [];
    if (batch.seq >= 1439) return orders; // last batch: orders are rejected anyway
    if (state.warmingUp) return orders;

    applyFills(batch);

    // Track peak equity for the drawdown guard.
    if (state.equity > peakEquity) peakEquity = state.equity;
    const guardActive = batch.seq < guardUntilSeq;
    const ddBps = peakEquity > 0n ? Number(((peakEquity - state.equity) * 10_000n) / peakEquity) : 0;
    if (!guardActive && ddBps >= GUARD_DD_BPS) {
      // Flatten everything and pause entries.
      guardUntilSeq = batch.seq + GUARD_PAUSE_BARS;
      for (const [symbol, p] of state.positions) {
        const id = `xs${sellCounter++}`;
        pendingSells.set(id, { symbol, qty: p.qty, clearAll: true });
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        getSeries(symbol).lastExitSeq = batch.seq;
      }
      return orders.slice(0, caps.max_orders_per_bar);
    }

    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];

    for (const { symbol } of state.hello.symbols) {
      const bar = state.latest.get(symbol);
      if (bar === undefined || !fresh.has(symbol)) continue;
      const s = getSeries(symbol);
      const close = Number(bar.c);
      const prev = pushClose(s, close);
      const r = rsi(s);
      const exiting = exitingQtys(symbol);
      const live = s.tranches.filter((t) => !exiting.has(t.qty));

      if (live.length > 0) {
        // Exits, per live tranche.
        let soldAny = false;
        for (const tr of live) {
          const value = state.value(symbol, tr.qty);
          if (value > tr.peakValue) tr.peakValue = value;
          const crossDown = prev.prevFast !== null && prev.prevSlow !== null && s.fast !== null && s.slow !== null
            && prev.prevFast >= prev.prevSlow && s.fast < s.slow;
          const takeProfit = (value * 10_000n) / tr.cost >= 10_000n + BigInt(TAKE_PROFIT_BPS);
          const stopLoss = (value * 10_000n) / tr.cost <= 10_000n - BigInt(STOP_LOSS_BPS);
          const peak = tr.peakValue;
          const trailing = peak > 0n && (peak * 10_000n) / tr.cost >= 10_000n + BigInt(TRAIL_ARM_BPS)
            && (value * 10_000n) / peak <= 10_000n - BigInt(TRAIL_BPS);
          if (crossDown || takeProfit || stopLoss || trailing) {
            const id = `xs${sellCounter++}`;
            pendingSells.set(id, { symbol, qty: tr.qty, clearAll: false });
            sells.push({ side: 'sell', symbol, qty: tr.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            soldAny = true;
          }
        }
        // Pyramid: first live tranche up enough, trend still up, room for another.
        if (!soldAny && s.tranches.length < MAX_TRANCHES && live.length > 0) {
          const first = live[0];
          const value0 = state.value(symbol, first.qty);
          if ((value0 * 10_000n) / first.cost >= 10_000n + BigInt(PYRAMID_UP_BPS)
            && s.fast !== null && s.slow !== null && s.fast > s.slow) {
            const room = state.weightRoom(symbol);
            let slice = (BigInt(TARGET_WEIGHT_BPS) * state.equity) / BPS;
            if (room < slice) slice = room;
            if (slice >= BigInt(fees.min_notional_quote_units)) {
              buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
            }
          }
        }
        continue;
      }

      // Not held (or everything is exiting): consider an entry.
      if (guardActive) continue;
      if (s.tranches.length > 0) continue; // sells in flight; wait for them to land
      if (batch.seq - s.lastExitSeq < COOLDOWN_BARS) continue;
      if (prev.prevFast === null || prev.prevSlow === null || s.fast === null || s.slow === null) continue;
      const crossedUp = prev.prevFast <= prev.prevSlow && s.fast > s.slow;
      const spreadBps = ((s.fast - s.slow) / close) * 10_000;
      const momentumOk = s.closes.length > MOMENTUM_BARS
        && close > s.closes[s.closes.length - 1 - MOMENTUM_BARS];
      const emaEntry = crossedUp && spreadBps >= MIN_SPREAD_BPS && momentumOk;
      const rsiEntry = r !== null && r < RSI_ENTRY_BELOW && s.trend !== null && close > s.trend;
      if (emaEntry || rsiEntry) {
        const room = state.weightRoom(symbol);
        let slice = (BigInt(TARGET_WEIGHT_BPS) * state.equity) / BPS;
        if (room < slice) slice = room;
        if (slice >= BigInt(fees.min_notional_quote_units)) {
          buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // Sells first, then buys; cap total orders and total buy spend by cash.
    orders.push(...sells.slice(0, caps.max_orders_per_bar));
    let cash = state.cash;
    for (const b of buys) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (state.positions.size + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
      let spend = BigInt(b.notional_quote_units);
      if (cash < spend) spend = cash;
      if (spend === 0n || spend < BigInt(fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= spend;
    }
    return orders;
  },
});
