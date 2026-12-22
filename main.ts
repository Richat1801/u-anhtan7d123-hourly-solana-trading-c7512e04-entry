// Hourly Solana rotation bot for the solana-bars-1h replay template.
//
// Idea: buy-and-hold is the bar to beat, so the bot starts half-invested in
// the whole universe (it tracks a rising market from bar one instead of
// sitting in cash while indicators warm up, but only at 50% so a falling
// open costs half as much), then rotates every 12 hourly bars into the
// strongest assets. Exposure itself is the main lever: it scales with
// market breadth (the share of assets whose 12h return is positive), so
// the bot is fully invested in a broad rally, half invested in a mixed
// tape, and mostly in cash in a broad selloff -- exactly where
// buy-and-hold bleeds. Inside the chosen set, weights are inverse to
// realised volatility, capped at the template's 25% per-asset limit.
// A drawdown breaker halves exposure once equity is 8% under its peak.
//
// Score per asset (all from closes seen so far, warm-up bars included):
//   0.7 * return(6h) + 0.3 * return(12h) + 0.2 * (close / EMA12 - 1)
//   - 0.5 * realised volatility of the last 12 hourly log returns
// Only assets with a positive score are held (top 5); if none qualify the
// single best asset is held at the breadth-scaled exposure, capped at 25%.
//
// Parameters were picked on the kit's dev window plus rolling 72h slices
// of it (the final window is 72 hourly bars): slower rotation (12h, not
// 4-8h) and the breadth exposure rule were the two choices that held up
// across slices; faster rotation churned fees and chased noise.
//
// Mechanics: orders decided on a bar fill at the next open, and a sell's
// proceeds cannot fund a buy in the same reply, so a rebalance that sells
// anything defers its buys to the next bar. Tiny adjustments (under 1%
// of equity) are skipped to save fees. Everything is deterministic:
// no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INITIAL_EXPOSURE = 0.5; // half-invested equal-weight start
const FIRST_ROTATION_BAR = 12; // first rotation once 12h of history exists
const ROTATION_EVERY = 12; // bars between rotations
const TOP_N = 5; // most assets held after a rotation
const MAX_WEIGHT = 0.25; // template cap per asset
const DRAWDOWN_BREAKER = 0.08; // equity below peak that trips the breaker
const BREAKER_SCALE = 0.5; // exposure multiplier while tripped
const MIN_TRADE_FRACTION = 0.01; // skip adjustments smaller than this
const MAX_SLIPPAGE_BPS = 1000; // refuse fills >10% away from the decision close

interface AssetHistory {
  closes: number[];
  ema12: number;
}

const history = new Map<string, AssetHistory>();
let peakEquity = 0;
let nextRotation = FIRST_ROTATION_BAR;
let started = false;
/** Target weights whose buys wait for the next bar (sell proceeds land first). */
let pendingBuys: Map<string, number> | null = null;

function recordBars(state: BarsState, bars: readonly { symbol: string; c: string }[]): void {
  for (const bar of bars) {
    const info = state.symbols.get(bar.symbol);
    if (!info) continue;
    const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
    if (!(close > 0)) continue;
    let h = history.get(bar.symbol);
    if (!h) {
      h = { closes: [], ema12: close };
      history.set(bar.symbol, h);
    }
    h.closes.push(close);
    if (h.closes.length > 1) h.ema12 += (2 / 13) * (close - h.ema12);
  }
}

function trailingReturn(closes: number[], bars: number): number {
  const back = Math.min(bars, closes.length - 1);
  if (back <= 0) return 0;
  return closes[closes.length - 1] / closes[closes.length - 1 - back] - 1;
}

function realisedVolatility(closes: number[], bars: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - bars); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length === 0) return 0.01;
  const meanSquare = rets.reduce((sum, r) => sum + r * r, 0) / rets.length;
  return Math.sqrt(meanSquare);
}

interface Scored {
  symbol: string;
  score: number;
  volatility: number;
  return12: number;
}

function scoreUniverse(state: BarsState): Scored[] {
  const scored: Scored[] = [];
  for (const { symbol } of state.hello.symbols) {
    const h = history.get(symbol);
    if (!h || h.closes.length < 7 || state.close(symbol) === null) continue;
    const volatility = realisedVolatility(h.closes, 12);
    const close = h.closes[h.closes.length - 1];
    const score =
      0.7 * trailingReturn(h.closes, 6) +
      0.3 * trailingReturn(h.closes, 12) +
      0.2 * (close / h.ema12 - 1) -
      0.5 * volatility;
    scored.push({ symbol, score, volatility, return12: trailingReturn(h.closes, 12) });
  }
  // Strongest first; symbol order breaks ties so runs stay identical.
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return scored;
}

