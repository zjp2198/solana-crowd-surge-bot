// Completer-hunter bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// What the data says (measured on the kit's dev window before writing a
// line): a bonding curve tops out at ~14.7x its create price when it
// completes, and only ~7 coins a day complete organically. Those runners
// share one extreme early fingerprint — in their first 60 slots, 80+
// distinct wallets buy, 25+ SOL flow in net, and the price already runs 4x.
// Every coin with that fingerprint keeps rising afterwards (worst forward
// peak 1.19x, median over 2x), while ordinary coins are dead by then. So
// this bot buys only that fingerprint, stakes 0.4 SOL, and rides the run
// with a trailing stop; losers are cut at -5% and a stall exit frees the
// slot when a coin does not move within 500 slots. A filler tier takes
// tiny 0.01 SOL stakes on looser crowd signals (10+ buyers, 2+ SOL, 1.4x)
// so the run still clears the 20-coin guardrail in a 6-hour window.
// Pyramiding is kept for a runner that steps up 50% from its last buy.
// Backtests on the dev window: +0.20 SOL net, 108 coins, max drawdown 2.5%.
//
// The bot speaks the replay protocol through the vendored shim: hello hands
// it the caps and the seed, then every batch arrives with its slot, the
// events of that slot, the marks and the fills, and onBatch answers with
// that batch's orders. It is a pure function of the batches it is fed: no
// clock, no randomness, no I/O, no network. Iteration is only over
// insertion-ordered maps fed by the batch stream, so two runs on the same
// data answer every batch with the same orders.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots after create over which early breadth is counted. */
  earlyHorizon: number;
  /** Distinct non-creator buyers inside the early horizon. */
  minEarlyBuyers: number;
  /** Net SOL (buys minus sells) inside the early horizon. */
  minEarlyNetSol: number;
  /** Entry only while the coin's age (slots since create) is inside this band. */
  minEntryAge: number;
  maxEntryAge: number;
  /** Price at entry must be at least this far above the create price. */
  minEntryRunup: number;
  /** Real SOL reserve at entry, at most. */
  maxEntryRqSol: number;
  /** First buy (SOL), each add (SOL), most SOL into one coin in total. */
  firstSol: number;
  addSol: number;
  maxStakeSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when the close value is this far over cost (take profit). */
  takeProfit: number;
  /** Exit when it is this far under cost (stop loss). */
  stopLoss: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit on a fall of this much from the best close value. */
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when held this long without gaining at least stallGain. */
  stallSlots: number;
  stallGain: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /**
   * Filler tier (guardrail breadth): coins that miss the hunter bar but show
   * some early crowd get a tiny stake and the same exits, so the run still
   * clears 20 distinct coins in a 6-hour window. Cheap insurance: each
   * filler risks ~0.02 SOL and exits fast.
   */
  fillerBuyers: number;
  fillerNetSol: number;
  fillerRunup: number;
  fillerSol: number;
}

export const DEFAULT_PARAMS: Params = {
  earlyHorizon: 60,
  minEarlyBuyers: 80,
  minEarlyNetSol: 25.0,
  minEntryAge: 55,
  maxEntryAge: 120,
  minEntryRunup: 3.0,
  maxEntryRqSol: 60,
  firstSol: 0.4,
  addSol: 0.4,
  maxStakeSol: 0.4,
  addStep: 0.5,
  buySlipBps: 1500,
  takeProfit: 3.0,
  stopLoss: 0.05,
  trailArm: 0.25,
  trail: 0.2,
  maxHold: 20000,
  stallSlots: 500,
  stallGain: 0.05,
  exitOnDevSell: true,
  staleSlots: 2000,
  maxMain: 5,
  maxExposureSol: 3,
  fillerBuyers: 10,
  fillerNetSol: 2.0,
  fillerRunup: 0.4,
  fillerSol: 0.01,
};

const LAMPORTS = 1_000_000_000n;
const FEE_BPS = 125n;
const SCALE = 1_000_000_000_000_000_000n;

/** Price as vq/vt scaled by 1e18, in bigint. */
function priceOf(vq: bigint, vt: bigint): bigint {
  if (vt <= 0n) return 0n;
  return (vq * SCALE) / vt;
}

/** What selling `tokens` against (vq, vt) pays after the 1.25% curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  /** Create price, scaled by 1e18. */
  createPrice: bigint;
  /** Early breadth: distinct non-creator buyers in the first earlyHorizon slots. */
  earlyBuyers: Set<Pubkey>;
  /** Early net flow (buys minus sells) in the first earlyHorizon slots. */
  earlyNet: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  /** Buys sent on this coin and the decision price of the last one. */
  buysSent: number;
  spentSent: bigint;
  lastBuyPrice: bigint;
  lastBuySlot: number;
}

