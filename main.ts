// Flow-confirmed momentum bot for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Protocol shape: the harness sends one hello line, then one batch per slot; this bot answers
// each batch with the orders it decided on that slot. Orders fill two slots later, so every
// decision below is made on reserves that are already slightly stale: entries therefore demand
// confirmed flow (many distinct buyers, the creator still holding a real buy, fresh buy volume
// in a short slot window) instead of chasing the first print of a new coin.
//
// Two sleeves share one exit discipline:
//  - Quality sleeve: rare, larger orders on coins that already proved demand (real reserve
//    8..60 SOL, 20+ distinct buyers, creator bought >= 0.55 SOL and has not sold, buy flow
//    still arriving). Stake is capped by the 1%-of-real-reserve order cap.
//  - Pace sleeve: tiny orders (just above the 0.01 SOL round-trip guardrail) on medium coins,
//    only while the entry pace is behind the rate needed to clear the 20-coin guardrail in a
//    six-hour window. It exists for the guardrail, not for profit, so its stake stays minimal.
//
// Exits are value-based: take profit, stop loss, a trailing give-back once a position has
// moved, a creator-sell exit, a stale-coin exit and a hard max hold in slots. A sell order
// that comes back rejected or failed is retried on a later batch with wider slippage.
// The bot is deterministic: no clock, no randomness, no environment, no network.
//
// v4 evolution note: measured dev replays showed the v1 exit discipline (take profit 1.35,
// stop loss 0.875, trailing arm 1.18) is the edge; looser exits and pyramiding both lost.
// So v4 keeps every v1 gate and exit exactly, and only scales three sizing constants:
// quality stake 0.25 -> 0.35 SOL, max open quality positions 4 -> 5, pace stake
// 0.0125 -> 0.02 SOL. Nothing else changes.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// --- v4 sizing constants (the only changes from v1) ---
const QUALITY_STAKE_SOL = 0.35;
const MAX_OPEN_POSITIONS = 5;
const PACE_STAKE_SOL = 0.02;

const P = {
  // quality entry gates
  minAgeSlots: 40,
  maxAgeSlots: 2500,
  minRealSol: 8,
  maxRealSol: 60,
  minBuyers: 20,
  minTrades: 14,
  minBuyRatio: 0.55,
  flowWindowSlots: 90,
  minWindowBuySol: 1.2,
  maxWindowSellRatio: 0.3,
  minGrowthSol: 0.8,
  maxGrowthRatio: 3.2,
  minCreatorBuySol: 0.55,
  stakeSol: QUALITY_STAKE_SOL,
  capFactor: 0.0097, // stay just under the 1% of real reserve order cap
  entryCooldownSlots: 60,
  maxOpen: MAX_OPEN_POSITIONS,
  // exits (value / cost ratios, fees already inside cost)
  takeProfit: 1.35,
  stopLoss: 0.875,
  trailArm: 1.18,
  trailDrop: 0.18,
  maxHoldSlots: 2600,
  staleSlots: 700,
  // pace sleeve
  paceTarget: 38, // entries wanted per paceWindowSlots
  paceWindowSlots: 100_000, // roughly six hours of slots
  fillerStakeSol: PACE_STAKE_SOL,
  fillerCooldownSlots: 120,
  fillerMinBuyers: 13,
  fillerMinRealSol: 3,
  fillerMaxRealSol: 45,
  fillerMinCreatorBuySol: 0.45,
  fillerMinBuyRatio: 0.58,
  fillerMinWindowBuySol: 0.6,
  fillerTakeProfit: 1.15,
  fillerStopLoss: 0.92,
  // order protection
  buySlippageBps: 900,
  sellSlippageBps: 2500,
  maxEntries: 220,
};

interface CoinInfo {
  createdSlot: number;
  creator: string;
  buyers: Set<string>;
  trades: number;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  creatorSellSlot: number;
  lastTradeSlot: number;
  flow: { slot: number; buy: number; sell: number }[];
  reserveSnaps: { slot: number; real: number }[];
}

interface PositionInfo {
  decidedSlot: number;
  peakRatio: number;
  sellSent: boolean;
  sellRetries: number;
  filler: boolean;
}

const coins = new Map<string, CoinInfo>();
const entered = new Set<string>();
const positionInfo = new Map<string, PositionInfo>();
let firstSlot = -1;
let lastEntrySlot = -1_000_000_000;
let lastFillerSlot = -1_000_000_000;
let entries = 0;

function newCoin(createdSlot: number, creator: string): CoinInfo {
  return {
    createdSlot,
    creator,
    buyers: new Set(),
    trades: 0,
    buySol: 0,
    sellSol: 0,
    creatorBuySol: 0,
    creatorSold: false,
    creatorSellSlot: -1,
    lastTradeSlot: createdSlot,
    flow: [],
    reserveSnaps: [],
  };
}

