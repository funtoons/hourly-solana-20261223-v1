// Hourly Solana trading bot: cross-sectional, volatility-normalised momentum
// with a trend filter, position caps, stop exits and a drawdown brake.
//
// Design notes (final window is 72 hourly bars, long-only, 25% max weight,
// at least 8 trades, max drawdown 25%, must beat equal-weight buy-and-hold):
//  - Rank the 7 assets every 12 bars by blended 6/12/24h log momentum,
//    divided by recent hourly volatility so a calm riser outranks a jumpy one.
//  - Only hold assets whose score clears a positive hurdle and whose price
//    is not below its EMA; in a broad sell-off the bot sits mostly in cash,
//    which is how it beats buy-and-hold there, and in a broad rally up to
//    four 25% positions put it close to fully invested.
//  - Hourly risk checks between rebalances: a position down 5.5% from cost,
//    or with a clearly negative score after a minimum hold, is sold.
//  - Drawdown brake: past 7% peak-to-trough the target exposure halves;
//    past 11% everything is sold and new entries pause for 12 bars.
//  - A no-trade band avoids paying fees for cosmetic rebalancing, and a
//    late-window guard makes small liquid rotations if filled trades are
//    still short of the 8-trade guardrail.
// Everything is a pure function of the bars received: no clock, no random,
// no environment, so two runs produce byte-identical order logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { Batch, BarsState, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12; // bars between scheduled rebalances
const MAX_PICKS = 4; // 4 x 25% cap = fully invested at most
const MIN_SCORE = 0.08; // vol-normalised momentum hurdle to hold an asset
const STOP_LOSS = -0.055; // sell a position down this much from its cost
const EXIT_SCORE = -0.25; // sell when momentum turns clearly negative
const MIN_HOLD_BARS = 4; // do not score-exit a position younger than this
const BAND = 0.03; // ignore target changes smaller than 3% of equity
const DD_HALVE = 0.07; // drawdown that halves target exposure
const DD_FLAT = 0.11; // drawdown that flattens the book
const COOLDOWN_BARS = 12; // entry pause after a flattening
const SLIPPAGE_BPS = 250; // generous: hourly moves can exceed the model slip
const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [
  [6, 1],
  [12, 2],
  [24, 2],
];

const history = new Map<string, number[]>(); // symbol -> closes (scaled ints as floats)
const entrySeq = new Map<string, number>(); // symbol -> seq its position opened
let peakEquity = 0;
let cooldownUntil = -1;
let filledTrades = 0;
let lastRebalanceSeq = -REBALANCE_EVERY;

function closes(symbol: string): number[] {
  let h = history.get(symbol);
  if (h === undefined) {
    h = [];
    history.set(symbol, h);
  }
  return h;
}

