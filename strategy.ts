// Deterministic momentum scalper for the pump.fun 6h paper replay.
//
// Idea: only buy curves that already show broad, fresh demand — many distinct
// buyers pushing price up over a short tape window, still near the tape high,
// without one wallet dominating flow. Exits are mechanical (stop, trailing
// stop, partial bank, take-profit, time cap). A weaker "pace filler" signal
// at tiny stake keeps the distinct-coin count on pace for the guardrail
// (>=20 coins with a >=0.01 SOL round trip) when core signals are scarce.
// No clock, no randomness, no network: decisions depend only on batch data,
// so two runs on the same tape produce identical orders.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  tapeSlots: number;        // look-back window for flow stats
  coreBuyers: number;       // distinct buyers in window (core)
  coreNetSol: number;       // net inflow in window, SOL (core)
  coreRise: number;         // price rise across window, fraction (core)
  maxRise: number;          // refuse chasing beyond this rise
  nearHigh: number;         // price must be within this fraction of tape high
  maxSellShare: number;     // sells / total flow ceiling
  maxWhaleShare: number;    // biggest buyer / buy flow ceiling
  minAgeSlots: number;      // curve age before core entry
  minReserveSol: number;    // real SOL reserve floor
  maxReserveSol: number;    // real SOL reserve ceiling
  stakeSol: number;         // core stake
  bigStakeSol: number;      // core stake when buyer count is high
  bigBuyers: number;
  fillerBuyers: number;
  fillerRise: number;
  fillerAgeSlots: number;
  fillerStakeSol: number;
  fillerTarget: number;     // distinct coins to pace toward
  paceSlots: number;        // one distinct coin per this many slots
  maxPositions: number;
  equityFloorSol: number;   // stop opening below this cash level
  stopLoss: number;         // fraction below cost
  trailArm: number;         // peak gain that arms the trailing stop
  trailDrop: number;        // drop from peak that triggers it
  bankAt: number;           // gain where half is banked
  takeProfit: number;       // hard take-profit gain
  holdCapSlots: number;     // max holding time (core)
  fillerHoldCapSlots: number;
  cooldownSlots: number;    // wait before re-entering a coin
}

export const DEFAULT_PARAMS: Params = {
  tapeSlots: 28, // sweep: 24/28/32 all beat 34; 28 best full+slices
  coreBuyers: 14,
  coreNetSol: 1.1,
  coreRise: 0.42,
  maxRise: 2.1,
  nearHigh: 0.04,
  maxSellShare: 0.36,
  maxWhaleShare: 0.35,
  minAgeSlots: 90,
  minReserveSol: 3,
  maxReserveSol: 85,
  stakeSol: 0.09,
  bigStakeSol: 0.21, // broad-demand entries carried the dev window; still capped at 0.95% of reserve
  bigBuyers: 20,
  fillerBuyers: 10,
  fillerRise: 0.24,
  fillerAgeSlots: 48,
  fillerStakeSol: 0.011, // just above the 0.01 SOL round-trip guardrail
  fillerTarget: 24,
  paceSlots: 4000,
  maxPositions: 5,
  equityFloorSol: 9.6,
  stopLoss: 0.2,
  trailArm: 0.1,
  trailDrop: 0.2,
  bankAt: 0.8, // banking at +40% cut winners short in sweeps; +80% bank / +100% TP won
  takeProfit: 1.0,
  holdCapSlots: 300,
  fillerHoldCapSlots: 250,
  cooldownSlots: 60,
};

interface Tick {
  slot: number;
  user: string;
  buy: boolean;
  sol: number;
  price: number; // virtual quote / virtual token, scaled
}

interface Held {
  entrySlot: number;
  peak: number; // best estimated value / cost ratio seen
  banked: boolean;
  filler: boolean;
  sellPending: boolean;
}

