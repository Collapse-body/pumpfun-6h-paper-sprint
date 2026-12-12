// Selective launch sniper + stable-coin probe backstop for the pump.fun
// replay harness (agent-fun/replay/v2).
//
// Protocol recap: the harness sends one hello line (capital, caps, fees,
// latency), then one batch per slot with that slot's events, marks and
// fills; the bot answers each batch with orders. Orders decided on slot s
// fill at s + latency_slots, so every decision is made knowing the fill
// lands two slots later on a curve that may have moved.
//
// Strategy, tuned on the kit's published dev window with a home-grown
// simulator (2-slot latency, 125 bps curve fees, tx fees, 1%-of-real-
// reserve order cap):
//
//  * Main entries are rare and selective. A coin is only bought in its
//    first few slots, when the opening tape looks clean: the creator's
//    own buys are small (<= 0.5 SOL), at most two other wallets have
//    bought, nobody has dumped, the creator has not sold, and the curve
//    already holds 4-60 SOL of real reserves (enough depth that the
//    1% cap allows a meaningful stake, not so much that the launch
//    move is already over). Following big buys instead lost money in
//    simulation: by the time the fill lands the move is done and the
//    round-trip fees dominate. Buying crowded launches lost too.
//  * Exits are mechanical: take profit at +35%, stop at -20%, a 10%
//    trailing stop once up 5%, a hard 20-slot time stop, and an
//    immediate exit if the creator sells while held.
//  * The guardrail needs round trips of >= 0.01 SOL on >= 20 coins.
//    Selective entries alone do not reach that in 6 hours, so a probe
//    backstop paces tiny 0.01 SOL round trips on the most price-stable
//    liquid coin available (real reserves >= 8 SOL, traded in the last
//    120 slots, smallest |price change| over the last 60 slots). In
//    simulation stable-coin probes cost materially less than probing
//    the single most liquid coin, which is often mid-dump.
//
// Deterministic: no clock, environment or randomness; decisions follow
// from the hello/batch/orders stream and slot numbers alone, so the two
// grading runs produce identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const P = {
  maxAgeSlots: 4, // a first buy is only decided this young
  stakeSol: 0.08, // wanted stake per main entry (cap usually binds first)
  minBuySol: 0.01, // smallest buy worth sending; also the round-trip floor
  minRealSol: 4, // real SOL on the curve at decision time, lower bound
  maxRealSol: 60, // ... and upper bound
  maxDevBuySol: 0.5, // creator's own buys before entry, at most
  maxBuyers: 2, // distinct non-creator buyers before entry, at most
  maxEarlySellSol: 0.5, // any single non-creator sell before entry, at most
  takeProfit: 0.35,
  stopLoss: 0.2,
  trail: 0.1, // trailing stop width once peak value is up trailArm
  trailArm: 0.05,
  maxHoldSlots: 20,
  probeSol: 0.01,
  probePaceSecs: 850, // pace: ~25 round trips over 6h, above the 20 floor
  probeMinRealSol: 8,
  probeStabilitySlots: 60,
  maxProbes: 40,
};

interface Coin {
  createdSlot: number;
  creator: Pubkey;
  devBuyLamports: number;
  devSold: boolean;
  buyers: Set<Pubkey>;
  maxSellLamports: number;
  lastSlot: number;
  complete: boolean;
  done: boolean; // never buy (again): entered, exited, completed, probed
  hist: { slot: number; price: number }[]; // sparse price tape for probes
}

interface Held {
  entrySlot: number;
  probe: boolean;
  peakValue: number;
}

const num = (v: bigint): number => Number(v);
const priceOf = (vSol: bigint, vTok: bigint): number => (vTok === 0n ? 0 : num(vSol) / num(vTok));

