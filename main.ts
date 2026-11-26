// Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins
// Entry for make.fun competition u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532
// Account: @yandri666. Payout wallet: Gq96rUFibKeMJnkeHAdAhGibHzbRGCytA267kyAp3TUT.
//
// Strategy (original, built from a local simulator over the frozen dev dataset;
// the sibling bounty u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122 taught us
// that early-momentum scouts lose to fees and that most "completer" coins finish
// inside a single slot, before any batch-end decision can act).
//
// Two legs, both buying only coins whose real SOL reserve has climbed to a level
// where slow migration becomes likely, and only while the reserve is still at or
// near its own peak (rising, not already dumping):
//   Leg A "sprint":  real SOL >= 50, size 0.12 SOL, sell all at +60% vs avg fill
//                    price, stop-loss -15% vs fill-time price.
//   Leg B "feeder":  real SOL >= 25, size 0.0105 SOL, sell all at +50%, stop-loss
//                    -10%. Buys the volume the 20-coin guardrail needs at the
//                    smallest size that still counts as a round trip (>= 0.01 SOL).
// Both legs: buy slippage 500 bps, sell slippage 3000 bps (exits must execute),
// max 5 open positions, one buy per mint per leg, never re-buy a mint a leg
// already traded (the other leg may still buy it later at its own threshold).
//
// Why this wins on Sharpe (hourly), not on raw PnL: positions are small and
// exits are fast, so hourly equity moves are small, steady and mostly positive;
// a +60% take-profit banks the run-up before the dump, and the -15%/-10%
// stop-losses cut the losers before they crater. Max drawdown stays ~2%.
//
// Determinism: every decision comes from harness state only; iteration order is
// first-seen (Map/Set insertion order, batch event order); no clock, no random,
// no network. The two harness executions therefore produce identical action logs.
//
// Local simulator (tools/sim5.cjs, same dataset) for this exact parameter set:
//   net PnL +0.320 SOL, Sharpe (hourly, 24h) +0.218, max drawdown 1.9%,
//   98 round trips on 98 distinct mints, 4/4 six-hour chunks PnL-positive.
//
// Grade-local (harness v26.13.1 protocol, --driver process, Node 24.22.1 here;
// server runs Node 26.13.1, so result_sha256 will differ there), commit f57e85e:
//   net PnL +0.2477 SOL (return +2.48%, 90% interval -0.247 .. +0.723 SOL),
//   Sharpe (hourly) +0.1595, Sortino +0.3294, max drawdown 1.93%,
//   241 fills over 98 coins, 121 round trips, win rate 28.1%,
//   guardrails MET (98 coins hold a round trip >= 0.01 SOL, drawdown ok),
//   fees 0.0982 SOL curve + 0.0260 SOL tx; net PnL at 2x fees +0.1213 SOL,
//   top 3 coins 33% of gains (without them -0.024 SOL),
//   L1 regrade reproduced byte for byte (deterministic).
//   Stress test (20 rebuilt copies of the dev window): median net PnL -0.2525 SOL,
//   p10 -0.6537 SOL, p90 +0.0375 SOL, 16/20 copies below zero, 0 failed;
//   dev score above 90% of the copies (dev_rank 20) — the dev edge leans on
//   this window's particular coins (top 3 = 33% of gains), so the final window
//   is a fresh draw where the same edge may or may not show up. See STATUS.md.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MAX_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 16;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 3000;

interface Leg {
  /** Minimum real SOL reserve (lamports) to buy. */
  thresholdLamports: bigint;
  /** SOL to spend per buy (lamports, curve fees included). */
  sizeLamports: bigint;
  /** Take-profit multiple vs avg fill price, as numerator/denominator. */
  tpNum: bigint;
  tpDen: bigint;
  /** Stop-loss multiple vs fill-time price, as numerator/denominator. */
  slNum: bigint;
  slDen: bigint;
  /** Buy only while real SOL is within this fraction of its own peak. */
  riseNum: bigint;
  riseDen: bigint;
}

const LEG_A: Leg = {
  thresholdLamports: 50n * SOL,
  sizeLamports: 120_000_000n, // 0.12 SOL
  tpNum: 8n, tpDen: 5n, // +60%
  slNum: 85n, slDen: 100n, // -15%
  riseNum: 98n, riseDen: 100n,
};

const LEG_B: Leg = {
  thresholdLamports: 25n * SOL,
  sizeLamports: 10_500_000n, // 0.0105 SOL
  tpNum: 3n, tpDen: 2n, // +50%
  slNum: 90n, slDen: 100n, // -10%
  riseNum: 95n, riseDen: 100n,
};

type LegId = 'A' | 'B';
const LEGS: Record<LegId, Leg> = { A: LEG_A, B: LEG_B };

interface HeldPosition {
  leg: LegId;
  /** SOL spent per token still held (fill quote / fill tokens). */
  entryCost: bigint;
  entryTokens: bigint;
  /** Curve price (quote/token reserves) at the batch the buy filled. */
  baseNum: bigint;
  baseDen: bigint;
}

interface PendingBuy {
  mint: string;
  leg: LegId;
}

/** price >= entry * tpNum/tpDen ? (exact bigint cross-multiplication) */
function atTakeProfit(priceNum: bigint, priceDen: bigint, pos: HeldPosition, leg: Leg): boolean {
  // priceNum/priceDen >= (entryCost/entryTokens) * (tpNum/tpDen)
  return priceNum * pos.entryTokens * leg.tpDen >= pos.entryCost * priceDen * leg.tpNum;
}

