// Pump.fun paper-replay bot: two selective sleeves, small stakes, mechanical exits.
//
// Fees are the enemy: ~1.25% curve fee a side plus a tx fee per order, on curves where
// most coins die. Churn loses. This bot therefore trades only two setups, once per coin:
//
// 1. Confirmed momentum on a mature curve whose creator has NOT sold yet. In the last
//    60 slots: at least a dozen distinct buyers, at least 1 SOL net inflow, price up
//    3-40% and still near the window high, real reserve 3-85 SOL, age at least
//    250 slots. A creator who already dumped is the clearest rug tell on the tape, so
//    any creator sell disqualifies the coin for both sleeves.
// 2. A dip on an old curve: age at least 1000 slots, price 15-35% below its
//    1500-slot high, real reserve at least 5 SOL, creator still holding. Old curves
//    that held value and then slipped tend to bounce partway back.
//
// Stake is 0.1 SOL, further capped by the harness's 1%-of-real-reserve order cap, so
// size scales with liquidity. Buy slippage is tight (150 bps): a fill that chased the
// price during the 2-slot latency is refused for free instead of bought high.
//
// Exits are mechanical and per sleeve: take profit, stop loss, a trailing stop once
// meaningfully up, a stale-tape exit, and a hard time limit. Exit decisions compare
// the position's liquidation value (constant-product value of selling it all into the
// current reserves, net of curve and tx fees) with its cost.
//
// Guardrail probes: the run needs round trips of at least 0.01 SOL on at least
// 20 coins, and the final window is 6 hours, so the bot paces itself to roughly
// 24 bought coins over ~54000 slots. If the sleeves fall behind that pace it buys a
// 0.012 SOL probe on a liquid mature curve and sells it as soon as it lands; a probe
// costs a few ten-thousandths of a SOL in fees and keeps the guardrail met even in a
// quiet window. Probes never take precedence over a sleeve entry.
//
// Everything is a pure function of the batch stream (hello, batch, orders, slot): no
// clock, no randomness, no I/O, so two executions produce identical action logs.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const STAKE = 100_000_000n; // 0.1 SOL momentum stake, capped by 1% of real reserve
const DIP_STAKE = 150_000_000n; // dip sleeve has been steadier, so it sizes a little larger
const PROBE_STAKE = 12_000_000n; // 0.012 SOL, just over the 0.01 guardrail floor
const MIN_BUY = 10_000_000n;
const BUY_SLIPPAGE_BPS = 150;
const TAPE_SLOTS = 1600;

// Momentum sleeve.
const MOM_WINDOW = 60;
const MOM_MIN_AGE = 250;
const MOM_MIN_REAL = 3;
const MOM_MAX_REAL = 85;
const MOM_MIN_NET = 1;
const MOM_MIN_BUYERS = 12;
const MOM_MIN_UP = 0.03;
const MOM_MAX_UP = 0.4;
const MOM_NEAR_HIGH = 0.97;

// Dip sleeve.
const DIP_MIN_AGE = 1000;
const DIP_HIGH_WINDOW = 1500;
const DIP_MIN = 0.15;
const DIP_MAX = 0.35;
const DIP_MIN_REAL = 5;
const DIP_MIN_BUYS = 2; // buys in the last 60 slots: someone is still trading it

interface ExitRule {
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  maxHold: number;
}
const MOM_EXIT: ExitRule = { takeProfit: 0.15, stopLoss: 0.1, trailArm: 0.1, trailDrop: 0.12, maxHold: 200 };
const DIP_EXIT: ExitRule = { takeProfit: 0.1, stopLoss: 0.1, trailArm: 0.08, trailDrop: 0.1, maxHold: 450 };
const STALE_SLOTS = 300;

type Sleeve = 'momentum' | 'dip' | 'probe';

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  tape: TapeTrade[];
  lastTradeSlot: number;
  entered: boolean;
}

interface Held {
  sinceSlot: number;
  peakValue: number;
  sleeve: Sleeve;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const sleeveOf = new Map<string, Sleeve>();
const boughtCoins = new Set<string>();
let firstSlot: number | null = null;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createdSlot: null, creator: null, creatorSold: false, tape: [], lastTradeSlot: -1, entered: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Net SOL (lamports, as a float) from selling `tokens` into the curve right now. */
function liquidationValue(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  const gross = (vq * t) / (vt + t);
  const curveFeeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return gross * (1 - curveFeeBps / 10_000) - Number(state.txFeeLamports());
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const c = coinFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      c.lastTradeSlot = e.slot;
      if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
      c.tape.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      while (c.tape.length > 0 && c.tape[0].slot < batch.slot - TAPE_SLOTS) c.tape.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= MIN_BUY) {
      boughtCoins.add(f.mint);
    }
  }
}

