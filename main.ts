// Paper-trading bot for the pump.fun bonding-curve replay.
//
// Measured on this window: a curve's forward return is positive right after its
// opening and negative once it has traded ~10 times, so the bot only trades
// launches: it enters on a curve's first TradeEvent when that trade is a real
// buy, and holds the burst with a wide stop and a small take-profit (most of the
// per-coin mass sits just above +8%, a wide target only adds variance). One entry
// per curve, ever.
//
// Deterministic by construction: no clock, no randomness, insertion-ordered maps
// fed by the batch stream only.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor-makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Sizing.
const STAKE = 0.9 * SOL;
const MIN_ENTRY = 0.02 * SOL;
const MAX_POSITIONS_USED = 4;    // of hello.caps.max_open_positions
const MAX_EXPOSURE = 3 * SOL;

// Entry: the opening trade must be a buy with some size behind it.
const MIN_FIRST_BUY = 0.02 * SOL;

// Exits.
const TAKE = 0.1;
const STOP = 0.2;
const MAX_HOLD = 50;            // slots
const CURVE_FEE = 0.0125;

interface Tape {
  trades: number;
  entries: number;
}

interface Held {
  opened: number;
  exiting: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();

function tapeOf(mint: string): Tape {
  let t = tapes.get(mint);
  if (t === undefined) tapes.set(mint, (t = { trades: 0, entries: 0 }));
  return t;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const firstTrade = new Map<string, { buy: boolean; sol: number }>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const t = tapeOf(e.mint);
      if (t.trades === 0) firstTrade.set(e.mint, { buy: e.is_buy, sol: Number(e.quote_amount) });
      t.trades++;
    }
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingMints = new Set<string>();
    for (const po of state.pending.values()) pendingMints.add(po.order.mint);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports());

    // Exits first.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) held.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
      const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = ((tokens * vq) / (vt + tokens)) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports);
      let exit = h.exiting;
      if (!exit && value > cost * (1 + TAKE)) exit = true;
      if (!exit && value < cost * (1 - STOP)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      if (sellPending || orders.length >= cap) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Entries.
    let free = Number(state.freeCashLamports());
    let slots = Math.min(state.hello.caps.max_open_positions, MAX_POSITIONS_USED) - state.committedPositionCount();
    let exposure = 0;
    for (const [mint] of held) exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n);
    for (const [mint, ft] of firstTrade) {
      if (orders.length >= cap || slots <= 0) break;
      if (held.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapes.get(mint)!;
      if (t.entries >= 1) continue;
      if (!ft.buy || ft.sol < MIN_FIRST_BUY) continue;
      const amount = Math.min(Number(state.maxBuyLamports(mint)), STAKE, MAX_EXPOSURE - exposure, free - tx);
      if (amount < MIN_ENTRY) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount)), max_slippage_bps: 3000 });
      free -= amount + tx;
      exposure += amount;
      slots--;
      t.entries++;
      held.set(mint, { opened: now, exiting: false });
    }
    return orders;
  },
});