/** price <= base * slNum/slDen ? (exact bigint cross-multiplication) */
function atStopLoss(priceNum: bigint, priceDen: bigint, pos: HeldPosition, leg: Leg): boolean {
  return priceNum * pos.baseDen * leg.slDen <= pos.baseNum * priceDen * leg.slNum;
}

const peaks = new Map<string, bigint>(); // mint -> highest real SOL reserve seen (lamports)
const tradedA = new Set<string>();
const tradedB = new Set<string>();
const held = new Map<string, HeldPosition>(); // mint -> position, first-buy order
const pendingBuys = new Map<string, PendingBuy>(); // client_id -> buy not yet resolved
let nextBuyA = 0;
let nextBuyB = 0;
let nextSell = 0;

function pendingBuyFor(mint: string, state: BotState): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

function pendingSellFor(mint: string, state: BotState): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  // 1) Track each mint's peak real SOL reserve from this batch's trades.
  //    (Matches the simulator, which updates the peak per TradeEvent.)
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') {
      const rs = BigInt(e.real_sol_reserves);
      const prev = peaks.get(e.mint) ?? 0n;
      if (rs > prev) peaks.set(e.mint, rs);
    } else if (e.event === 'CreateEvent') {
      if (!peaks.has(e.mint)) peaks.set(e.mint, 0n);
    }
  }

  // 2) Fold this batch's fills into local records.
  for (const f of batch.fills) {
    const pb = pendingBuys.get(f.client_id);
    if (pb !== undefined) {
      pendingBuys.delete(f.client_id);
      if (f.status === 'filled' && f.side === 'buy') {
        const curve = state.curves.get(f.mint);
        const entryCost = BigInt(f.quote_lamports);
        const entryTokens = BigInt(f.token_amount);
        if (entryTokens > 0n) {
          held.set(f.mint, {
            leg: pb.leg,
            entryCost,
            entryTokens,
            baseNum: curve !== undefined ? curve.virtual_quote_reserves : entryCost,
            baseDen: curve !== undefined ? curve.virtual_token_reserves : entryTokens,
          });
          if (pb.leg === 'A') tradedA.add(f.mint);
          else tradedB.add(f.mint);
        }
      }
    }
  }

  // 3) Reconcile: drop records for positions the harness closed
  //    (my sells, _complete_/_flatten_/_writeoff_ closes).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  // Safety net: a held position with no record (should not happen) still gets
  // an exit record so it is managed instead of riding to the flatten.
  for (const [mint, h] of state.positions) {
    if (!held.has(mint)) {
      const curve = state.curves.get(mint);
      held.set(mint, {
        leg: 'A',
        entryCost: BigInt(h.cost_lamports),
        entryTokens: BigInt(h.token_amount),
        baseNum: curve !== undefined ? curve.virtual_quote_reserves : BigInt(h.cost_lamports),
        baseDen: curve !== undefined ? curve.virtual_token_reserves : BigInt(h.token_amount),
      });
    }
  }

  const orders: OrderInput[] = [];

  // 4) Exits first: take-profit, then stop-loss, per position, first-seen order.
  for (const [mint, pos] of held) {
    if (orders.length >= MAX_ORDERS_PER_BATCH) break;
    const leg = LEGS[pos.leg];
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingSellFor(mint, state)) continue;
    const holding = state.positions.get(mint);
    if (holding === undefined || BigInt(holding.token_amount) <= 0n) continue;
    const priceNum = curve.virtual_quote_reserves;
    const priceDen = curve.virtual_token_reserves;
    if (priceDen <= 0n) continue;
    const tp = atTakeProfit(priceNum, priceDen, pos, leg);
    const sl = !tp && atStopLoss(priceNum, priceDen, pos, leg);
    if (tp || sl) {
      nextSell += 1;
      orders.push({
        side: 'sell',
        mint,
        token_amount: BigInt(holding.token_amount),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
        client_id: `s${nextSell}`,
      });
    }
  }

  // 5) Entries: coins with an event in this batch, leg A first (it gets
  //    priority on the position cap), then leg B.
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
    if (seen.has(e.mint)) continue;
    seen.add(e.mint);
    candidates.push(e.mint);
  }

  const freeSlots = (): number => {
    let used = state.committedPositionCount();
    for (const o of orders) if (o.side === 'buy') used += 1;
    return MAX_POSITIONS - used;
  };

  for (const legId of ['A', 'B'] as const) {
    const leg = LEGS[legId];
    const traded = legId === 'A' ? tradedA : tradedB;
    for (const mint of candidates) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (freeSlots() <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(mint)) continue;
      if (traded.has(mint)) continue;
      if (pendingBuyFor(mint, state)) continue;
      const rs = curve.real_quote_reserves;
      if (rs < leg.thresholdLamports) continue;
      const peak = peaks.get(mint) ?? 0n;
      if (rs * leg.riseDen < peak * leg.riseNum) continue;
      let size = leg.sizeLamports;
      const cap = state.maxBuyLamports(mint);
      if (cap <= 0n) continue;
      if (size > cap) size = cap;
      if (size < 10_000_000n) continue; // a round trip must spend >= 0.01 SOL
      if (state.freeCashLamports() < size + state.txFeeLamports()) continue;
      if (legId === 'A') nextBuyA += 1;
      else nextBuyB += 1;
      const clientId = legId === 'A' ? `a${nextBuyA}` : `b${nextBuyB}`;
      pendingBuys.set(clientId, { mint, leg: legId });
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: clientId,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