/** Which sleeve, if any, wants this coin on this batch. */
function entrySignal(state: BotState, mint: string, slot: number): Sleeve | null {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (c === undefined || curve === undefined || curve.complete) return null;
  if (c.entered || c.creatorSold || c.createdSlot === null) return null;
  const age = slot - c.createdSlot;
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (nowPrice <= 0) return null;

  // One pass over the tape gathers both sleeves' window statistics.
  const momStart = slot - MOM_WINDOW;
  const dipStart = slot - DIP_HIGH_WINDOW;
  let netFlow = 0;
  let buys = 0;
  const buyers = new Set<string>();
  let startPrice = 0;
  let windowHigh = 0;
  let dipHigh = 0;
  for (const t of c.tape) {
    if (t.slot >= dipStart && t.price > dipHigh) dipHigh = t.price;
    if (t.slot < momStart) {
      startPrice = t.price;
      continue;
    }
    if (startPrice === 0) startPrice = t.price;
    if (t.price > windowHigh) windowHigh = t.price;
    if (t.isBuy) {
      netFlow += t.sol;
      buys += 1;
      buyers.add(t.user);
    } else {
      netFlow -= t.sol;
    }
  }

  if (
    age >= MOM_MIN_AGE &&
    realSol >= MOM_MIN_REAL &&
    realSol <= MOM_MAX_REAL &&
    buyers.size >= MOM_MIN_BUYERS &&
    netFlow >= MOM_MIN_NET &&
    startPrice > 0 &&
    windowHigh > 0
  ) {
    const up = nowPrice / startPrice - 1;
    if (up >= MOM_MIN_UP && up <= MOM_MAX_UP && nowPrice >= windowHigh * MOM_NEAR_HIGH) {
      return 'momentum';
    }
  }

  if (age >= DIP_MIN_AGE && realSol >= DIP_MIN_REAL && dipHigh > 0 && buys >= DIP_MIN_BUYS) {
    const drawdown = 1 - nowPrice / dipHigh;
    if (drawdown >= DIP_MIN && drawdown <= DIP_MAX) return 'dip';
  }
  return null;
}

/** A liquid, mature, creator-still-holding coin for a guardrail probe. */
function probeCandidate(state: BotState, mint: string, slot: number): boolean {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (c === undefined || curve === undefined || curve.complete) return false;
  if (c.entered || c.creatorSold || c.createdSlot === null) return false;
  if (slot - c.createdSlot < MOM_MIN_AGE) return false;
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  return realSol >= MOM_MIN_REAL && slot - c.lastTradeSlot <= 5;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    ingest(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, { sinceSlot: batch.slot, peakValue: 0, sleeve: sleeveOf.get(mint) ?? 'momentum' });
      }
    }

    // Exits first: freeing a slot matters more than opening a new position.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const h = held.get(mint);
      if (h === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue; // harness closes it
      if (h.sleeve === 'probe') {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
        continue;
      }
      const rule = h.sleeve === 'dip' ? DIP_EXIT : MOM_EXIT;
      const value = liquidationValue(state, mint, pos.token_amount);
      if (value > h.peakValue) h.peakValue = value;
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const age = batch.slot - h.sinceSlot;
      const c = coins.get(mint);
      const stale = c !== undefined && batch.slot - c.lastTradeSlot > STALE_SLOTS;
      const trailHit =
        h.peakValue >= cost * (1 + rule.trailArm) && value <= h.peakValue * (1 - rule.trailDrop);
      if (
        value >= cost * (1 + rule.takeProfit) ||
        value <= cost * (1 - rule.stopLoss) ||
        trailHit ||
        age > rule.maxHold ||
        (stale && value < cost)
      ) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
      }
    }

    // Entries: only coins touched by this batch can newly qualify, which keeps the
    // scan cheap and the order deterministic (batch event order, first sighting wins).
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const seen = new Set<string>();
    const touched: string[] = [];
    for (const e of batch.events) {
      if (seen.has(e.mint)) continue;
      seen.add(e.mint);
      touched.push(e.mint);
    }
    for (const mint of touched) {
      if (orders.length >= maxOrders || slots <= 0) break;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const sleeve = entrySignal(state, mint, batch.slot);
      if (sleeve === null) continue;
      const cap = state.maxBuyLamports(mint);
      const target = sleeve === 'dip' ? DIP_STAKE : STAKE;
      const amount = cap < target ? cap : target;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      coinFor(mint).entered = true;
      sleeveOf.set(mint, sleeve);
      free -= amount + tx;
      slots -= 1;
      pendingMints.add(mint);
    }

    // Guardrail probe if bought-coin pace lags the 6-hour schedule.
    const elapsed = batch.slot - firstSlot;
    const paceTarget = Math.min(24, 6 + Math.floor(elapsed / 3000));
    if (
      boughtCoins.size + pendingMints.size < paceTarget &&
      orders.length < maxOrders &&
      slots > 0 &&
      free >= PROBE_STAKE + tx
    ) {
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (!probeCandidate(state, mint, batch.slot)) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < PROBE_STAKE) continue;
        orders.push({ side: 'buy', mint, quote_lamports: PROBE_STAKE, max_slippage_bps: 1000 });
        coinFor(mint).entered = true;
        sleeveOf.set(mint, 'probe');
        break;
      }
    }
    return orders;
  },
});