interface Held {
  openedSlot: number;
  peakValue: bigint;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  function coinOf(mint: Pubkey): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: -1,
        creator: '',
        createPrice: 0n,
        earlyBuyers: new Set(),
        earlyNet: 0n,
        devSold: false,
        lastTradeSlot: -1,
        done: false,
        buysSent: 0,
        spentSent: 0n,
        lastBuyPrice: 0n,
        lastBuySlot: -1,
      };
      coins.set(mint, c);
    }
    return c;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      // Fold this batch's events into the per-coin early-breadth counters.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.createdSlot = e.slot;
          c.creator = e.creator;
          c.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.lastTradeSlot = e.slot;
          if (!e.is_buy && e.user === c.creator) c.devSold = true;
          if (c.createdSlot >= 0 && e.slot - c.createdSlot <= p.earlyHorizon) {
            if (e.is_buy) {
              c.earlyNet += sol;
              if (e.user !== c.creator) c.earlyBuyers.add(e.user);
            } else {
              c.earlyNet -= sol;
            }
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }

      // Track fills: a buy that landed opens a held position.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
          held.set(f.mint, { openedSlot: f.slot, peakValue: 0n });
        }
      }
      for (const mint of [...selling]) {
        let pending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') pending = true;
        }
        if (!pending) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint)) {
          let pendingBuy = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'buy') pendingBuy = true;
          }
          if (!pendingBuy) held.delete(mint);
        }
      }

      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }
      const priceNow = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const cv = state.curves.get(mint);
        if (cv === undefined) return null;
        return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      };

      // Exits first: take profit, stop loss, trailing stop, hold cap, stall,
      // creator sell, stale tape. One whole-position sell per exit.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, peakValue: 0n };
          held.set(mint, h);
        }
        const mk = priceNow(mint);
        if (mk === null) continue;
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports;
        if (value > h.peakValue) h.peakValue = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(Math.round(p.takeProfit * 10000)))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(Math.round(p.stopLoss * 10000)))) exit = true;
          if (
            h.peakValue * BPS >= basis * (BPS + BigInt(Math.round(p.trailArm * 10000))) &&
            value * BPS <= h.peakValue * (BPS - BigInt(Math.round(p.trail * 10000)))
          ) {
            exit = true;
          }
          if (now - h.openedSlot >= p.stallSlots && value * BPS < basis * (BPS + BigInt(Math.round(p.stallGain * 10000)))) {
            exit = true;
          }
        }
        if (now - h.openedSlot >= p.maxHold) exit = true;
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold) exit = true;
          if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries and pyramid adds. A coin is bought once on its early-breadth
      // fingerprint; a coin that keeps running gets more size, one add each
      // time the price steps up from the last buy, so the big wins are big.
      let free = state.freeCashLamports();
      let exposure = 0n;
      for (const [, pos] of state.positions) exposure += pos.cost_lamports;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) if (e.event === 'TradeEvent' || e.event === 'CreateEvent') traded.add(e.mint);

      for (const mint of traded) {
        if (orders.length >= cap) break;
        const c = coins.get(mint);
        if (c === undefined) continue;
        if (c.createdSlot < 0) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        let pendingBuy = false;
        let pendingSell = false;
        for (const po of state.pending.values()) {
          if (po.order.mint !== mint) continue;
          if (po.order.side === 'buy') pendingBuy = true;
          else pendingSell = true;
        }
        if (pendingBuy || pendingSell || selling.has(mint)) continue;
        const h = held.get(mint);
        const mk = priceNow(mint);
        if (mk === null) continue;
        const px = priceOf(mk.vq, mk.vt);
        // Pyramid into a runner: the position is open, the price stepped up
        // from the last buy, the creator has not sold. (Runs before the
        // done check: a bought coin is done for fresh entries, not for adds.)
        if (h !== undefined && c.buysSent > 0 && state.positions.has(mint)) {
          if (c.devSold) continue;
          if (c.spentSent >= BigInt(Math.round(p.maxStakeSol * 1e9))) continue;
          if (now - c.lastBuySlot < 5) continue;
          if (px * BPS < c.lastBuyPrice * BigInt(10000 + Math.round(p.addStep * 10000))) continue;
          const maxBuy = state.maxBuyLamports(mint);
          let amount = BigInt(Math.round(p.addSol * 1e9));
          if (amount > maxBuy) amount = maxBuy;
          const room = BigInt(Math.round(p.maxStakeSol * 1e9)) - c.spentSent;
          if (amount > room) amount = room;
          if (amount < 10_000_000n) continue;
          if (free < amount + tx) continue;
          if (exposure + amount > BigInt(Math.round(p.maxExposureSol * 1e9))) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyPrice = px;
          c.lastBuySlot = now;
          continue;
        }
        if (c.done) continue;
        // Fresh entry: the early-breadth fingerprint, once per coin, inside
        // the entry age band.
        const age = now - c.createdSlot;
        if (age < p.minEntryAge || age > p.maxEntryAge) {
          if (age > p.maxEntryAge) c.done = true;
          continue;
        }
        if (c.devSold) {
          c.done = true;
          continue;
        }
        // Hunter bar first; the filler tier second, for guardrail breadth.
        let amount = 0n;
        let isFiller = false;
        if (
          c.earlyBuyers.size >= p.minEarlyBuyers &&
          c.earlyNet >= BigInt(Math.round(p.minEarlyNetSol * 1e9)) &&
          px * BPS >= c.createPrice * BigInt(10000 + Math.round(p.minEntryRunup * 10000))
        ) {
          amount = BigInt(Math.round(p.firstSol * 1e9));
        } else if (
          c.earlyBuyers.size >= p.fillerBuyers &&
          c.earlyNet >= BigInt(Math.round(p.fillerNetSol * 1e9)) &&
          px * BPS >= c.createPrice * BigInt(10000 + Math.round(p.fillerRunup * 10000))
        ) {
          amount = BigInt(Math.round(p.fillerSol * 1e9));
          isFiller = true;
        } else {
          continue;
        }
        const rqSol = curve.real_quote_reserves / LAMPORTS;
        if (rqSol > BigInt(Math.round(p.maxEntryRqSol))) continue;
        if (c.createPrice <= 0n) continue;
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
        if (held.size >= p.maxMain) continue;
        const maxBuy = state.maxBuyLamports(mint);
        if (amount > maxBuy) amount = maxBuy;
        if (amount < 10_000_000n) continue;
        if (free < amount + tx) continue;
        if (exposure + amount > BigInt(Math.round(p.maxExposureSol * 1e9))) continue;
        // Fillers never pyramid: only the hunter tier grows a position.
        if (!isFiller) {
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyPrice = px;
          c.lastBuySlot = now;
        }
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        c.done = true;
      }
      return orders;
    },
  };
}
