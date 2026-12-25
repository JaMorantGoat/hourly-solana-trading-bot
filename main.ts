// Hourly Solana Trading Bot Challenge (Dec 23) — make.fun bounty entry.
// https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e
//
// Strategy: "buy-and-hold-plus" — a low-turnover regime overlay on a diversified
// basket, designed for a 72-hour final window with no warm-up assumed.
//
// Why this shape (from local research on the kit's dev window, see README):
//  - The prize requires beating buy-and-hold. In a rising window that means
//    being invested early and concentrating modestly in the strongest names;
//    in a falling window it means cutting exposure once a downtrend is
//    confirmed, not trying to time every hourly wiggle.
//  - Hourly momentum signals are noisy and each round trip costs ~30 bps
//    (10 bps fee + 5 bps slippage per side), so turnover is the enemy:
//    rebalancing every 6 bars destroyed returns in both the dev window and
//    its sign-flipped mirror, while 12-bar rebalancing with sticky holdings
//    (a held name ranked in the top 5 is kept) preserved most of the edge.
//  - Waiting 12 bars for a first signal also hurt in rising markets, so the
//    bot starts with a partial (~40% of equity) defensive-tilted basket on
//    the first tradable bar, then lets the regime system size exposure.
//
// Rules:
//  1. First tradable bar: buy all priced symbols, ~40% of equity in total,
//     tilted to SOL/WETH/JITOSOL (lower hourly volatility in the dev data).
//     With a warm-up of 12+ bars, skip the basket and go straight to the
//     regime target. Missing basket buys are retried for 3 bars.
//  2. Every 12 bars from bar 12: score each symbol by volatility-adjusted
//     6/12/24-bar momentum plus distance above its EMA(12); classify the
//     regime from the median 12-bar return and breadth, and set a target:
//       up      (median12 > +1%, breadth >= 5/7): 97% in the top 4
//       neutral (otherwise):                      82% in the top 5
//       down    (median12 < -1% or breadth <= 2): 40% in the top 3
//       severe  (median12 < -2.5%, or down with breadth <= 1):
//                                                 20% in the best 2 of
//                                                 SOL/WETH/JITOSOL
//     Weights are inverse-volatility (sqrt) with a defensive/rank tilt,
//     capped at 24.5% per symbol (under the 25% house cap). Held names
//     still ranked top-5 are kept in neutral/up regimes (stickiness).
//  3. Between rebalances, only two things trade: a crash check every 6 bars
//     (median 6-bar return < -2.5% cuts to the severe target) and
//     catastrophic stops (position -9% from entry, or -11% from its peak
//     after being +6% up; 12-bar cooldown before re-entry). Tight stops
//     whipsawed badly in testing, so these are deliberately wide.
//  4. Portfolio drawdown brake: equity 8% below its peak halves targets.
//  5. No-trade bands (3% of equity to add, 6% to trim) suppress churn.
//     Sells go first; the buys they fund are sent on the next bar, because
//     a sell's proceeds never fund a buy in the same reply.
//
// Determinism: no clock, no environment, no randomness; only float64
// + - * / and Math.sqrt on bar data, universe-order tie-breaking, and
// sorted order emission, so two runs produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DEFENSIVE = new Set(['SOL', 'WETH', 'JITOSOL']);
const INIT_EXPO = 0.40;
const EXPO_UP = 0.97;
const EXPO_NEUTRAL = 0.82;
const EXPO_DOWN = 0.40;
const EXPO_SEVERE = 0.20;
const MAX_WEIGHT = 0.245;
const BAND = 0.03; // min add, fraction of equity
const TRIM_BAND = 0.06; // min trim, fraction of equity
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;

const closes = new Map<string, number[]>();
const ema12 = new Map<string, number>();
const entryPrice = new Map<string, number>();
const peakPrice = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let pendingTarget: Map<string, number> | null = null;
let started = false;
let peakEquity = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  const info = state.symbols.get(symbol);
  if (close === null || info === undefined) return null;
  return Number(close) / 10 ** info.price_scale;
}

function ret(symbol: string, horizon: number): number {
  const h = closes.get(symbol) ?? [];
  const k = Math.min(horizon, h.length - 1);
  if (k <= 0) return 0;
  return h[h.length - 1] / h[h.length - 1 - k] - 1;
}

