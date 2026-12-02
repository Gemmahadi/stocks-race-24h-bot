// Stocks race bot for make.fun's bars-replay/v1 (NVDAX, QQQX, SPYX, TSLAX).
//
// Strategy (three sleeves + guardrail fallback), all long-only, all flat by
// 21:00 UTC so nothing is held through the thin overnight hours:
//
// 1. EW trend sleeve: when the equal-weight 120-bar return of the universe is
//    at least +18 bps with breadth (3+ assets above their EMA120, 240-bar EW
//    return not negative), buy all four assets (55% of equity in total).
//    Exit when the EW 120-bar return falls to -10 bps (after a 30-bar minimum
//    hold), when the basket is down 70 bps, or at 21:00 UTC. After a losing
//    basket exit, sit out 90 bars.
// 2. Rotation sleeve: every 15 bars, if the market (EW 120-bar) is not falling
//    and the best asset's 180-bar return is at least +32 bps, above its
//    EMA120 and not more than 250 bps stretched above its EMA60, hold that
//    one asset at 45% of equity. Exit on a 100 bps stop, a trailing stop
//    (armed at +80 bps, 130 bps from the peak close), a broken trend
//    (120-bar return at -25 bps after 45 bars), or 21:00 UTC.
// 3. Dip sleeve (TSLAX only): after a drop of 30+ bps in 15 bars that stops
//    making new lows, with price at least 25 bps under its EMA30 and the
//    market not falling, buy 12% of equity for a bounce: target +55 bps,
//    stop -45 bps, failed-bounce and 75-bar time exits.
// 4. Fallback: the race guardrails need at least 20 trades; from 16:00 UTC,
//    if filled trades are still under 24, small SPYX round trips top the
//    count up at minimal cost.
//
// Risk guards: no new entries once equity is 6% under its peak; at 10% the
// bot flattens everything and stops. Buys respect a 48% per-asset weight cap
// (under the harness's 50%) and the cash held at decision time. Sleeve
// quantities are tracked from fills (client ids carry the sleeve), so a
// rejected order never corrupts the bookkeeping. Indicators run in float64
// on + - * / alone, so two runs on the same bars give the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const USDC = 1_000_000n;

// ---- strategy parameters (bps unless noted) ----
const ENTRY_START_MIN = 9 * 60; // 09:00 UTC, US pre-market open
const ENTRY_END_MIN = 20 * 60 + 30;
const FLATTEN_MIN = 21 * 60;
const EW_LOOK = 120;
const EW_THRESH = 18;
const EW_EXIT = 10;
const EW_STOP = 70;
const EW_SIZE_BPS = 5500n; // 55% of equity over the four assets
const EW_CHECK_EVERY = 15;
const EW_MIN_HOLD = 30;
const EW_ENTRY_END_MIN = 19 * 60 + 30;
const EW_BREADTH = 3;
const EW_LOSS_COOLDOWN = 90;
const ROT_LOOK = 180;
const ROT_THRESH = 32;
const ROT_MAX_EXT = 250;
const ROT_SIZE_BPS = 4500n; // 45% of equity
const ROT_CHECK_EVERY = 15;
const ROT_STOP = 100;
const ROT_TRAIL_ARM = 80;
const ROT_TRAIL = 130;
const ROT_EXIT = 25;
const ROT_MIN_HOLD = 45;
const ROT_COOLDOWN = 45;
const ROT_STOP_COOLDOWN = 75;
const ROT_MKT_MIN = -10;
const DIP_SYMBOL = 'TSLAX';
const DIP_DROP = 30;
const DIP_MIN_DIST = 25;
const DIP_SIZE_BPS = 1200n; // 12% of equity
const DIP_TARGET = 55;
const DIP_STOP = 45;
const DIP_MAX_BARS = 75;
const DIP_COOLDOWN = 60;
const DD_NO_ENTRY = 0.06;
const DD_HALT = 0.10;
const FB_START_MIN = 16 * 60;
const FB_TARGET_TRADES = 24;
const FB_SIZE = 30n * USDC;
const MAX_WEIGHT_BPS = 4800n;
const MAX_SLIPPAGE_BPS = 10_000;
const MIN_BUY_EW = 20n * USDC;
const MIN_BUY = 30n * USDC;

// ---- per-symbol indicator state ----
interface Series {
  closes: number[]; // raw price units, this symbol's own bars, capped
  ema30: number | null;
  ema60: number | null;
  ema120: number | null;
}
const series = new Map<string, Series>();
const MAX_CLOSES = 400;

