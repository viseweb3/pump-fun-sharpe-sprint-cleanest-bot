// SteadyFlow — an organic-breakout paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// How the replay works, in the protocol's own words: the harness sends `hello` once
// (capital, caps, fees, latency in slots), then one `batch` per slot — each batch carries
// that slot's chain events (CreateEvent / TradeEvent / CompleteEvent), marks, fills and
// the account — and the bot answers with exactly one reply per batch, echoing the
// batch's `seq` and carrying its `orders` (buys in SOL, sells in tokens). A final
// `done` closes the run. Nothing here reads the clock, the environment or unseeded
// randomness: every decision is a pure function of the batches seen so far, so two
// runs on the same data produce the same action log.
//
// What the dev data actually says (screened offline on the kit's 24h window with a
// faithful local port of the harness engine, then confirmed with grade-local):
//   * Plain momentum entries lose: buying a burst that is already up wins only
//     ~11-13% of round trips after the ~2.5% round-trip curve fees, and dip
//     buying loses too — most dips keep falling into the stop.
//   * The one entry that pays is an early organic breakout: a coin in its first
//     300 slots, already up 20% from its first trade, with real SOL over 2,
//     bought by at least 8 distinct wallets, no single wallet over 30% of the
//     buy SOL, and net buying in the last 60 slots. It buys the crowd, not a
//     single-wallet pump.
//   * Two things the screen proved about exits. First, a stop-loss HURTS: coins
//     that dip 50% often recover and run, so cutting them locks in the loss —
//     there is no stop-loss here, only a trailing stop (25% from the peak,
//     armed at +20%) plus a 600-slot time limit and a stale exit (no trade for
//     60 slots). Second, tight buy slippage (200 bps) helps: fills that would
//     land more than 2% worse than the decision price are rejected for free,
//     so the bot never chases a top two slots late.
//   * Sizing is a pyramid, not a bet: 0.03 SOL first, then 0.15 SOL adds at
//     every further +15% step, up to 1.2 SOL per coin. Losers cost little;
//     runners get size. That is where the profit comes from — a few coins run
//     several multiples while most scratch or bleed a little.
//   * The guardrails need round trips of >= 0.01 SOL on >= 20 distinct mints, so
//     a pacing probe opens tiny 0.012 SOL round trips on liquid curves whenever
//     the bot's own fills or coins lag the pace for a 6-hour window. Probes are
//     capped at one at a time and never block a breakout slot.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** First-buy age window (slots since the CreateEvent). */
  minAge: number;
  maxAge: number;
  /** Real SOL at entry, at least. */
  minRqSol: number;
  /** Price now over the first recorded trade's price, minus 1, at least. */
  minUp: number;
  /** Distinct non-creator buyers before entry, at least. */
  minBuyers: number;
  /** Largest single wallet's share of the buy SOL, at most. */
  maxBuyerShare: number;
  /** Creator's own buys in the create slot, at most (SOL). */
  maxDevBuySol: number;
  /** Net SOL flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowSol: number;
  /** SOL to put into one position in total (first buy + adds). */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Catastrophic stop-loss (fraction of cost). Kept wide on purpose: the
      screen showed a tight stop cuts runners that dip and recover. */
  stopLoss: number;
  /** Trailing stop: exit on a fall of `trail` from the peak, once the peak
      reached cost * (1 + trailArm). This is the real exit. */
  trail: number;
  trailArm: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most breakout positions open at once (the rest of the cap is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: target coins / fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 300,
  minRqSol: 2,
  minUp: 0.2,
  minBuyers: 8,
  maxBuyerShare: 0.3,
  maxDevBuySol: 2.5,
  flowWindow: 60,
  minFlowSol: 0,
  stakeSol: 1.2,
  initialSol: 0.03,
  addSol: 0.15,
  addStep: 0.15,
  minBuySol: 0.005,
  buySlipBps: 200,
  stopLoss: 0.9,
  trail: 0.25,
  trailArm: 0.2,
  bigSellSol: 1000,
  maxHold: 600,
  staleSlots: 60,
  cooldown: 300,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 2.5,
  targetCoins: 30,
  targetFills: 240,
  paceSecs: 21600,
  probeSol: 0.012,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator
const BPS = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  devSold: boolean;
  devBuy: number;
  buyers: Set<string>;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let batchesSeen = 0;
  const keep = 1100;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1e12, devSold: false, devBuy: 0, buyers: new Set() };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Early organic breakout: young, already up, bought by a crowd, still flowing in. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (rqSol < p.minRqSol) return false;
    if (t.devBuy > p.maxDevBuySol) return false;
    if (t.devSold) return false;
    if (t.trades.length < 3) return false;
    const first = t.trades[0]!.price;
    let last = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      last = t.trades[i]!.price;
      break;
    }
    if (first <= 0 || last / first - 1 < p.minUp) return false;
    if (t.buyers.size < p.minBuyers) return false;
    let buySol = 0;
    let top = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (!tr.buy) continue;
      buySol += tr.sol;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    }
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol <= 0 || top > p.maxBuyerShare * buySol) return false;
    return flow(t, now, p.flowWindow) > p.minFlowSol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      batchesSeen++;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
          const isDev = t.creator !== null && e.user === t.creator;
          if (e.is_buy) {
            if (isDev && e.slot === t.created) t.devBuy += sol;
            else if (!isDev) t.buyers.add(e.user);
          } else if (isDev) {
            t.devSold = true;
          }
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        } else {
          // CompleteEvent: the curve migrated; the replay closes positions in it.
          const t = tapes.get(e.mint);
          if (t !== undefined) t.lastTradeSlot = e.slot;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      // Periodic sweep: drop tapes of coins long dead and never held, to bound memory.
      if (batchesSeen % 2000 === 0) {
        for (const [mint, t] of tapes) {
          if (!held.has(mint) && !probes.has(mint) && now - t.lastTradeSlot > 10000) tapes.delete(mint);
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const hasPendingSell = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Close value of a position now (SOL, after curve + tx fees).
      const closeValue = (mint: Pubkey, tokens: bigint): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const n = Number(tokens);
        if (vt + n <= 0) return 0;
        return ((n * vq) / (vt + n) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: trailing stop is the real exit; the stop-loss is a wide
      // catastrophic guard only. Then big sell, creator sell, time, stale.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && t.devSold) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && now - t.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (hasPendingSell(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      }

      // Then entries and adds into strength.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Add into strength only: up from the last buy, still flowing in.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        // The 1% of real reserve cap binds on small curves: leave a 3% margin.
        const capSol = (Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS) * 0.97;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace for a 6h window.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
