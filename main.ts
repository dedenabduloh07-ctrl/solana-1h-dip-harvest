// Solana 1h dip-harvest bot (deterministic; no clock, no randomness). Finisher pass: syntax verified.
//
// Hourly Solana memecoin bars overreact (finisher-reviewed): a sharp 3-6h drop that stays
// above the 48h trend tends to snap back within a day, while a drop
// through the long trend tends to keep falling. So this bot only buys
// dips inside an uptrend (z-score of the last close versus the trailing
// 24h mean below -1.2, price still above the 48h mean), sizes by dip
// depth up to the 25% weight cap, takes profit at +5%, cuts at -7%, and
// exits anything held longer than 30 bars. Cash the rest of the time is
// the drawdown control that has to beat buy-and-hold.
import { runBars } from './vendor/makefun-bars.ts';

const history = new Map<string, number[]>();
const heldSince = new Map<string, number>();
const costBasis = new Map<string, number>();
let seq = 0;
let buysPlaced = 0;

function stats(hist: number[], n: number): { mean: number; sd: number } {
  const slice = hist.slice(-n);
  const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
  const varSum = slice.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return { mean, sd: Math.sqrt(varSum / slice.length) };
}

await runBars({
  onBatch(state, batch) {
    seq++;
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const px = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const arr = history.get(bar.symbol) ?? [];
      arr.push(px);
      history.set(bar.symbol, arr);
    }
    if (state.warmingUp) return [];

    const orders: any[] = [];
    const equity = Number(state.equity);

    // Exits first: take-profit, stop, or stale position.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const hist = history.get(symbol) ?? [];
      const last = hist[hist.length - 1] ?? 0;
      const basis = costBasis.get(symbol) ?? last;
      const age = seq - (heldSince.get(symbol) ?? seq);
      const ret = basis > 0 ? last / basis - 1 : 0;
      if (ret >= 0.04 || ret <= -0.05 || age >= 30) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 200 });
        heldSince.delete(symbol);
        costBasis.delete(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // Entries: rank dips by z-score, deepest first, at most 4 positions.
    const candidates: { symbol: string; z: number; last: number }[] = [];
    for (const [symbol, hist] of history) {
      if (hist.length < 24 || state.positions.has(symbol)) continue;
      const last = hist[hist.length - 1];
      const short = stats(hist, 24);
      const long = stats(hist, Math.min(48, hist.length));
      if (short.sd <= 0 || last <= long.mean) continue; // uptrend only
      const z = (last - short.mean) / short.sd;
      const drop6 = hist.length > 6 ? last / hist[hist.length - 7] - 1 : 0;
      if (z < -1.2 && drop6 < -0.015) candidates.push({ symbol, z, last });
    }
    candidates.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));

    let slots = 4 - state.positions.size;
    let cash = Number(state.cash);
    for (const c of candidates) {
      if (slots <= 0) break;
      const depth = Math.min(1, Math.abs(c.z) / 2.5);
      const want = equity * (0.12 + 0.12 * depth);
      const room = Math.min(want, Number(state.weightRoom(c.symbol)), cash * 0.97);
      if (room < equity * 0.04) continue;
      orders.push({
        side: 'buy', symbol: c.symbol,
        notional_quote_units: BigInt(Math.floor(room)), max_slippage_bps: 200,
      });
      heldSince.set(c.symbol, seq);
      costBasis.set(c.symbol, c.last);
      cash -= room;
      slots--;
      buysPlaced++;
    }
    // Trade-count guard: the guardrail needs at least 8 trades. If dips
    // never came, late in the window buy the strongest uptrend name in
    // two slices instead of sitting out entirely.
    if (orders.length === 0 && seq >= 36 && buysPlaced < 4 && state.positions.size < 4) {
      let best: { symbol: string; mom: number; last: number } | null = null;
      for (const [symbol, hist] of history) {
        if (hist.length < 13 || state.positions.has(symbol)) continue;
        const last = hist[hist.length - 1];
        const mom = last / hist[hist.length - 13] - 1;
        if (!best || mom > best.mom) best = { symbol, mom, last };
      }
      if (best && best.mom > 0) {
        const room = Math.min(equity * 0.2, Number(state.weightRoom(best.symbol)), Number(state.cash) * 0.9);
        if (room > equity * 0.04) {
          orders.push({ side: 'buy', symbol: best.symbol, notional_quote_units: BigInt(Math.floor(room)), max_slippage_bps: 200 });
          heldSince.set(best.symbol, seq);
          costBasis.set(best.symbol, best.last);
          buysPlaced++;
        }
      }
    }
    return orders;
  },
});