function vol(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  const k = Math.min(24, h.length - 1);
  if (k < 3) return 0.01;
  const rets: number[] = [];
  for (let i = h.length - k; i < h.length; i++) rets.push(Math.log(h[i] / h[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Regime target weights (fraction of equity) for the current bar. */
function regimeTarget(state: BarsState, forceSevere: boolean): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
  const score = new Map<string, number>();
  for (const s of symbols) {
    const v = vol(s);
    const price = priceOf(state, s)!;
    const ema = ema12.get(s) ?? price;
    score.set(
      s,
      0.3 * (ret(s, 6) / (v * Math.sqrt(6))) +
        0.4 * (ret(s, 12) / (v * Math.sqrt(12))) +
        0.3 * (ret(s, 24) / (v * Math.sqrt(24))) +
        0.35 * ((price / ema - 1) / Math.max(v, 0.005)),
    );
  }
  // Stable sort: ties keep universe order.
  const ranked = [...symbols].sort((a, b) => score.get(b)! - score.get(a)!);
  const rank = new Map(ranked.map((s, i) => [s, i]));
  const breadth = symbols.filter((s) => ret(s, 12) > 0).length;
  const med12 = median(symbols.map((s) => ret(s, 12)));

  let candidates: string[];
  let expo: number;
  let regime: string;
  if (forceSevere || med12 < -0.025 || (med12 < -0.01 && breadth <= 1)) {
    candidates = ranked.filter((s) => DEFENSIVE.has(s)).slice(0, 2);
    expo = EXPO_SEVERE;
    regime = 'severe';
  } else if (med12 < -0.01 || breadth <= 2) {
    candidates = ranked.filter((s) => score.get(s)! > -0.5).slice(0, 3);
    expo = EXPO_DOWN;
    regime = 'down';
  } else if (med12 > 0.01 && breadth >= 5) {
    candidates = ranked.slice(0, 4);
    expo = EXPO_UP;
    regime = 'up';
  } else {
    candidates = ranked.slice(0, 5);
    expo = EXPO_NEUTRAL;
    regime = 'neutral';
  }
  if (regime === 'neutral' || regime === 'up') {
    for (const s of state.positions.keys()) {
      if ((rank.get(s) ?? 99) <= 4 && !candidates.includes(s)) candidates.push(s);
    }
  }
  candidates = candidates.filter((s) => state.seq >= (cooldownUntil.get(s) ?? -1));
  if (candidates.length === 0) {
    candidates = ranked.filter((s) => DEFENSIVE.has(s)).slice(0, 2);
    expo = Math.min(expo, EXPO_SEVERE);
  }

  const raw = new Map<string, number>();
  for (const s of candidates) {
    const tilt = (DEFENSIVE.has(s) ? 1.2 : 1.0) * (1.15 - 0.07 * rank.get(s)!);
    raw.set(s, tilt / Math.sqrt(vol(s)));
  }
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  const target = new Map<string, number>();
  for (const s of candidates) target.set(s, Math.min(MAX_WEIGHT, (expo * raw.get(s)!) / total));
  // Redistribute cap overflow to uncapped names (bounded passes).
  for (let pass = 0; pass < 3; pass++) {
    const placed = [...target.values()].reduce((a, b) => a + b, 0);
    const uncapped = candidates.filter((s) => target.get(s)! < MAX_WEIGHT - 0.001);
    if (expo - placed < 0.002 || uncapped.length === 0) break;
    for (const s of uncapped) {
      target.set(s, Math.min(MAX_WEIGHT, target.get(s)! + (expo - placed) / uncapped.length));
    }
  }
  return target;
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

function positionUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}

/** Buy orders bringing holdings up to target (cash- and cap-limited). */
function buysToTarget(state: BarsState, target: Map<string, number>): OrderInput[] {
  const eq = equityUsd(state);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of [...target.keys()].sort()) {
    const wantUsd = target.get(symbol)! * eq - positionUsd(state, symbol);
    if (wantUsd <= Math.max(50, BAND * eq)) continue;
    let notional = BigInt(Math.floor(wantUsd * 10 ** state.hello.capital.quote_scale));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional) continue;
    cashLeft -= notional;
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }
  return orders;
}

/** Sell orders for names leaving the target, stopped names, and big trims. */
function sellsToTarget(
  state: BarsState,
  target: Map<string, number>,
  stopped: Set<string>,
): OrderInput[] {
  const eq = equityUsd(state);
  const orders: OrderInput[] = [];
  for (const symbol of [...state.positions.keys()].sort()) {
    const pos = state.positions.get(symbol)!;
    const currentUsd = positionUsd(state, symbol);
    const wantUsd = (target.get(symbol) ?? 0) * eq;
    if (stopped.has(symbol) || !target.has(symbol)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (currentUsd - wantUsd > Math.max(50, TRIM_BAND * eq) && currentUsd > 0) {
      const qty = (pos.qty * BigInt(Math.floor(((currentUsd - wantUsd) / currentUsd) * 1_000_000))) / 1_000_000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    // Record history and fill-based entry prices.
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const h = closes.get(bar.symbol) ?? [];
      h.push(price);
      closes.set(bar.symbol, h);
      const prev = ema12.get(bar.symbol);
      ema12.set(bar.symbol, prev === undefined ? price : prev + (2 / 13) * (price - prev));
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const info = state.symbols.get(fill.symbol);
      if (info === undefined) continue;
      const price = Number(BigInt(fill.price)) / 10 ** info.price_scale;
      if (fill.side === 'buy') {
        const held = state.positions.get(fill.symbol);
        const heldQty = held === undefined ? 0 : Number(held.qty);
        const fillQty = Number(BigInt(fill.qty));
        const prevEntry = entryPrice.get(fill.symbol);
        entryPrice.set(
          fill.symbol,
          prevEntry === undefined || heldQty <= fillQty
            ? price
            : (prevEntry * (heldQty - fillQty) + price * fillQty) / heldQty,
        );
        // A fresh position (nothing held before this fill) resets the peak;
        // otherwise a peak from a long-closed position would trip the
        // trailing stop against the new entry.
        if (prevEntry === undefined || heldQty <= fillQty) {
          peakPrice.set(fill.symbol, price);
        } else {
          peakPrice.set(fill.symbol, Math.max(peakPrice.get(fill.symbol) ?? price, price));
        }
      } else if (!state.positions.has(fill.symbol)) {
        entryPrice.delete(fill.symbol);
        peakPrice.delete(fill.symbol);
      }
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const eq = equityUsd(state);
    peakEquity = Math.max(peakEquity, eq);

    // Catastrophic stops, checked every bar.
    const stopped = new Set<string>();
    for (const symbol of state.positions.keys()) {
      const price = priceOf(state, symbol);
      if (price === null) continue;
      if (!entryPrice.has(symbol)) entryPrice.set(symbol, price);
      const peak = Math.max(peakPrice.get(symbol) ?? price, price);
      peakPrice.set(symbol, peak);
      const entry = entryPrice.get(symbol)!;
      if (price < entry * 0.91 || (peak > entry * 1.06 && price < peak * 0.89)) {
        stopped.add(symbol);
      }
    }

    // First tradable bar: partial defensive-tilted basket (or, with enough
    // warm-up history, the regime target straight away).
    if (!started) {
      started = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
      if (priced.length === 0) {
        started = false;
        return [];
      }
      const historyBars = Math.max(...priced.map((s) => (closes.get(s) ?? []).length));
      if (historyBars >= 13) {
        return buysToTarget(state, regimeTarget(state, false));
      }
      const base = new Map(priced.map((s) => [s, DEFENSIVE.has(s) ? 0.16 : 0.11]));
      const baseTotal = [...base.values()].reduce((a, b) => a + b, 0);
      const target = new Map([...base].map(([s, w]) => [s, (w * INIT_EXPO) / baseTotal]));
      return buysToTarget(state, target);
    }

    // Retry any basket buys the market refused, while still early and light.
    if (rel <= 3 && state.positions.size < 5 && pendingTarget === null && stopped.size === 0) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
      const base = new Map(priced.map((s) => [s, DEFENSIVE.has(s) ? 0.16 : 0.11]));
      const baseTotal = [...base.values()].reduce((a, b) => a + b, 0);
      const target = new Map([...base].map(([s, w]) => [s, (w * INIT_EXPO) / baseTotal]));
      const orders = buysToTarget(state, target);
      if (orders.length > 0) return orders;
    }

    // Buys funded by last bar's sells.
    if (pendingTarget !== null && stopped.size === 0) {
      const target = pendingTarget;
      pendingTarget = null;
      return buysToTarget(state, target);
    }

    const isRebalance = rel >= 12 && (rel - 12) % 12 === 0;
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
    const crash =
      rel >= 6 && !isRebalance && rel % 6 === 0 &&
      symbols.length > 0 && median(symbols.map((s) => ret(s, 6))) < -0.025;
    if (!isRebalance && !crash && stopped.size === 0) return [];

    pendingTarget = null;
    let target = regimeTarget(state, crash);
    if (peakEquity > 0 && 1 - eq / peakEquity > 0.08) {
      target = new Map([...target].map(([s, w]) => [s, w * 0.55]));
    }
    for (const s of stopped) {
      target.delete(s);
      cooldownUntil.set(s, state.seq + 12);
    }
    const sells = sellsToTarget(state, target, stopped);
    if (sells.length > 0) {
      pendingTarget = target;
      return sells;
    }
    return buysToTarget(state, target);
  },
});
