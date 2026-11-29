// Runner-up variant (backup, NOT the entrypoint): BigDip engine only, no SmallDip.
// Same washout-rider as main.ts: buy near-full size ($1000) when the 60-minute
// range is >= 100 bps and the close has bounced 10-15 bps off the 60-minute low;
// exit at +300 bps, a 150 bps trailing stop, or a 150 bps hard stop.
// Offline simulator on the dev window: net PnL +$32.11, 2 trades, max DD 1.00%.
// It scores a touch higher than the two-engine entry but trades only twice in
// 24h, so the two-engine main.ts (with SmallDip lots for activity) is the entry.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

const BIG_WINDOW = 60;
const BIG_RANGE_MIN_BPS = 100;
const BIG_BOUNCE_MIN_BPS = 10;
const BIG_BOUNCE_MAX_BPS = 15;
const BIG_SIZE = 1_000_000_000n;
const BIG_MIN_CASH = 300_000_000n;
const BIG_TP_BPS = 300;
const BIG_TRAIL_BPS = 150;
const BIG_SL_BPS = 150;

const MIN_NOTIONAL = 100_000_000n;
const MAX_SLIPPAGE_BPS = 100;

interface Lot {
  id: string;
  qty: bigint;
  cost: bigint;
  entryBar: number;
  peak: number | null;
}

const closes: number[] = [];
const lots: Lot[] = [];
let nextOrder = 1;
const pendingBuy = new Map<string, bigint>();
let seq = -1;

function rangeLowHigh(window: number): [number, number] | null {
  if (closes.length < window) return null;
  const slice = closes.slice(-window);
  let low = slice[0]!;
  let high = slice[0]!;
  for (const c of slice) {
    if (c < low) low = c;
    if (c > high) high = c;
  }
  return [low, high];
}

function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const cid = fill.client_id;
    if (fill.status !== 'filled') {
      pendingBuy.delete(cid);
      continue;
    }
    const qty = BigInt(fill.qty);
    const fee = BigInt(fill.fee_quote_units);
    if (fill.side === 'buy') {
      const notional = pendingBuy.get(cid) ?? BigInt(fill.notional_quote_units);
      pendingBuy.delete(cid);
      const peak = closes.length > 0 ? closes[closes.length - 1]! : null;
      lots.push({ id: cid, qty, cost: notional - fee, entryBar: seq, peak });
    } else {
      const lot = lots[0];
      if (lot !== undefined) {
        if (qty >= lot.qty) lots.splice(0, 1);
        else {
          const before = lot.qty;
          lot.qty -= qty;
          lot.cost = (lot.cost * lot.qty) / before;
        }
      }
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    seq = state.seq;
    applyFills(batch);
    const bars = batch.bars.filter((b) => b.symbol === SYMBOL);
    if (bars.length === 0) return [];
    const close = Number(bars[0]!.c);
    for (const lot of lots) {
      if (lot.peak === null || close > lot.peak) lot.peak = close;
    }

    const orders: OrderInput[] = [];
    if (state.warmingUp) {
      closes.push(close);
      return [];
    }

    const lot = lots[0];
    if (lot !== undefined) {
      const value = state.value(SYMBOL, lot.qty);
      const tp = value * 10000n >= lot.cost * BigInt(10000 + BIG_TP_BPS);
      const sl = value * 10000n <= lot.cost * BigInt(10000 - BIG_SL_BPS);
      const trail = lot.peak !== null && ((lot.peak - close) * 10000) / lot.peak >= BIG_TRAIL_BPS;
      if ((tp || sl || trail) && (value >= MIN_NOTIONAL || lots.length === 1)) {
        const n = nextOrder++;
        orders.push({ side: 'sell', symbol: SYMBOL, client_id: `s${n}`, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
      }
    }
    if (lots.length === 0) {
      const range = rangeLowHigh(BIG_WINDOW);
      if (range !== null) {
        const [low, high] = range;
        const rangeBps = ((high - low) * 10000) / low;
        const bounceBps = ((close - low) * 10000) / low;
        if (rangeBps >= BIG_RANGE_MIN_BPS && bounceBps >= BIG_BOUNCE_MIN_BPS && bounceBps <= BIG_BOUNCE_MAX_BPS && state.cash >= BIG_MIN_CASH) {
          const n = nextOrder++;
          const size = BIG_SIZE < state.cash ? BIG_SIZE : state.cash;
          pendingBuy.set(`b${n}`, size);
          orders.push({ side: 'buy', symbol: SYMBOL, client_id: `b${n}`, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput);
        }
      }
    }
    closes.push(close);
    return orders;
  },
});
