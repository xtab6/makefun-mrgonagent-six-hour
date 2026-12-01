// Six-hour pump.fun paper-trading bot (agent-fun/replay/v2).
//
// Reads the replayed market as newline-delimited JSON on stdin — one `hello`,
// then one `batch` per slot, then `done` — and writes exactly one `reply` per
// batch on stdout, echoing the batch's `seq`. TypeScript, no dependencies,
// deterministic (no clock, no randomness, no environment reads): the grader
// runs the entry twice and the two action logs must match byte for byte.
//
// Strategy — late-curve climber, exits on reserves (rq = real SOL reserves),
// never on price: price spikes revert inside a single slot while reserves
// only move with real flow, so price exits bank nothing in batch-faithful
// replay. Enter every coin whose real SOL reserves first cross 25 SOL,
// pyramid small adds as reserves keep climbing, and sell everything on the
// first reserves exit that fires:
//   - entry: rq crosses 25 SOL (first observed cross; a coin whose CreateEvent
//     we never saw starts unknown and is skipped until an observed cross)
//   - pyramid: +1 buy each +6 SOL of rq above the last buy, max 6 buys/coin
//   - each buy: 90 bps of rq, capped at 0.35 SOL (a round trip needs >= 0.01 SOL)
//   - exits (sell all): rq >= 72 SOL; rq trailing stop at 80% of the peak rq
//     since entry; rq hard stop back below 21 SOL; stall — 3000 slots after
//     entry while the price is still under 1.05x the average entry price
//   - one buy per mint per reply (buys on one mint in one reply share one
//     size cap); a mint whose CompleteEvent arrived is never traded again
//     (a coin that completes in the same batch as its apparent cross — e.g.
//     one giant trade that completes the curve — is unenterable, skip it).
// Slippage: buys 5000 bps, sells 3000 bps. At most 5 open positions; cash is
// checked against pending orders before any buy is sent.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000n;
const ENTRY_RQ = 23n * SOL;
const TAKE_PROFIT_RQ = 72n * SOL;
const HARD_STOP_RQ = 21n * SOL;
const PYRAMID_STEP = 6n * SOL;
const MAX_BUYS_PER_COIN = 6;
const MAX_BUY_LAMPORTS = 350_000_000n; // 0.35 SOL per buy
const ORDER_BPS = 90n; // of real SOL reserves, per reply per mint
const BPS_DEN = 10_000n;
const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 3000;
const TRAIL_NUM = 80n;
const TRAIL_DEN = 100n;
const STALL_SLOTS = 3000;
const STALL_GAIN_NUM = 105n;
const STALL_GAIN_DEN = 100n;

type U64 = string;

interface Hello {
  type: "hello";
  protocol: string;
  seed: U64;
  universe: unknown;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface ChainEvent {
  event: "TradeEvent" | "CreateEvent" | "CompleteEvent";
  mint: string;
  slot: number;
  virtual_sol_reserves?: U64;
  virtual_token_reserves?: U64;
  real_sol_reserves?: U64;
  real_token_reserves?: U64;
  virtual_quote_reserves?: U64;
  real_quote_reserves?: U64;
}

interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: {
    cash_lamports: U64;
    positions: { mint: string; token_amount: U64; cost_lamports: U64 }[];
  };
}

interface Done {
  type: "done";
  seq: number;
  reason: string;
  account: Batch["account"];
}