function windowFlow(coin: CoinInfo, slot: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (const f of coin.flow) {
    if (f.slot > slot - P.flowWindowSlots) {
      buy += f.buy;
      sell += f.sell;
    }
  }
  return { buy, sell };
}

// The v1 exit discipline, named once so both sleeves share it verbatim: take profit,
// stop loss, trailing give-back after the arm level, hard max hold, stale coin, and
// a creator sell that landed after entry. Returns true when the position should close.
function shouldExit(args: {
  ratio: number;
  peakRatio: number;
  filler: boolean;
  slot: number;
  decidedSlot: number;
  lastTradeSlot: number | null;
  creatorSellSlot: number | null;
}): boolean {
  const takeProfit = args.filler ? P.fillerTakeProfit : P.takeProfit;
  const stopLoss = args.filler ? P.fillerStopLoss : P.stopLoss;
  if (args.ratio >= takeProfit) return true;
  if (args.ratio <= stopLoss) return true;
  if (args.peakRatio >= P.trailArm && args.ratio <= args.peakRatio - P.trailDrop) return true;
  if (args.slot - args.decidedSlot >= P.maxHoldSlots) return true;
  if (args.lastTradeSlot !== null && args.slot - args.lastTradeSlot >= P.staleSlots && args.ratio < 1.02) return true;
  if (args.creatorSellSlot !== null && args.creatorSellSlot > args.decidedSlot) return true;
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;

  // A refused order must not wedge a position: clear the sell flag so the exit retries,
  // and let a refused buy be reconsidered on a later batch.
  for (const fill of batch.fills) {
    if (fill.side === 'sell' && fill.status !== 'filled') {
      const info = positionInfo.get(fill.mint);
      if (info) {
        info.sellSent = false;
        info.sellRetries += 1;
      }
    }
    if (fill.side === 'buy' && fill.status !== 'filled') entered.delete(fill.mint);
  }

  const touched = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      coins.set(event.mint, newCoin(event.slot, event.creator));
    } else if (event.event === 'TradeEvent') {
      let coin = coins.get(event.mint);
      if (!coin) {
        coin = newCoin(event.slot, event.creator);
        coins.set(event.mint, coin);
      }
      const sol = Number(BigInt(event.quote_amount)) / 1e9;
      coin.trades += 1;
      coin.lastTradeSlot = event.slot;
      if (event.is_buy) {
        coin.buySol += sol;
        coin.buyers.add(event.user);
        if (event.user === coin.creator) coin.creatorBuySol += sol;
        coin.flow.push({ slot: event.slot, buy: sol, sell: 0 });
      } else {
        coin.sellSol += sol;
        coin.flow.push({ slot: event.slot, buy: 0, sell: sol });
        if (event.user === coin.creator && !coin.creatorSold) {
          coin.creatorSold = true;
          coin.creatorSellSlot = event.slot;
        }
      }
      coin.reserveSnaps.push({ slot: event.slot, real: Number(BigInt(event.real_quote_reserves)) / 1e9 });
      touched.add(event.mint);
    }
  }

  const orders: OrderInput[] = [];

  // ---- exits first: freeing a slot matters more than opening a new position
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let info = positionInfo.get(mint);
    if (!info) {
      info = { decidedSlot: slot, peakRatio: 1, sellSent: false, sellRetries: 0, filler: false };
      positionInfo.set(mint, info);
    }
    if (info.sellSent) continue;
    const tokens = Number(holding.token_amount);
    const cost = Number(holding.cost_lamports);
    if (tokens <= 0 || cost <= 0) continue;
    // Estimated sell proceeds at current reserves, after curve fees and the tx fee.
    const proceeds =
      ((tokens * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + tokens)) * 0.9875 -
      105_000;
    const ratio = proceeds / cost;
    if (ratio > info.peakRatio) info.peakRatio = ratio;
    const coin = coins.get(mint);
    const exit = shouldExit({
      ratio,
      peakRatio: info.peakRatio,
      filler: info.filler,
      slot,
      decidedSlot: info.decidedSlot,
      lastTradeSlot: coin ? coin.lastTradeSlot : null,
      creatorSellSlot: coin ? coin.creatorSellSlot : null,
    });
    if (exit) {
      info.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: info.sellRetries > 0 ? 10_000 : P.sellSlippageBps,
      });
    }
  }
  for (const mint of [...positionInfo.keys()]) {
    if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
      positionInfo.delete(mint);
    }
  }

  // ---- quality entries: best confirmed-flow coin touched this slot, pace-governed
  if (entries < P.maxEntries && slot - lastEntrySlot >= P.entryCooldownSlots && state.committedPositionCount() < P.maxOpen) {
    let best: { mint: string; score: number; stake: number } | null = null;
    for (const mint of touched) {
      if (entered.has(mint) || state.positions.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete || coin.creatorSold) continue;
      const age = slot - coin.createdSlot;
      if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
      if (coin.buyers.size < P.minBuyers || coin.trades < P.minTrades) continue;
      if (coin.creatorBuySol < P.minCreatorBuySol) continue;
      const real = Number(curve.real_quote_reserves) / 1e9;
      if (real < P.minRealSol || real > P.maxRealSol) continue;
      const total = coin.buySol + coin.sellSol;
      if (total <= 0 || coin.buySol / total < P.minBuyRatio) continue;
      const flow = windowFlow(coin, slot);
      if (flow.buy < P.minWindowBuySol) continue;
      if (flow.sell / Math.max(1e-9, flow.buy + flow.sell) > P.maxWindowSellRatio) continue;
      let pastReal: number | null = null;
      for (let i = coin.reserveSnaps.length - 1; i >= 0; i--) {
        if (coin.reserveSnaps[i].slot <= slot - P.flowWindowSlots) {
          pastReal = coin.reserveSnaps[i].real;
          break;
        }
      }
      if (pastReal === null) pastReal = coin.reserveSnaps.length > 0 ? coin.reserveSnaps[0].real : 0;
      const growth = real - pastReal;
      if (growth < P.minGrowthSol) continue;
      if (pastReal > 0.3 && real / pastReal > P.maxGrowthRatio) continue;
      const stake = Math.min(P.stakeSol, real * P.capFactor);
      if (stake < 0.012) continue;
      const score = flow.buy - flow.sell * 1.5 + Math.min(2, growth) * 0.4 + Math.min(40, coin.buyers.size) * 0.02;
      if (!best || score > best.score) best = { mint, score, stake };
    }
    if (best) {
      const lamports = BigInt(Math.floor(best.stake * 1e9));
      if (state.freeCashLamports() > lamports + 200_000n) {
        orders.push({ side: 'buy', mint: best.mint, quote_lamports: lamports, max_slippage_bps: P.buySlippageBps });
        entered.add(best.mint);
        positionInfo.set(best.mint, { decidedSlot: slot, peakRatio: 1, sellSent: false, sellRetries: 0, filler: false });
        lastEntrySlot = slot;
        entries += 1;
      }
    }
  }

  // ---- pace sleeve: only while behind the distinct-coin pace a six-hour window needs
  const elapsed = slot - firstSlot;
  const desired = P.paceTarget * Math.min(1, elapsed / P.paceWindowSlots);
  if (
    entries < desired &&
    elapsed > 3000 &&
    slot - lastFillerSlot >= P.fillerCooldownSlots &&
    slot - lastEntrySlot >= 30 &&
    state.committedPositionCount() < 4 &&
    entries < P.maxEntries
  ) {
    // Far behind pace, the guardrail matters more than filler quality: relax the gates.
    const behind = desired > 4 && entries < desired * 0.62;
    const fillerMinBuyers = behind ? 8 : P.fillerMinBuyers;
    const fillerMinCreatorBuy = behind ? 0.15 : P.fillerMinCreatorBuySol;
    const fillerMinBuyRatio = behind ? 0.55 : P.fillerMinBuyRatio;
    const fillerMinWindowBuy = behind ? 0.4 : P.fillerMinWindowBuySol;
    let best: { mint: string; score: number; stake: number } | null = null;
    for (const mint of touched) {
      if (entered.has(mint) || state.positions.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete || coin.creatorSold) continue;
      const age = slot - coin.createdSlot;
      if (age < 20 || age > P.maxAgeSlots) continue;
      if (coin.buyers.size < fillerMinBuyers || coin.creatorBuySol < fillerMinCreatorBuy) continue;
      const real = Number(curve.real_quote_reserves) / 1e9;
      if (real < P.fillerMinRealSol || real > P.fillerMaxRealSol) continue;
      const total = coin.buySol + coin.sellSol;
      if (total <= 0 || coin.buySol / total < fillerMinBuyRatio) continue;
      const flow = windowFlow(coin, slot);
      if (flow.buy < fillerMinWindowBuy || flow.sell > flow.buy * 0.8) continue;
      const stake = Math.min(P.fillerStakeSol, real * P.capFactor);
      if (stake < 0.011) continue;
      const score = flow.buy - flow.sell + Math.min(30, coin.buyers.size) * 0.03;
      if (!best || score > best.score) best = { mint, score, stake };
    }
    if (best) {
      const lamports = BigInt(Math.floor(best.stake * 1e9));
      if (state.freeCashLamports() > lamports + 200_000n) {
        orders.push({ side: 'buy', mint: best.mint, quote_lamports: lamports, max_slippage_bps: P.buySlippageBps });
        entered.add(best.mint);
        positionInfo.set(best.mint, { decidedSlot: slot, peakRatio: 1, sellSent: false, sellRetries: 0, filler: true });
        lastFillerSlot = slot;
        entries += 1;
      }
    }
  }

  return orders.slice(0, 16);
}

await runBot({
  onHello() {
    // hello received: capital, caps and fees are read from state when sizing orders.
  },
  onBatch,
});
