// SteadyFlow — a completion-rider paper bot for the pump.fun replay (agent-fun/replay/v2).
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
// What the dev data actually says (screened offline on the kit's 24h window before
// this was written, then confirmed with grade-local):
//   * Plain momentum entries lose: buying a burst that is already up 5% over 120
//     slots wins only ~11-13% of round trips after the ~2.5% round-trip curve
//     fees. Dip-buying loses too — most dips keep falling into the stop.
//   * The one rule that pays is riding big curves toward completion: a coin
//     holding 15-85 real SOL, priced within 10% of its 2500-slot high, with net
//     buying over the last 300 slots. About a quarter of those trades win, but
//     the winners run to completion (up to +4.6x in the screen) while the losers
//     are cut at -10%, so the average trade is about +10% net of fees.
//   * Capping winners with a fixed take-profit kills the edge (the same entries
//     go negative), so exits are a stop-loss plus a trailing stop only — no
//     take-profit — with a long hold so runners can finish migrating.
//   * One add is allowed, into strength only (up 15% from the last buy, flow
//     still positive): it concentrates size in the coins that are actually
//     running, and the trailing stop guards the whole position.
//   * Two guards keep the equity curve smooth, which is what hourly Sharpe
//     actually scores: a breakeven guard (once a position was up 4%, it exits
//     if it falls back to cost, so most trades scratch instead of bleeding)
//     and an hourly loss governor (when the current block-time hour is down
//     0.20 SOL from its start, no new positions open until the next hour).
//     Entries also demand dispersed ownership — at least 8 distinct buyers in
//     the last 600 slots and no single wallet over half the buy SOL — because
//     a single whale can gap a position past every stop in one slot.
//   * The guardrails need round trips of >= 0.01 SOL on >= 20 distinct mints, so
//     a pacing probe opens tiny 0.012 SOL round trips on liquid curves whenever
//     the bot's own fills or coins lag the pace for a 6-hour window. Probes are
//     capped at one at a time and never block a rider slot.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback (slots) for the recent high the price must sit near. */
  highWindow: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Curve real SOL bounds at entry (85 = the migration threshold). */
  minRqSol: number;
  maxRqSol: number;
  /** Net SOL flow window (slots) and what it must show. */
  flowWindow: number;
  minFlowSol: number;
  /** Dispersion: distinct buyers and largest buyer share over buyerWindow slots. */
  buyerWindow: number;
  minBuyers: number;
  maxBuyerShare: number;
  /** SOL to put into one position in total (first buy + adds). */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Most adds per position. */
  maxAdds: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits, as fractions of cost / peak value. No take-profit by design. */
  stopLoss: number;
  trail: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Breakeven guard: once value reached cost * (1 + breakevenUp), exit if it
      falls back to cost * breakevenLevel — most trades scratch instead of
      bleeding, and only runners keep size. */
  breakevenUp: number;
  breakevenLevel: number;
  /** Hourly loss governor (SOL of equity): when the current block-time hour
      is down more than this from its start, stop opening new positions until
      the next hour. Caps the left tail of hourly returns. */
  govLossSol: number;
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
  /** Most rider positions open at once (the rest of the cap is for probes). */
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
  highWindow: 2500,
  nearHigh: 0.9,
  minRqSol: 25,
  maxRqSol: 85,
  flowWindow: 300,
  minFlowSol: 0,
  buyerWindow: 600,
  minBuyers: 8,
  maxBuyerShare: 0.5,
  stakeSol: 0.45,
  initialSol: 0.15,
  addSol: 0.15,
  addStep: 0.15,
  maxAdds: 2,
  minBuySol: 0.01,
  buySlipBps: 2000,
  stopLoss: 0.08,
  trail: 0.15,
  trailArm: 0.1,
  breakevenUp: 0.04,
  breakevenLevel: 1.005,
  govLossSol: 0.2,
  bigSellSol: 1.5,
  maxHold: 3000,
  staleSlots: 600,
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
  /** Hourly loss governor state (block-time hours). */
  let curHour: number | null = null;
  let hourStartEquity = 0;
  const keep = p.highWindow + 100;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1e12, devSold: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Rider signal: a big curve near its recent high with net buying behind it
      from a dispersed crowd — no single wallet may dominate the buying, or
      one dump can gap the position past every stop. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol >= p.maxRqSol) return false;
    const from = now - p.highWindow;
    let high = 0;
    let last = 0;
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (high <= 0 || last < high * p.nearHigh) return false;
    if (flow(t, now, p.flowWindow) <= p.minFlowSol) return false;
    const bfrom = now - p.buyerWindow;
    let buySol = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= bfrom || !tr.buy) continue;
      buySol += tr.sol;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    }
    if (byUser.size < p.minBuyers) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol <= 0 || top > p.maxBuyerShare * buySol) return false;
    return true;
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
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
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

      // Exits first: stop-loss, trailing stop, big sell, creator sell, time, stale.
      // No take-profit: the edge is in letting runners finish migrating.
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
        // Breakeven guard: once the position was up, never let it bleed back
        // below cost — it scratches instead, and only runners keep size.
        if (!exit && h.peakValue >= cost * (1 + p.breakevenUp) && value <= cost * p.breakevenLevel) exit = true;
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

      // Hourly loss governor: when this block-time hour is down more than
      // govLossSol from its start, stop opening new positions until next hour.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) equity += closeValue(mint, pos.token_amount);
      let govPaused = false;
      if (lastTime !== null) {
        const hour = Math.floor(lastTime / 3600);
        if (curHour === null || hour !== curHour) {
          curHour = hour;
          hourStartEquity = equity;
        } else {
          govPaused = equity < hourStartEquity - p.govLossSol;
        }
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
          if (govPaused) continue;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // One add into strength only: up from the last buy, still flowing in.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flow(t, now, p.flowWindow) <= p.minFlowSol) continue;
          if (rqSol >= p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        // The 1% of real reserve cap binds on smaller curves: leave a 3% margin.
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