/** Breadth-scaled exposure, halved again while the drawdown breaker is tripped. */
function targetExposure(scored: Scored[], equity: number): number {
  if (scored.length === 0) return 0;
  const breadth = scored.filter((s) => s.return12 > 0).length / scored.length;
  let exposure = Math.max(0, Math.min(1, breadth * 1.4 - 0.1));
  if (peakEquity > 0 && 1 - equity / peakEquity > DRAWDOWN_BREAKER) {
    exposure *= BREAKER_SCALE;
  }
  return exposure;
}

/** Inverse-volatility weights over the chosen set, capped, excess redistributed. */
function targetWeights(scored: Scored[], exposure: number): Map<string, number> {
  const chosen = scored.slice(0, TOP_N).filter((s) => s.score > 0);
  const held = chosen.length > 0 ? chosen : scored.slice(0, 1);
  const weights = new Map<string, number>();
  if (held.length === 0 || exposure <= 0) return weights;
  const raw = held.map((s) => 1 / Math.max(s.volatility, 0.002));
  const rawTotal = raw.reduce((a, b) => a + b, 0);
  held.forEach((s, i) => weights.set(s.symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]) / rawTotal)));
  for (let pass = 0; pass < 4; pass++) {
    const excess = exposure - [...weights.values()].reduce((a, b) => a + b, 0);
    const room = held.filter((s) => (weights.get(s.symbol) ?? 0) < MAX_WEIGHT - 0.001);
    if (excess <= 0.001 || room.length === 0) break;
    for (const s of room) {
      weights.set(s.symbol, Math.min(MAX_WEIGHT, (weights.get(s.symbol) ?? 0) + excess / room.length));
    }
  }
  return weights;
}

function positionValue(state: BarsState, symbol: string): number {
  const qty = state.positions.get(symbol)?.qty ?? 0n;
  return Number(state.value(symbol, qty));
}

/** Sells that trim every position down to its target weight. */
function sellOrders(state: BarsState, weights: Map<string, number>, equity: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const minTrade = equity * MIN_TRADE_FRACTION;
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    if (!held || held.qty === 0n) continue;
    const value = positionValue(state, symbol);
    const target = (weights.get(symbol) ?? 0) * equity;
    const excess = value - target;
    if (excess <= minTrade) continue;
    // Sell the whole position when the target is zero, else the excess share.
    const qty = target <= 0 ? held.qty : (held.qty * BigInt(Math.floor(excess))) / BigInt(Math.max(1, Math.floor(value)));
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buys that lift every target position up to its weight, within cash and caps. */
function buyOrders(state: BarsState, weights: Map<string, number>, equity: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const minTrade = equity * MIN_TRADE_FRACTION;
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
  let cashLeft = Number(state.cash) * 0.99;
  for (const [symbol, weight] of weights) {
    const deficit = weight * equity - positionValue(state, symbol);
    if (deficit <= minTrade) continue;
    const room = Number(state.weightRoom(symbol)) * 0.99;
    const spend = Math.min(deficit, cashLeft, room);
    if (spend < minNotional) continue;
    cashLeft -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function rotate(state: BarsState, equity: number): OrderInput[] {
  const scored = scoreUniverse(state);
  const weights = targetWeights(scored, targetExposure(scored, equity));
  const sells = sellOrders(state, weights, equity);
  if (sells.length > 0) {
    // Proceeds land at the next open; buy on the next bar with cash in hand.
    pendingBuys = weights;
    return sells;
  }
  return buyOrders(state, weights, equity);
}

/** First tradable bar without warm-up history: half-invested, equal weight. */
function openingOrders(state: BarsState, equity: number): OrderInput[] {
  const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  if (priced.length === 0) return [];
  const weights = new Map(priced.map((s) => [s, INITIAL_EXPOSURE / priced.length]));
  return buyOrders(state, weights, equity);
}

await runBars({
  onBatch(state, batch) {
    recordBars(state, batch.bars);
    const equity = Number(state.equity);
    if (!state.warmingUp) peakEquity = Math.max(peakEquity, equity);
    if (state.warmingUp) return [];

    const tradableBar = state.seq - state.warmupBars;
    if (pendingBuys) {
      const weights = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, weights, equity);
    }
    if (!started) {
      started = true;
      nextRotation = tradableBar + FIRST_ROTATION_BAR;
      // A warm-up already gave us history: rotate straight away.
      const hasHistory = [...history.values()].some((h) => h.closes.length >= FIRST_ROTATION_BAR + 1);
      return hasHistory ? rotate(state, equity) : openingOrders(state, equity);
    }
    if (tradableBar >= nextRotation) {
      while (nextRotation <= tradableBar) nextRotation += ROTATION_EVERY;
      return rotate(state, equity);
    }
    return [];
  },
});
