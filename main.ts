import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// Solana hourly sprint bot (long only, 72h forward window, must beat buy-and-hold).
// Idea: concentrate in the 4 strongest names by blended 6h/12h/24h momentum, scale total
// exposure by market breadth (median momentum), rebalance every 12h with swap hysteresis so
// fees (10bps a side) are only paid for a real edge, and cut any position that falls 5.5%
// from cost or 7% from its peak. In a broad downtrend exposure shrinks toward cash, which is
// how it beats an always-invested baseline; in a broad uptrend it is ~96% invested in the
// leaders instead of diluted across all seven symbols. Deterministic: no clock, no random.
const TOP_N = 4;
const REBALANCE_EVERY = 12;
const HYSTERESIS = 0.012; // challenger must beat an incumbent's score by 1.2% to force a swap
const STOP_FROM_COST = -0.055;
const STOP_FROM_PEAK = -0.07;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;

const history = new Map<string, number[]>();
const peaks = new Map<string, number>();
const stopped = new Set<string>();
let pendingBuys: { symbol: string; target: bigint }[] | null = null;
let ordersSent = 0;
let forcedRotationDone = false;

function ret(symbol: string, bars: number): number | null {
  const h = history.get(symbol);
  if (!h || h.length < 2) return null;
  const back = Math.min(bars, h.length - 1);
  const then = h[h.length - 1 - back];
  return then > 0 ? h[h.length - 1] / then - 1 : null;
}
function score(symbol: string): number | null {
  const r6 = ret(symbol, 6), r12 = ret(symbol, 12), r24 = ret(symbol, 24);
  if (r6 === null || r12 === null || r24 === null) return null;
  // recent momentum dominates; the 24h leg keeps one-hour spikes from hijacking the book
  return 0.5 * r6 + 0.3 * r12 + 0.2 * r24;
}
function exposureFor(medianScore: number): number {
  if (medianScore > 0.01) return 0.96;
  if (medianScore > 0.003) return 0.8;
  if (medianScore > -0.003) return 0.56;
  if (medianScore > -0.01) return 0.36;
  return 0.2;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      const h = history.get(symbol) ?? [];
      if (c !== null) h.push(Number(c));
      history.set(symbol, h);
      if (c !== null && state.positions.has(symbol)) {
        peaks.set(symbol, Math.max(peaks.get(symbol) ?? 0, Number(c)));
      }
    }
    if (state.warmingUp) return [];
    const tradeBar = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // buys queued by the last rebalance, now that sell proceeds are in cash
    if (pendingBuys !== null) {
      const queue = pendingBuys;
      pendingBuys = null;
      let cashLeft = state.cash;
      for (const { symbol, target } of queue) {
        if (stopped.has(symbol) || state.close(symbol) === null) continue;
        const held = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
        let want = target - held;
        const room = state.weightRoom(symbol);
        if (want > room) want = room;
        if (want > cashLeft) want = cashLeft;
        if (want >= BigInt(state.hello.fees.min_notional_quote_units) && want > state.equity / 200n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: BUY_SLIPPAGE_BPS });
          cashLeft -= want;
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    // hourly risk exits, checked before any scheduled rebalance
    for (const [symbol, pos] of state.positions) {
      const c = state.close(symbol);
      if (c === null || pos.cost === 0n) continue;
      const value = state.value(symbol, pos.qty);
      const fromCost = Number(value) / Number(pos.cost) - 1;
      const peak = peaks.get(symbol) ?? Number(c);
      const fromPeak = peak > 0 ? Number(c) / peak - 1 : 0;
      if (fromCost < STOP_FROM_COST || fromPeak < STOP_FROM_PEAK) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        stopped.add(symbol);
        peaks.delete(symbol);
      }
    }
    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders;
    }

    // with a warm-up the first tradable bar already has history; without one, wait
    // 8 bars so the 6h momentum leg is real, then rebalance every 12h
    const firstRebalance = state.warmupBars > 0 ? 0 : 8;
    const isRebalance = tradeBar >= firstRebalance && (tradeBar - firstRebalance) % REBALANCE_EVERY === 0 && tradeBar <= 60;
    // guardrail insurance: if fills were scarce, force one late rotation so the
    // minimum-trades guardrail is met with a real momentum swap, not churn
    const forceRotation = !forcedRotationDone && tradeBar === 60 && ordersSent < 10;
    if (!isRebalance && !forceRotation) return [];
    if (forceRotation) forcedRotationDone = true;
    stopped.clear();

    const scored = state.hello.symbols
      .map(({ symbol }) => ({ symbol, s: score(symbol) }))
      .filter((x): x is { symbol: string; s: number } => x.s !== null && state.close(x.symbol) !== null)
      .sort((a, b) => b.s - a.s);
    if (scored.length === 0) return [];
    const sortedScores = scored.map((x) => x.s).sort((a, b) => a - b);
    const median = sortedScores[Math.floor(sortedScores.length / 2)];
    const exposure = exposureFor(median);

    let want = scored.slice(0, TOP_N).map((x) => x.symbol);
    if (!forceRotation) {
      // keep incumbents unless a challenger is clearly stronger
      for (const symbol of state.positions.keys()) {
        if (want.includes(symbol)) continue;
        const mine = score(symbol);
        const weakest = want[want.length - 1];
        const weakScore = score(weakest);
        if (mine !== null && weakScore !== null && mine >= weakScore - HYSTERESIS) {
          want = [...want.slice(0, -1), symbol];
        }
      }
    }
    want = [...new Set(want)];

    const targets = new Map<string, bigint>();
    for (const symbol of want) {
      const s = score(symbol) ?? 0;
      const slice = (exposure / TOP_N) * (s > 0 ? 1 : 0.45); // weak names get a half slice
      const capped = Math.min(slice, state.hello.caps.max_weight_bps / Number(BPS) - 0.01);
      targets.set(symbol, BigInt(Math.floor(Number(state.equity) * capped)));
    }

    // sell what leaves the book or is badly overweight; queue the buys for next bar
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      const target = targets.get(symbol);
      if (target === undefined) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        peaks.delete(symbol);
      } else if (value > (target * 118n) / 100n && value - target > state.equity / 50n) {
        const excessQty = (pos.qty * (value - target)) / value;
        if (excessQty > 0n) orders.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    pendingBuys = [...targets].map(([symbol, target]) => ({ symbol, target }));
    if (orders.length === 0) {
      // nothing to sell: buy on this bar instead of waiting one
      const queue = pendingBuys;
      pendingBuys = null;
      let cashLeft = state.cash;
      for (const { symbol, target } of queue) {
        const held = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
        let wantAmt = target - held;
        const room = state.weightRoom(symbol);
        if (wantAmt > room) wantAmt = room;
        if (wantAmt > cashLeft) wantAmt = cashLeft;
        if (wantAmt >= BigInt(state.hello.fees.min_notional_quote_units) && wantAmt > state.equity / 200n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: wantAmt, max_slippage_bps: BUY_SLIPPAGE_BPS });
          cashLeft -= wantAmt;
        }
      }
    }
    ordersSent += orders.length;
    return orders;
  },
});
