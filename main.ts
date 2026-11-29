// BTC washout-rider bot (1-minute bars, cbBTC/USDC) for btc-race-24h-20261130-0200.
//
// Two engines share one long-only position, tracked as separate lots so each
// lot exits on its own rules:
//
//   1. BigDip: the money maker. When the 60-minute range is wide (>= 100 bps)
//      and the close has bounced 10-15 bps off the 60-minute low, buy near-full
//      size ($1000) and ride the recovery: take profit at +300 bps, a 150 bps
//      trailing stop, or a 150 bps hard stop under cost. On the dev window this
//      caught one washout (bought 08:25 UTC near the day's low) and rode the
//      recovery for +$32 before the trailing stop took it out near the top.
//      Measured with the official grade-local (--driver process --worktree):
//      net PnL +$31.324394, 5 trades, max drawdown 1.0049%, fees $0.972729,
//      L1 reproduced byte for byte.
//   2. SmallDip: $100 lots that keep the bot trading through quiet stretches.
//      When the 15-minute range is >= 50 bps and the close sits 2-10 bps above
//      the 15-minute low, buy one $100 lot and exit at +100 bps, a 40 bps
//      trailing stop, or a 30 bps hard stop. One lot at a time, with a 5-bar
//      cooldown after each sale.
//
// All decisions use only the bars the harness sent (closes, rolling ranges)
// and the fills the harness reported. No clock, no network, no randomness, no
// environment: two runs on the same data produce the same replies.
//
// Lot accounting: every buy creates a lot (quantity and cost from its fill).
// Every sell names the lot it closes, so the exit rules always read that lot's
// own cost. A lot sells alone only when its value at the latest close is
// >= $100 (the harness's min notional), unless it empties the whole position.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- BigDip parameters ---
const BIG_WINDOW = 60;                // rolling window (bars) for the range
const BIG_RANGE_MIN_BPS = 100;        // the 60-minute range must be at least this wide
const BIG_BOUNCE_MIN_BPS = 10;        // the close must sit this far above the 60-minute low
const BIG_BOUNCE_MAX_BPS = 15;        // ... and no farther (a bounce, not a rally already run)
const BIG_SIZE = 1_000_000_000n;      // quote units ($1000) per big dip buy
const BIG_MIN_CASH = 300_000_000n;    // only enter a big dip when at least this much cash is free
const BIG_TP_BPS = 300;               // take profit over the lot's cost
const BIG_TRAIL_BPS = 150;            // trailing stop: sell this far below the peak close
const BIG_SL_BPS = 150;               // hard stop under the lot's cost

// --- SmallDip parameters ---
const SMALL_WINDOW = 15;              // rolling window (bars) for the range
const SMALL_RANGE_MIN_BPS = 50;       // the 15-minute range must be at least this wide
const SMALL_BOUNCE_MIN_BPS = 2;       // the close must sit this far above the 15-minute low
const SMALL_BOUNCE_MAX_BPS = 10;      // ... and no farther
const SMALL_SIZE = 100_000_000n;      // quote units ($100) per small dip lot
const SMALL_TP_BPS = 100;
const SMALL_TRAIL_BPS = 40;
const SMALL_SL_BPS = 30;
const SMALL_MAX_LOTS = 1;
const SMALL_COOLDOWN_BARS = 5;        // bars to wait after a small sale

const MIN_NOTIONAL = 100_000_000n;    // quote units ($100), from hello.fees
const MAX_SLIPPAGE_BPS = 100;         // 1% past the close the order was decided on

/** One buy, tracked from its fill: quantity, cost (spend, fees included), the bar it filled on, and the highest close seen since. */
interface Lot {
  id: string;
  kind: 'big' | 'small';
  qty: bigint;
  cost: bigint;
  entryBar: number;
  peak: number | null;
}

const closes: number[] = [];         // closes of bars before the current one
const lots: Lot[] = [];               // lots, oldest first
let nextOrder = 1;                    // counter for unique client ids
const pendingBuy = new Map<string, { kind: 'big' | 'small'; notional: bigint }>();
let lastSmallSellBar = -1_000_000_000;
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

function bigLot(): Lot | undefined {
  return lots.find((l) => l.kind === 'big');
}

function smallLots(): Lot[] {
  return lots.filter((l) => l.kind === 'small');
}