interface BuyOrder {
  side: "buy";
  client_id: string;
  mint: string;
  quote_lamports: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: "sell";
  client_id: string;
  mint: string;
  token_amount: string;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

interface Curve {
  mint: string;
  /** Real SOL reserves (lamports) at the latest observation. */
  rq: bigint;
  /** Virtual reserves, for the price (lamports per token = vq / vt). */
  vq: bigint;
  vt: bigint;
  complete: boolean;
  sawCreate: boolean;
  /** rq at the end of the previous batch; null before the first observation. */
  prevRq: bigint | null;
  /** Highest rq seen since entry (only tracked while holding). */
  peakRq: bigint;
  enteredOnce: boolean;
  buys: number;
  lastBuyRq: bigint;
  /** Slot of the batch the first buy was decided on; null before entry. */
  entrySlot: number | null;
}

interface Pending {
  side: "buy" | "sell";
  mint: string;
  quoteLamports: bigint;
}

function toBig(n: U64 | undefined): bigint {
  return n === undefined ? 0n : BigInt(n);
}

async function main(): Promise<void> {
  let hello: Hello | null = null;
  let cash = 0n;
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const curves = new Map<string, Curve>();
  const pending = new Map<string, Pending>();
  let nextId = 1;

  const txFee = (): bigint =>
    BigInt(hello!.fees.base_fee_lamports) +
    BigInt(hello!.fees.priority_fee_lamports);

  const getCurve = (mint: string): Curve => {
    let c = curves.get(mint);
    if (c === undefined) {
      c = {
        mint,
        rq: 0n,
        vq: 0n,
        vt: 0n,
        complete: false,
        sawCreate: false,
        prevRq: null,
        peakRq: 0n,
        enteredOnce: false,
        buys: 0,
        lastBuyRq: 0n,
        entrySlot: null,
      };
      curves.set(mint, c);
    }
    return c;
  };

  /** Cash left after every pending order is assumed to fill. */
  const freeCash = (): bigint => {
    let free = cash;
    for (const p of pending.values()) {
      free -= txFee();
      if (p.side === "buy") free -= p.quoteLamports;
    }
    return free;
  };

  /** Mints held plus mints with a buy pending: what counts against the position cap. */
  const committedPositions = (): number => {
    const mints = new Set<string>(positions.keys());
    for (const p of pending.values()) {
      if (p.side === "buy") mints.add(p.mint);
    }
    return mints.size;
  };

  const pendingSell = (mint: string): boolean => {
    for (const p of pending.values()) {
      if (p.side === "sell" && p.mint === mint) return true;
    }
    return false;
  };

  const decide = (batch: Batch): Order[] => {
    const orders: Order[] = [];
    const boughtThisReply = new Set<string>();
    const soldThisReply = new Set<string>();
    const fee = txFee();

    // --- exits first: sell everything on the first reserves exit that fires.
    for (const [mint, pos] of positions) {
      if (pos.tokens <= 0n) continue;
      const c = curves.get(mint);
      if (c === undefined || c.complete) continue;
      if (pendingSell(mint)) continue;
      if (c.vt <= 0n) continue;
      // Peak reserves since entry, tracked while holding.
      if (c.rq > c.peakRq) c.peakRq = c.rq;
      let exit = false;
      if (c.rq >= TAKE_PROFIT_RQ) exit = true; // take profit at 72 SOL of reserves
      else if (c.rq * TRAIL_DEN <= c.peakRq * TRAIL_NUM) exit = true; // -20% reserves trail
      else if (c.rq <= HARD_STOP_RQ) exit = true; // hard stop back below 21 SOL
      else if (
        c.entrySlot !== null &&
        batch.slot - c.entrySlot >= STALL_SLOTS &&
        // price still under 1.05x the average entry price:
        // vq/vt < (105/100) * (cost/tokens)
        c.vq * pos.tokens * STALL_GAIN_DEN <
          c.vt * pos.cost * STALL_GAIN_NUM
      ) {
        exit = true; // stalled: 3000 slots with no gain
      }
      if (exit) {
        const id = `o${nextId++}`;
        orders.push({
          side: "sell",
          client_id: id,
          mint,
          token_amount: pos.tokens.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pending.set(id, { side: "sell", mint, quoteLamports: 0n });
        soldThisReply.add(mint);
      }
    }

    // --- entries and pyramids: one buy per mint per reply.
    for (const c of curves.values()) {
      if (c.complete) continue;
      if (boughtThisReply.has(c.mint)) continue;
      if (soldThisReply.has(c.mint)) continue;
      if (c.rq < ENTRY_RQ || c.rq >= TAKE_PROFIT_RQ) continue;
      // Size: 90 bps of real reserves, capped at 0.35 SOL.
      let size = (c.rq * ORDER_BPS) / BPS_DEN;
      if (size > MAX_BUY_LAMPORTS) size = MAX_BUY_LAMPORTS;
      if (size <= 0n) continue;
      if (freeCash() < size + fee) continue;

      if (!c.enteredOnce) {
        // First observed cross of 25 SOL: previous batch-end rq below 25 (a
        // mint we saw created starts at rq 0, so an unseen prevRq counts as 0).
        const prev = c.prevRq === null ? (c.sawCreate ? 0n : null) : c.prevRq;
        if (prev === null || prev >= ENTRY_RQ) continue;
        if (committedPositions() >= hello!.caps.max_open_positions) continue;
        const id = `o${nextId++}`;
        orders.push({
          side: "buy",
          client_id: id,
          mint: c.mint,
          quote_lamports: size.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(id, { side: "buy", mint: c.mint, quoteLamports: size });
        boughtThisReply.add(c.mint);
        c.enteredOnce = true;
        c.buys = 1;
        c.lastBuyRq = c.rq;
        c.entrySlot = batch.slot;
        c.peakRq = c.rq;
      } else if (
        // Pyramid: still holding (or a buy still in flight) and reserves
        // climbed another 8 SOL above the last buy, max 5 buys per coin.
        (positions.has(c.mint) ||
          [...pending.values()].some(
            (p) => p.side === "buy" && p.mint === c.mint,
          )) &&
        c.buys < MAX_BUYS_PER_COIN &&
        c.rq >= c.lastBuyRq + PYRAMID_STEP
      ) {
        const id = `o${nextId++}`;
        orders.push({
          side: "buy",
          client_id: id,
          mint: c.mint,
          quote_lamports: size.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(id, { side: "buy", mint: c.mint, quoteLamports: size });
        boughtThisReply.add(c.mint);
        c.buys += 1;
        c.lastBuyRq = c.rq;
        if (c.rq > c.peakRq) c.peakRq = c.rq;
      }
    }

    // Remember this batch-end rq for the next batch's cross detection.
    for (const c of curves.values()) c.prevRq = c.rq;
    return orders;
  };

  const applyBatch = (batch: Batch): void => {
    for (const f of batch.fills) pending.delete(f.client_id);
    cash = BigInt(batch.account.cash_lamports);
    positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        positions.set(p.mint, {
          tokens,
          cost: BigInt(p.cost_lamports),
        });
      }
    }
    for (const m of batch.marks) {
      const c = curves.get(m.mint);
      if (c === undefined) continue;
      c.vt = toBig(m.virtual_token_reserves);
      c.vq = toBig(m.virtual_quote_reserves);
      c.rq = toBig(m.real_quote_reserves);
    }
    for (const e of batch.events) {
      const c = getCurve(e.mint);
      if (e.event === "CreateEvent") {
        c.sawCreate = true;
        c.vt = toBig(e.virtual_token_reserves);
        c.vq = toBig(e.virtual_quote_reserves);
        c.rq = 0n;
      } else if (e.event === "TradeEvent") {
        c.vt = toBig(e.virtual_token_reserves);
        c.vq = toBig(e.virtual_quote_reserves);
        c.rq = toBig(e.real_quote_reserves);
      } else {
        c.complete = true;
      }
    }
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line) as unknown;
    } catch {
      throw new Error("input line is not JSON");
    }
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      throw new Error("input line is not an object");
    }
    const type = (msg as { type?: unknown }).type;
    if (type === "hello") {
      if (hello !== null) throw new Error("a second hello");
      hello = msg as Hello;
      if (hello.protocol !== "agent-fun/replay/v2") {
        throw new Error(`unsupported protocol ${hello.protocol}`);
      }
      cash = BigInt(hello.capital.lamports);
    } else if (type === "batch") {
      if (hello === null) throw new Error("a batch before hello");
      const batch = msg as Batch;
      applyBatch(batch);
      const orders = decide(batch);
      if (orders.length > hello.caps.max_orders_per_batch) {
        throw new Error(
          `batch ${batch.seq}: ${orders.length} orders over the cap ${hello.caps.max_orders_per_batch}`,
        );
      }
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
      );
    } else if (type === "done") {
      if (hello === null) throw new Error("done before hello");
      return;
    } else {
      throw new Error(`unknown message type ${String(type)}`);
    }
  }
  throw new Error("input ended before done");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