function emaStep(v: number | null, x: number, span: number): number {
  if (v === null) return x;
  return v + (2 / (span + 1)) * (x - v);
}

function pushBar(symbol: string, closeRaw: string): void {
  let s = series.get(symbol);
  if (s === undefined) series.set(symbol, (s = { closes: [], ema30: null, ema60: null, ema120: null }));
  const c = Number(closeRaw);
  s.closes.push(c);
  if (s.closes.length > MAX_CLOSES) s.closes.shift();
  s.ema30 = emaStep(s.ema30, c, 30);
  s.ema60 = emaStep(s.ema60, c, 60);
  s.ema120 = emaStep(s.ema120, c, 120);
}

function lastClose(s: Series): number | null {
  return s.closes.length ? s.closes[s.closes.length - 1]! : null;
}

/** Return in bps over the symbol's last k bars, or null without k+1 closes. */
function retBps(s: Series, k: number): number | null {
  const n = s.closes.length;
  if (n <= k) return null;
  return (s.closes[n - 1]! / s.closes[n - 1 - k]! - 1) * 10_000;
}

/** Equal-weight return in bps across symbols that have the lookback. */
function ewRetBps(symbols: readonly string[], k: number): number | null {
  let sum = 0;
  let count = 0;
  for (const sym of symbols) {
    const s = series.get(sym);
    if (s === undefined) continue;
    const r = retBps(s, k);
    if (r !== null) { sum += r; count++; }
  }
  return count >= 3 ? sum / count : null;
}

// ---- sleeve bookkeeping, driven by fills ----
type Sleeve = 'ew' | 'rot' | 'dip' | 'fb';
interface Pending { sleeve: Sleeve; symbol: string; side: 'buy' | 'sell'; decisionEquity: bigint }
const pending = new Map<string, Pending>();
let orderCounter = 0;
let filledTrades = 0;

const ewQty = new Map<string, bigint>();
let ewHolding = false;
let ewEntryEquity = 0n;
let ewEntrySeq = 0;
let ewLastCheck = -1_000_000;
let ewCooldownUntil = 0;

let rotSymbol: string | null = null;
let rotQty = 0n;
let rotEntryPrice = 0;
let rotPeak = 0;
let rotEntrySeq = 0;
let rotLastCheck = -1_000_000;
let rotCooldownUntil = 0;

interface DipPos { qty: bigint; entryPrice: number; entrySeq: number }
const dipPos = new Map<string, DipPos>();
const dipCooldownUntil = new Map<string, number>();

let fbSymbol: string | null = null;
let fbQty = 0n;

let peakEquity = 0n;
let halted = false;