/** Volatility-normalised blended momentum; -Infinity without enough bars. */
function score(symbol: string): number {
  const h = closes(symbol);
  if (h.length < 5) return Number.NEGATIVE_INFINITY;
  let weighted = 0;
  let weights = 0;
  for (const [lookback, weight] of LOOKBACKS) {
    if (h.length > lookback) {
      weighted += weight * Math.log(h[h.length - 1]! / h[h.length - 1 - lookback]!);
      weights += weight;
    }
  }
  if (weights === 0) return Number.NEGATIVE_INFINITY;
  const momentum = weighted / weights;
  // Hourly volatility over the last day (or whatever exists).
  const from = Math.max(1, h.length - 24);
  const rets: number[] = [];
  for (let i = from; i < h.length; i++) rets.push(Math.log(h[i]! / h[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  const vol = Math.sqrt(variance) || 1e-9;
  let s = momentum / (vol * 10);
  // Trend filter: penalise trading below the EMA of available closes.
  const span = Math.min(12, h.length);
  const k = 2 / (span + 1);
  let ema = h[0]!;
  for (let i = 1; i < h.length; i++) ema = h[i]! * k + ema * (1 - k);
  if (h[h.length - 1]! < ema) s -= 0.35;
  return s;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

/** Orders moving the book toward target weights (fractions of equity). */
function ordersToward(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  if (equity <= 0) return orders;
  // Sells first so their proceeds are not needed to fund the buys.
  for (const symbol of state.symbols.keys()) {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) continue;
    const current = Number(positionValue(state, symbol)) / equity;
    const target = targets.get(symbol) ?? 0;
    if (target === 0) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
    } else if (current - target > BAND) {
      const excess = BigInt(Math.floor((current - target) * equity));
      const qty = (pos.qty * excess) / positionValue(state, symbol);
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }
  }
  let cashLeft = state.cash;
  for (const [symbol, target] of targets) {
    const current = Number(positionValue(state, symbol)) / equity;
    if (target - current <= BAND && current > 0) continue;
    const wanted = BigInt(Math.floor((target - current) * equity));
    const room = state.weightRoom(symbol);
    const spend = wanted < room ? wanted : room;
    const capped = spend < cashLeft ? spend : cashLeft;
    if (capped > 1_000_000n) {
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: capped,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= capped;
    }
  }
  return orders;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const bar of batch.bars) closes(bar.symbol).push(Number(bar.c));
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    filledTrades++;
    if (fill.side === 'buy' && !entrySeq.has(fill.symbol)) {
      entrySeq.set(fill.symbol, state.seq);
    }
    if (fill.side === 'sell' && !state.positions.has(fill.symbol)) {
      entrySeq.delete(fill.symbol);
    }
  }
  if (state.warmingUp) return [];

  const equity = Number(state.equity);
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const seq = state.seq - state.warmupBars; // scored-window bar index

  // Drawdown brake: flatten hard, then sit out the cooldown.
  if (drawdown > DD_FLAT && state.positions.size > 0) {
    cooldownUntil = seq + COOLDOWN_BARS;
    return ordersToward(state, new Map());
  }

  const scores = new Map<string, number>();
  for (const symbol of state.symbols.keys()) scores.set(symbol, score(symbol));

  // Hourly risk exits between rebalances.
  const exits = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    const value = positionValue(state, symbol);
    const pnl = pos.cost > 0n ? Number(value - pos.cost) / Number(pos.cost) : 0;
    const age = seq - (entrySeq.get(symbol) ?? seq);
    if (pnl < STOP_LOSS) exits.add(symbol);
    else if (age >= MIN_HOLD_BARS && (scores.get(symbol) ?? 0) < EXIT_SCORE) exits.add(symbol);
  }

  const scheduled = seq - lastRebalanceSeq >= REBALANCE_EVERY;
  if (!scheduled && exits.size === 0) {
    return guardrailOrders(state, seq, scores);
  }
  if (scheduled) lastRebalanceSeq = seq;

  // Rank, apply the hurdle, and size: equal weights capped at 25% each,
  // total exposure scaled by how many assets actually qualify.
  const ranked = [...scores.entries()]
    .filter(([, s]) => Number.isFinite(s))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const inCooldown = seq < cooldownUntil;
  const picks = inCooldown
    ? []
    : ranked
        .filter(([symbol, s]) => s > MIN_SCORE && !exits.has(symbol))
        .slice(0, MAX_PICKS)
        .map(([symbol]) => symbol);
  // Keep existing positions that are not exiting when this is only an
  // exit-driven (unscheduled) decision, so exits do not churn the book.
  const targets = new Map<string, number>();
  if (!scheduled) {
    for (const symbol of state.positions.keys()) {
      if (!exits.has(symbol)) {
        targets.set(symbol, Number(positionValue(state, symbol)) / equity);
      }
    }
    return ordersToward(state, targets);
  }
  let exposure = Math.min(0.97, picks.length * 0.25);
  if (drawdown > DD_HALVE) exposure *= 0.5;
  const weight = picks.length > 0 ? Math.min(0.25, exposure / picks.length) : 0;
  for (const symbol of picks) targets.set(symbol, weight);
  const orders = ordersToward(state, targets);
  return orders.length > 0 ? orders : guardrailOrders(state, seq, scores);
}

/**
 * Late-window guardrail: if filled trades are still short of the minimum,
 * make one small rotation in a liquid asset per bar until safely past it.
 * Sized at 2.5% of equity, so the fee drag is a few dollars at most.
 */
function guardrailOrders(
  state: BarsState,
  seq: number,
  scores: Map<string, number>,
): OrderInput[] {
  if (seq < 40 || filledTrades >= 10) return [];
  const liquid = ['SOL', 'WETH', 'JITOSOL'].filter((s) => state.symbols.has(s));
  const symbol = liquid.sort(
    (a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0),
  )[0];
  if (symbol === undefined) return [];
  const pos = state.positions.get(symbol);
  if (pos !== undefined && pos.qty > 0n) {
    const half = pos.qty / 2n;
    return half > 0n
      ? [{ side: 'sell', symbol, qty: half, max_slippage_bps: SLIPPAGE_BPS }]
      : [];
  }
  const spend = state.equity / 40n; // 2.5%
  const room = state.weightRoom(symbol);
  const capped = spend < room ? spend : room;
  return capped > 1_000_000n && capped <= state.cash
    ? [{ side: 'buy', symbol, notional_quote_units: capped, max_slippage_bps: SLIPPAGE_BPS }]
    : [];
}

await runBars({ onBatch });