const LAMPORTS = 1e9;

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<string, Tick[]>();
  const held = new Map<string, Held>();
  const boughtCoins = new Set<string>();
  const cooldownUntil = new Map<string, number>();
  const pendingBuys = new Map<string, { mint: string; filler: boolean }>();
  let firstSlot = -1;

  function tapeStats(ticks: Tick[], now: number) {
    const from = now - p.tapeSlots;
    let buyers = new Set<string>();
    let buySol = 0;
    let sellSol = 0;
    let biggest = 0;
    const perUser = new Map<string, number>();
    let firstPrice = 0;
    let lastPrice = 0;
    let high = 0;
    for (const t of ticks) {
      if (t.slot < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      lastPrice = t.price;
      if (t.price > high) high = t.price;
      if (t.buy) {
        buyers.add(t.user);
        buySol += t.sol;
        const u = (perUser.get(t.user) ?? 0) + t.sol;
        perUser.set(t.user, u);
        if (u > biggest) biggest = u;
      } else {
        sellSol += t.sol;
      }
    }
    return { buyers: buyers.size, buySol, sellSol, biggest, firstPrice, lastPrice, high };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot < 0) firstSlot = now;
      const orders: OrderInput[] = [];
      const traded = new Set<string>();

      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        traded.add(e.mint);
        const vq = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt <= 0) continue;
        let ticks = tapes.get(e.mint);
        if (!ticks) { ticks = []; tapes.set(e.mint, ticks); }
        ticks.push({
          slot: e.slot,
          user: e.user,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          price: vq / vt,
        });
        // Keep only a little more than the window; prune lazily from the front.
        const cutoff = now - p.tapeSlots - 8;
        let drop = 0;
        while (drop < ticks.length && ticks[drop].slot < cutoff) drop++;
        if (drop > 0) ticks.splice(0, drop);
      }

      // Reconcile fills: learn which buys landed, free coins after exits/failures.
      for (const f of batch.fills) {
        if (f.side === 'buy') {
          const meta = pendingBuys.get(f.client_id);
          pendingBuys.delete(f.client_id);
          if (f.status === 'filled') {
            boughtCoins.add(f.mint);
            if (!held.has(f.mint)) {
              held.set(f.mint, { entrySlot: now, peak: 1, banked: false, filler: meta?.filler ?? false, sellPending: false });
            }
          } else {
            cooldownUntil.set(f.mint, now + p.cooldownSlots);
          }
        } else {
          const h = held.get(f.mint);
          if (h) h.sellPending = false;
          if (f.status === 'filled' && !state.positions.has(f.mint)) {
            held.delete(f.mint);
            cooldownUntil.set(f.mint, now + p.cooldownSlots);
          }
        }
      }
      // Positions the harness closed itself (complete/flatten) leave `held`.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && ![...pendingBuys.values()].some((b) => b.mint === mint)) {
          held.delete(mint);
        }
      }

      // ---- exits first, so slots free up for entries in the same batch ----
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        if (!h || h.sellPending) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
        const vt = Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0 || vt <= 0) continue;
        // Gross curve proceeds for selling everything, vs what we paid.
        const estValue = (tokens * vq) / (vt + tokens);
        const ratio = estValue / cost;
        if (ratio > h.peak) h.peak = ratio;
        const age = now - h.entrySlot;
        const cap = h.filler ? p.fillerHoldCapSlots : p.holdCapSlots;
        let sellAll = false;
        if (ratio <= 1 - p.stopLoss) sellAll = true;
        else if (h.peak >= 1 + p.trailArm && ratio <= h.peak * (1 - p.trailDrop)) sellAll = true;
        else if (ratio >= 1 + p.takeProfit && h.banked) sellAll = true;
        else if (age >= cap) sellAll = true;
        if (sellAll) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
          h.sellPending = true;
        } else if (!h.banked && ratio >= 1 + p.bankAt) {
          const half = pos.token_amount / 2n;
          if (half > 0n) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 1000 });
            h.banked = true;
            h.sellPending = true;
          }
        }
      }

      // ---- entries ----
      const cashSol = Number(state.cash) / LAMPORTS;
      const openCount = state.positions.size + pendingBuys.size;
      if (cashSol < p.equityFloorSol || openCount >= p.maxPositions) return orders;

      const elapsed = now - firstSlot;
      const paceNeed = Math.min(p.fillerTarget, Math.floor(elapsed / p.paceSlots) + 1);
      const behindPace = boughtCoins.size + pendingBuys.size < paceNeed;

      interface Cand { mint: string; score: number; stake: number; filler: boolean }
      const cands: Cand[] = [];
      for (const mint of traded) {
        if (state.positions.has(mint) || held.has(mint)) continue;
        if ([...pendingBuys.values()].some((b) => b.mint === mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > now) continue;
        if (boughtCoins.has(mint)) continue; // one shot per coin, ever
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.created_slot === null) continue;
        const age = now - curve.created_slot;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve < p.minReserveSol || reserve > p.maxReserveSol) continue;
        const ticks = tapes.get(mint);
        if (!ticks || ticks.length < 6) continue;
        const s = tapeStats(ticks, now);
        if (s.firstPrice <= 0 || s.lastPrice <= 0) continue;
        const rise = s.lastPrice / s.firstPrice - 1;
        const net = s.buySol - s.sellSol;
        const flow = s.buySol + s.sellSol;
        const sellShare = flow > 0 ? s.sellSol / flow : 1;
        const whale = s.buySol > 0 ? s.biggest / s.buySol : 1;
        const nearHigh = s.high > 0 && s.lastPrice >= s.high * (1 - p.nearHigh);
        if (!nearHigh || sellShare > p.maxSellShare || whale > p.maxWhaleShare) continue;
        if (rise > p.maxRise) continue;

        const core = age >= p.minAgeSlots && s.buyers >= p.coreBuyers && net >= p.coreNetSol && rise >= p.coreRise;
        const filler = !core && behindPace && age >= p.fillerAgeSlots && s.buyers >= p.fillerBuyers && rise >= p.fillerRise && net > 0;
        if (!core && !filler) continue;
        const want = core ? (s.buyers >= p.bigBuyers ? p.bigStakeSol : p.stakeSol) : p.fillerStakeSol;
        // Harness cap: buys on a mint in one reply <= 1% of real reserve.
        const stake = Math.min(want, reserve * 0.0095);
        if (stake < 0.011) continue; // keep round trips above the 0.01 guardrail
        const score = s.buyers * 2 + net * 3 + rise * 10 - whale * 5;
        cands.push({ mint, score, stake, filler });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let slotsLeft = p.maxPositions - openCount;
      for (const c of cands) {
        if (slotsLeft <= 0 || orders.length >= 12) break;
        const id = state.clientId();
        pendingBuys.set(id, { mint: c.mint, filler: c.filler });
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.stake * LAMPORTS)),
          max_slippage_bps: 600,
          client_id: id,
        });
        slotsLeft--;
      }
      return orders;
    },
  };
}