function heldQty(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

/** Room under this bot's 48% weight cap for one more buy of the symbol. */
function weightRoom(state: BarsState, symbol: string): bigint {
  const cap = (MAX_WEIGHT_BPS * state.equity) / BPS;
  const room = cap - state.value(symbol, heldQty(state, symbol));
  return room > 0n ? room : 0n;
}

function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') { pending.delete(f.client_id); continue; }
    filledTrades++;
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (p === undefined) continue;
    const qty = BigInt(f.qty);
    const price = Number(f.price);
    if (p.sleeve === 'ew') {
      const cur = ewQty.get(p.symbol) ?? 0n;
      ewQty.set(p.symbol, f.side === 'buy' ? cur + qty : cur > qty ? cur - qty : 0n);
      if (f.side === 'buy' && !ewHolding) {
        ewHolding = true;
        ewEntryEquity = p.decisionEquity;
        ewEntrySeq = batch.seq;
      }
    } else if (p.sleeve === 'rot') {
      if (f.side === 'buy') {
        rotSymbol = p.symbol;
        rotQty += qty;
        rotEntryPrice = price;
        rotPeak = price;
        rotEntrySeq = batch.seq;
      } else {
        rotQty = rotQty > qty ? rotQty - qty : 0n;
      }
    } else if (p.sleeve === 'dip') {
      if (f.side === 'buy') {
        dipPos.set(p.symbol, { qty, entryPrice: price, entrySeq: batch.seq });
      } else {
        dipPos.delete(p.symbol);
      }
    } else {
      if (f.side === 'buy') { fbSymbol = p.symbol; fbQty = qty; }
      else { fbSymbol = null; fbQty = 0n; }
    }
  }
  if (rotQty === 0n) rotSymbol = null;
  let ewTotal = 0n;
  for (const q of ewQty.values()) ewTotal += q;
  if (ewTotal === 0n) ewHolding = false;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) pushBar(bar.symbol, bar.c);
    applyFills(batch);
    if (state.warmingUp) return [];

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const d = new Date(batch.t);
    const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
    const seq = batch.seq;
    const eq = state.equity;
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0n ? Number(peakEquity - eq) / Number(peakEquity) : 0;
    if (dd >= DD_HALT) halted = true;
    const flatten = minute >= FLATTEN_MIN || halted;

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const send = (sleeve: Sleeve, order: OrderInput): void => {
      const id = `${sleeve}${++orderCounter}`;
      pending.set(id, { sleeve, symbol: order.symbol, side: order.side, decisionEquity: eq });
      orders.push({ ...order, client_id: id });
      if (order.side === 'buy') cashLeft -= BigInt(order.notional_quote_units as bigint);
    };
    const sellSleeve = (sleeve: Sleeve, symbol: string, qty: bigint): void => {
      const held = heldQty(state, symbol);
      const q = qty < held ? qty : held;
      if (q <= 0n) return;
      // A partial sell under the $1 minimum notional would be rejected; skip it
      // (the harness flatten at the end still closes the dust).
      if (q < held && state.value(symbol, q) < BigInt(state.hello.fees.min_notional_quote_units)) return;
      send(sleeve, { side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };

    // ---------- exits ----------
    if (flatten) {
      for (const { symbol } of state.hello.symbols) sellSleeve('ew', symbol, heldQty(state, symbol));
      return orders;
    }

    const rEw120 = ewRetBps(symbols, EW_LOOK);

    if (ewHolding) {
      const basketPnlBps = ewEntryEquity > 0n ? (Number(eq) / Number(ewEntryEquity) - 1) * 10_000 : 0;
      const trendExit = seq - ewEntrySeq >= EW_MIN_HOLD && rEw120 !== null && rEw120 <= -EW_EXIT;
      if (trendExit || basketPnlBps <= -EW_STOP) {
        for (const [symbol, q] of ewQty) if (q > 0n) sellSleeve('ew', symbol, q);
        if (basketPnlBps < 0) ewCooldownUntil = seq + EW_LOSS_COOLDOWN;
        ewLastCheck = seq;
      }
    }

    if (rotSymbol !== null && rotQty > 0n) {
      const s = series.get(rotSymbol);
      const c = s ? lastClose(s) : null;
      if (c !== null && rotEntryPrice > 0) {
        if (c > rotPeak) rotPeak = c;
        const pnlBps = (c / rotEntryPrice - 1) * 10_000;
        const rExit = s ? retBps(s, 120) : null;
        let exitNow = false;
        let stopped = false;
        if (pnlBps <= -ROT_STOP) { exitNow = true; stopped = true; }
        else if (pnlBps >= ROT_TRAIL_ARM && c < rotPeak * (1 - ROT_TRAIL / 10_000)) exitNow = true;
        else if (rExit !== null && rExit <= -ROT_EXIT && seq - rotEntrySeq >= ROT_MIN_HOLD) exitNow = true;
        if (exitNow) {
          sellSleeve('rot', rotSymbol, rotQty);
          rotCooldownUntil = seq + (stopped ? ROT_STOP_COOLDOWN : ROT_COOLDOWN);
        }
      }
    }

    for (const [symbol, pos] of dipPos) {
      const s = series.get(symbol);
      const c = s ? lastClose(s) : null;
      if (c === null || s === undefined) continue;
      const pnlBps = (c / pos.entryPrice - 1) * 10_000;
      const heldBars = seq - pos.entrySeq;
      let newLow = false;
      if (heldBars > 0) {
        const window = s.closes.slice(-Math.min(heldBars + 1, s.closes.length));
        newLow = c < Math.min(...window);
      }
      if (pnlBps >= DIP_TARGET || pnlBps <= -DIP_STOP || heldBars >= DIP_MAX_BARS || (newLow && heldBars >= 10 && pnlBps < 0)) {
        sellSleeve('dip', symbol, pos.qty);
        dipCooldownUntil.set(symbol, seq + DIP_COOLDOWN);
      }
    }

    if (fbSymbol !== null && fbQty > 0n) sellSleeve('fb', fbSymbol, fbQty);

    if (dd >= DD_NO_ENTRY) return orders;
    const selling = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.symbol));

    // ---------- EW entry ----------
    if (!ewHolding && seq - ewLastCheck >= EW_CHECK_EVERY && seq >= ewCooldownUntil
        && minute >= ENTRY_START_MIN && minute < EW_ENTRY_END_MIN) {
      ewLastCheck = seq;
      const r240 = ewRetBps(symbols, 240);
      const r60 = ewRetBps(symbols, 60);
      let breadth = 0;
      for (const sym of symbols) {
        const s = series.get(sym);
        const c = s ? lastClose(s) : null;
        if (s && c !== null && s.ema120 !== null && c > s.ema120) breadth++;
      }
      if (rEw120 !== null && rEw120 >= EW_THRESH && breadth >= EW_BREADTH
          && (r240 === null || r240 >= 0) && (r60 === null || r60 >= -5)) {
        const per = (EW_SIZE_BPS * eq) / BPS / BigInt(symbols.length);
        for (const sym of symbols) {
          let spend = per;
          const room = weightRoom(state, sym);
          if (room < spend) spend = room;
          if (cashLeft < spend) spend = cashLeft;
          if (spend >= MIN_BUY_EW) send('ew', { side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // ---------- rotation entry ----------
    if (rotSymbol === null && seq - rotLastCheck >= ROT_CHECK_EVERY && seq >= rotCooldownUntil
        && minute >= ENTRY_START_MIN && minute < ENTRY_END_MIN
        && (rEw120 === null || rEw120 >= ROT_MKT_MIN)) {
      rotLastCheck = seq;
      let best: { sym: string; r: number } | null = null;
      for (const sym of symbols) {
        const s = series.get(sym);
        if (s === undefined) continue;
        const r = retBps(s, ROT_LOOK);
        if (r !== null && (best === null || r > best.r)) best = { sym, r };
      }
      if (best !== null && best.r >= ROT_THRESH) {
        const s = series.get(best.sym)!;
        const c = lastClose(s)!;
        const ext = s.ema60 !== null ? (c / s.ema60 - 1) * 10_000 : 0;
        if (ext <= ROT_MAX_EXT && s.ema120 !== null && c > s.ema120) {
          let spend = (ROT_SIZE_BPS * eq) / BPS;
          const room = weightRoom(state, best.sym);
          if (room < spend) spend = room;
          if (cashLeft < spend) spend = cashLeft;
          if (spend >= MIN_BUY) send('rot', { side: 'buy', symbol: best.sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // ---------- dip entry ----------
    if (minute >= ENTRY_START_MIN && minute < FLATTEN_MIN && (rEw120 === null || rEw120 >= 0)) {
      const s = series.get(DIP_SYMBOL);
      if (s !== undefined && !dipPos.has(DIP_SYMBOL) && seq >= (dipCooldownUntil.get(DIP_SYMBOL) ?? 0)) {
        const r15 = retBps(s, 15);
        const c = lastClose(s);
        if (r15 !== null && r15 <= -DIP_DROP && c !== null && s.ema30 !== null && s.closes.length >= 15) {
          const last3 = Math.min(...s.closes.slice(-3));
          const last15 = Math.min(...s.closes.slice(-15));
          const dist = (s.ema30 / c - 1) * 10_000;
          if (last3 >= last15 && dist >= DIP_MIN_DIST) {
            let spend = (DIP_SIZE_BPS * eq) / BPS;
            const room = weightRoom(state, DIP_SYMBOL);
            if (room < spend) spend = room;
            if (cashLeft < spend) spend = cashLeft;
            if (spend >= MIN_BUY) send('dip', { side: 'buy', symbol: DIP_SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }

    // ---------- trade-count fallback ----------
    // Runs even while the EW sleeve holds SPYX: the fallback quantity is
    // tracked separately, so its round trips never touch the sleeves' books.
    if (minute >= FB_START_MIN && minute < FLATTEN_MIN - 10
        && filledTrades + orders.length < FB_TARGET_TRADES && seq % 10 === 0) {
      const sym = 'SPYX';
      if (fbSymbol === null && !selling.has(sym) && cashLeft >= FB_SIZE && weightRoom(state, sym) >= FB_SIZE) {
        send('fb', { side: 'buy', symbol: sym, notional_quote_units: FB_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    return orders;
  },
});