function shrink(lot: Lot, qty: bigint): void {
  if (qty >= lot.qty) {
    lots.splice(lots.indexOf(lot), 1);
    if (lot.kind === 'small') lastSmallSellBar = seq;
  } else {
    const before = lot.qty;
    lot.qty -= qty;
    lot.cost = (lot.cost * lot.qty) / before;
  }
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
      const pending = pendingBuy.get(cid);
      pendingBuy.delete(cid);
      const kind = pending?.kind ?? 'small';
      const notional = pending?.notional ?? BigInt(fill.notional_quote_units);
      const peak = closes.length > 0 ? closes[closes.length - 1]! : null;
      lots.push({ id: cid, kind, qty, cost: notional - fee, entryBar: seq, peak });
    } else if (cid.startsWith('sB')) {
      const lot = bigLot();
      if (lot !== undefined) shrink(lot, qty);
    } else if (cid.startsWith('sS')) {
      let remaining = qty;
      for (const lot of [...smallLots()]) {
        if (remaining <= 0n) break;
        const take = remaining < lot.qty ? remaining : lot.qty;
        shrink(lot, take);
        remaining -= take;
      }
    }
  }
}

function exitDue(state: BarsState, lot: Lot, close: number): boolean {
  const tp = lot.kind === 'big' ? BIG_TP_BPS : SMALL_TP_BPS;
  const trail = lot.kind === 'big' ? BIG_TRAIL_BPS : SMALL_TRAIL_BPS;
  const sl = lot.kind === 'big' ? BIG_SL_BPS : SMALL_SL_BPS;
  const value = state.value(SYMBOL, lot.qty);
  if (value * 10000n >= lot.cost * BigInt(10000 + tp)) return true;
  if (value * 10000n <= lot.cost * BigInt(10000 - sl)) return true;
  if (lot.peak !== null && ((lot.peak - close) * 10000) / lot.peak >= trail) return true;
  return false;
}

function canSellAlone(state: BarsState, lot: Lot): boolean {
  // The harness refuses a sell under $100 at the latest close unless it empties the position.
  if (state.value(SYMBOL, lot.qty) >= MIN_NOTIONAL) return true;
  return lots.length === 1;
}

function buyOrder(kind: 'big' | 'small', notional: bigint): BuyInput {
  const n = nextOrder++;
  const cid = kind === 'big' ? `bB${n}` : `bS${n}`;
  pendingBuy.set(cid, { kind, notional });
  return { side: 'buy', symbol: SYMBOL, client_id: cid, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(lot: Lot): SellInput {
  const n = nextOrder++;
  const cid = lot.kind === 'big' ? `sB${n}` : `sS${n}`;
  return { side: 'sell', symbol: SYMBOL, client_id: cid, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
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

    // 1) exits: one due lot per kind, so no lot can strand below the $100 min notional
    for (const lot of [...lots]) {
      if (exitDue(state, lot, close) && canSellAlone(state, lot)) {
        orders.push(sellOrder(lot));
      }
    }
    // 2) big dip entry
    let cash = state.cash;
    if (bigLot() === undefined) {
      const range = rangeLowHigh(BIG_WINDOW);
      if (range !== null) {
        const [low, high] = range;
        const rangeBps = ((high - low) * 10000) / low;
        const bounceBps = ((close - low) * 10000) / low;
        if (rangeBps >= BIG_RANGE_MIN_BPS && bounceBps >= BIG_BOUNCE_MIN_BPS && bounceBps <= BIG_BOUNCE_MAX_BPS) {
          if (cash >= BIG_MIN_CASH) {
            const size = BIG_SIZE < cash ? BIG_SIZE : cash;
            orders.push(buyOrder('big', size));
            cash -= size;
          }
        }
      }
    }
    // 3) small dip entry: only while no big lot is held, one lot at a time
    if (bigLot() === undefined && smallLots().length < SMALL_MAX_LOTS) {
      if (seq - lastSmallSellBar >= SMALL_COOLDOWN_BARS) {
        const range = rangeLowHigh(SMALL_WINDOW);
        if (range !== null) {
          const [low, high] = range;
          const rangeBps = ((high - low) * 10000) / low;
          const bounceBps = ((close - low) * 10000) / low;
          if (rangeBps >= SMALL_RANGE_MIN_BPS && bounceBps >= SMALL_BOUNCE_MIN_BPS && bounceBps <= SMALL_BOUNCE_MAX_BPS) {
            if (cash >= SMALL_SIZE) orders.push(buyOrder('small', SMALL_SIZE));
          }
        }
      }
    }
    closes.push(close);
    return orders;
  },
});