class Strategy {
  coins = new Map<Pubkey, Coin>();
  held = new Map<Pubkey, Held>();
  bought = new Set<Pubkey>();
  roundTrips = new Set<Pubkey>();
  probePending = new Set<Pubkey>();
  probesSent = 0;
  firstBlockTime: number | null = null;
  lastBlockTime: number | null = null;
  firstSlot: number | null = null;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (this.firstSlot === null) this.firstSlot = now;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // Fold fills: remember when positions opened and which round trips closed.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const probe = this.probePending.delete(f.mint);
        if (!this.held.has(f.mint)) {
          this.held.set(f.mint, { entrySlot: f.slot, probe, peakValue: 0 });
        }
      } else if (this.bought.has(f.mint)) {
        this.roundTrips.add(f.mint);
      }
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint)) this.held.delete(mint);
    }

    // Fold this batch's events into the coin table.
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (this.firstBlockTime === null) this.firstBlockTime = e.block_time;
        this.lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        if (!this.coins.has(e.mint)) {
          this.coins.set(e.mint, {
            createdSlot: e.slot,
            creator: e.creator,
            devBuyLamports: 0,
            devSold: false,
            buyers: new Set(),
            maxSellLamports: 0,
            lastSlot: e.slot,
            complete: false,
            done: false,
            hist: [],
          });
        }
        const c = this.coins.get(e.mint)!;
        c.lastSlot = e.slot;
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const c = this.coins.get(e.mint);
        if (!c) continue; // curve created before the window; not tracked
        c.lastSlot = e.slot;
        const sol = num(BigInt(e.sol_amount));
        if (e.is_buy) {
          if (e.user === c.creator) c.devBuyLamports += sol;
          else c.buyers.add(e.user);
        } else if (e.user === c.creator) {
          c.devSold = true;
        } else if (sol > c.maxSellLamports) {
          c.maxSellLamports = sol;
        }
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > 0) {
          c.hist.push({ slot: e.slot, price });
          if (c.hist.length > 240) c.hist = c.hist.slice(-120);
        }
        touched.add(e.mint);
      } else {
        const c = this.coins.get(e.mint);
        if (c) {
          c.complete = true;
          c.done = true;
          c.lastSlot = e.slot;
        }
      }
    }
    if (this.coins.size > 5000) {
      for (const [mint, c] of this.coins) {
        if (now - c.lastSlot > 4000 && !state.positions.has(mint)) this.coins.delete(mint);
      }
    }

    // Exits first: they free position slots for entries in the same batch.
    const selling = new Set<Pubkey>();
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const meta = this.held.get(mint);
      const cost = num(pos.cost_lamports);
      const value = num(pos.token_amount) * price;
      if (meta && value > meta.peakValue) meta.peakValue = value;
      let exit = false;
      if (meta?.probe) exit = true; // probes sell as soon as the buy lands
      if (value >= cost * (1 + P.takeProfit)) exit = true;
      if (value <= cost * (1 - P.stopLoss)) exit = true;
      if (meta && meta.peakValue >= cost * (1 + P.trailArm) && value <= meta.peakValue * (1 - P.trail)) {
        exit = true;
      }
      if (meta && now - meta.entrySlot > P.maxHoldSlots) exit = true;
      const coin = this.coins.get(mint);
      if (coin?.devSold && !meta?.probe) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (coin) coin.done = true;
      }
    }

    // Selective fresh-launch entries, youngest first.
    const freeSlots = Math.max(
      0,
      state.hello.caps.max_open_positions - state.committedPositionCount() + selling.size,
    );
    if (freeSlots > 0 && orders.length < cap) {
      const candidates = [...touched]
        .filter((mint) => {
          const c = this.coins.get(mint);
          return c !== undefined && now - c.createdSlot <= P.maxAgeSlots;
        })
        .sort((a, b) => this.coins.get(a)!.createdSlot - this.coins.get(b)!.createdSlot);
      let slotsLeft = freeSlots;
      for (const mint of candidates) {
        if (slotsLeft <= 0 || orders.length >= cap) break;
        if (state.positions.has(mint) || selling.has(mint)) continue;
        if (this.bought.has(mint) || this.probePending.has(mint)) continue;
        const c = this.coins.get(mint)!;
        if (c.done || c.complete || c.devSold) continue;
        if (c.devBuyLamports > P.maxDevBuySol * 1e9) continue;
        if (c.buyers.size > P.maxBuyers) continue;
        if (c.maxSellLamports > P.maxEarlySellSol * 1e9) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = num(curve.real_quote_reserves) / 1e9;
        if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
        const size = this.sizedBuy(state, mint, BigInt(Math.round(P.stakeSol * 1e9)));
        if (size === null) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 10_000 });
        this.bought.add(mint);
        c.done = true;
        slotsLeft--;
      }
    }

    // Probe backstop: stay on pace for the 20-distinct-mints guardrail.
    if (orders.length < cap && this.probesSent < P.maxProbes) {
      const elapsed = this.elapsedSecs(now);
      const have = this.roundTrips.size + this.probePending.size;
      const committed = state.committedPositionCount() - selling.size;
      if (
        elapsed !== null &&
        elapsed > 900 &&
        have < Math.floor(elapsed / P.probePaceSecs) &&
        committed < state.hello.caps.max_open_positions
      ) {
        const mint = this.stableProbeTarget(state, now);
        if (mint !== null) {
          const size = this.sizedBuy(state, mint, BigInt(Math.round(P.probeSol * 1e9)));
          if (size !== null) {
            orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 10_000 });
            this.probePending.add(mint);
            this.probesSent++;
            this.bought.add(mint);
            const c = this.coins.get(mint);
            if (c) c.done = true;
          }
        }
      }
    }

    return orders;
  }

  /** Buy size respecting the per-order reserve cap and cash, or null. */
  sizedBuy(state: BotState, mint: Pubkey, want: bigint): bigint | null {
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) return null;
    let size = want < cap ? want : (cap * 98n) / 100n;
    const min = BigInt(Math.round(P.minBuySol * 1e9));
    if (size < min) return null;
    const keep = 1_000_000_000n; // keep 1 SOL of headroom
    const free = state.freeCashLamports();
    if (free - size < keep) {
      size = free - keep;
      if (size < min) return null;
    }
    return size;
  }

  elapsedSecs(now: number): number | null {
    if (this.firstBlockTime !== null && this.lastBlockTime !== null) {
      return this.lastBlockTime - this.firstBlockTime;
    }
    if (this.firstSlot !== null) return Math.floor((now - this.firstSlot) * 0.4);
    return null;
  }

  /** Most price-stable liquid coin for a probe round trip, or null. */
  stableProbeTarget(state: BotState, now: number): Pubkey | null {
    let best: Pubkey | null = null;
    let bestScore = -Infinity;
    for (const [mint, c] of this.coins) {
      if (now - c.lastSlot > 120 || c.complete || c.done) continue;
      if (state.positions.has(mint) || this.bought.has(mint) || this.probePending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = num(curve.real_quote_reserves) / 1e9;
      if (realSol < P.probeMinRealSol) continue;
      const window = c.hist.filter((h) => h.slot >= now - P.probeStabilitySlots);
      if (window.length < 3) continue;
      const drift = Math.abs(window[window.length - 1].price / window[0].price - 1);
      const score = -drift * 100 + Math.min(realSol, 40) / 100;
      if (score > bestScore) {
        bestScore = score;
        best = mint;
      }
    }
    return best;
  }
}

const strategy = new Strategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
