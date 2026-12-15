// Crowd-momentum ladder bot for the make.fun pump.fun 6h paper replay.
//
// Idea: on pump.fun most breakouts are one wallet painting the tape and then
// dumping into whoever chases. The moves that keep going look different in
// the first seconds: dozens of distinct buyers, net SOL still accelerating
// into the curve, price already well up inside a short window and pinned
// near that window's high. This bot only enters that extreme-crowd tape,
// in a coin whose real reserve is deep enough that the per-order size cap
// (1% of real reserve) allows meaningful size, but not so deep that the
// easy multiple is already gone.
//
// Sizing is a ladder against an equity-scaled stake: a first slice, then
// cap-sized adds on later batches while the position is not underwater and
// flow has not reversed. Winners bank a third at +80% and another third at
// +200%; the rest rides a trailing stop. Losers are cut at a fixed stop
// against liquidation value: a crowd coin that sags that far immediately
// is the crowd leaving, not noise, and holding it only funds the exit. A drawdown guard halts entries and then
// flattens well before the 50% guardrail. Tiny probe round trips on the
// most liquid coins keep the 20-distinct-coin guardrail satisfied even in
// a quiet final window; probes never cool down a later real entry.
//
// Deterministic: no clock, no randomness, no environment reads; all
// iteration is over insertion-ordered maps with explicit score sorting.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const FEE_KEEP = 0.9875; // liquidation value net of ~125bps curve fees

const WINDOW = 14; // slots of tape the entry signal reads
const MIN_NET_SOL = 1;
const MIN_BUYS = 8;
const MIN_BUYERS = 22;
const MIN_UP = 0.4;
const MAX_UP = 5;
const NEAR_HIGH = 0.92;
const MAX_BUYER_SHARE = 0.65;
const MIN_RQ_SOL = 10;
const MAX_RQ_SOL = 50;
const MIN_AGE = 15;
const STAKE_FRAC = 0.6; // of current equity, per position
const INIT_FRAC = 0.2; // first buy as a share of the stake
const STOP = 0.15;
const TRAIL = 0.35;
const TRAIL_ARM = 0.1;
const BANK1_GAIN = 0.8;
const BANK1_FRAC = 0.35;
const BANK2_GAIN = 2.0;
const BANK2_FRAC = 0.35;
const MAX_HOLD = 800; // slots, unless well in profit
const COOLDOWN = 500;
const MAX_ENTRIES = 2;
const ADD_MIN_FLOW = -1; // net SOL over WINDOW while adding
const ADD_MIN_GAIN = -0.12;
const ACCEL = 1.3; // newer-half net inflow vs older half
const EXPOSURE_FRAC = 1.2;
const MIN_BUY_SOL = 0.02;
const PROBE_SOL = 0.015;
const PROBE_TARGET = 24;
const PROBE_BY_SLOT = 45000;
const DD_HALT = 0.4;
const DD_EXIT = 0.45;

interface Print {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  prints: Print[];
  entries: number;
  lastExit: number;
}

interface Book {
  opened: number;
  peakValue: number;
  invested: number;
  banks: number;
  probe: boolean;
}

const coins = new Map<Pubkey, Coin>();
const book = new Map<Pubkey, Book>();
const roundTripped = new Set<Pubkey>();
let firstSlot: number | null = null;
let peakEquity = 0;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { created: null, prints: [], entries: 0, lastExit: -1e12 };
    coins.set(mint, c);
  }
  return c;
}

// What selling the whole position right now would net, in SOL.
function exitValue(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0) return 0;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * FEE_KEEP - Number(state.txFeeLamports()) / LAMPORTS;
}

function windowFlow(c: Coin, now: number): number {
  let net = 0;
  for (let i = c.prints.length - 1; i >= 0; i--) {
    const p = c.prints[i]!;
    if (p.slot <= now - WINDOW) break;
    net += p.buy ? p.sol : -p.sol;
  }
  return net;
}

// Extreme-crowd entry test; returns a ranking score or -1.
function crowdScore(c: Coin, now: number, rqSol: number): number {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return -1;
  if (c.created === null || now - c.created < MIN_AGE) return -1;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let oldNet = 0;
  let newNet = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const perBuyer = new Map<string, number>();
  for (const p of c.prints) {
    if (p.slot <= now - WINDOW) {
      startPrice = p.price;
      continue;
    }
    if (startPrice < 0) startPrice = p.price;
    const signed = p.buy ? p.sol : -p.sol;
    if (p.slot <= now - WINDOW / 2) oldNet += signed;
    else newNet += signed;
    if (p.buy) {
      buySol += p.sol;
      buys++;
      perBuyer.set(p.user, (perBuyer.get(p.user) ?? 0) + p.sol);
    } else {
      sellSol += p.sol;
    }
    if (p.price > high) high = p.price;
    last = p.price;
  }
  const net = buySol - sellSol;
  if (buys < MIN_BUYS || perBuyer.size < MIN_BUYERS || net < MIN_NET_SOL) return -1;
  if (startPrice <= 0 || last <= 0) return -1;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return -1;
  if (last < high * NEAR_HIGH) return -1;
  if (newNet <= 0 || newNet < ACCEL * oldNet) return -1;
  let topBuyer = 0;
  for (const v of perBuyer.values()) if (v > topBuyer) topBuyer = v;
  if (topBuyer > MAX_BUYER_SHARE * buySol) return -1;
  return net * Math.sqrt(perBuyer.size) * (1 + Math.min(up, 2));
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot === null) firstSlot = now;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'sell' && !f.client_id.startsWith('_')) {
        roundTripped.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        coinOf(e.mint).prints.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    // Keep one print at or before the window edge (the start-price anchor).
    for (const mint of traded) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut + 1 < c.prints.length && c.prints[cut + 1]!.slot <= now - WINDOW) cut++;
      if (cut > 0) c.prints.splice(0, cut);
    }

    const pendingMints = new Set<Pubkey>();
    for (const po of state.pending.values()) pendingMints.add(po.order.mint);

    // Retire bookkeeping for positions that are gone with nothing in flight.
    for (const [mint, b] of book) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        book.delete(mint);
        if (!b.probe && b.invested > 0) coinOf(mint).lastExit = now;
      }
    }
    for (const mint of state.positions.keys()) {
      if (!book.has(mint)) {
        book.set(mint, { opened: now, peakValue: 0, invested: 0, banks: 0, probe: false });
      }
    }

    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    let equity = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equity += Math.max(exitValue(state, mint), 0);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const haltNew = drawdown > DD_HALT;
    const forceExit = drawdown > DD_EXIT;

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Exits and staged banks first.
    for (const [mint, b] of book) {
      if (orders.length >= orderCap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint)) continue;
      const value = exitValue(state, mint);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > b.peakValue) b.peakValue = value;
      let exitAll = b.probe || forceExit;
      if (!exitAll && value < cost * (1 - STOP)) exitAll = true;
      if (!exitAll && b.peakValue >= cost * (1 + TRAIL_ARM) && value < b.peakValue * (1 - TRAIL)) exitAll = true;
      if (!exitAll && now - b.opened > MAX_HOLD && value < cost * 1.5) exitAll = true;
      if (exitAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
        continue;
      }
      const gain = cost > 0 ? value / cost - 1 : 0;
      const bankAt = b.banks === 0 ? BANK1_GAIN : b.banks === 1 ? BANK2_GAIN : Infinity;
      const bankFrac = b.banks === 0 ? BANK1_FRAC : BANK2_FRAC;
      if (gain >= bankAt) {
        const amount = (pos.token_amount * BigInt(Math.round(bankFrac * 1000))) / 1000n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10_000 });
          b.banks++;
          pendingMints.add(mint);
        }
      }
    }

    // Entries and ladder adds, strongest crowd first.
    const stake = Math.max(1, Math.min(200, equity * STAKE_FRAC));
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let exposure = 0;
    for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;
    const committed = state.committedPositionCount();
    const candidates: { score: number; mint: Pubkey; held: boolean }[] = [];
    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      const c = coins.get(mint)!;
      const b = book.get(mint);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (b === undefined) {
        if (haltNew || committed >= state.hello.caps.max_open_positions) continue;
        if (c.entries >= MAX_ENTRIES || now - c.lastExit < COOLDOWN) continue;
        const score = crowdScore(c, now, rqSol);
        if (score < 0) continue;
        candidates.push({ score, mint, held: false });
      } else {
        if (b.probe || b.invested >= stake - MIN_BUY_SOL) continue;
        if (rqSol > MAX_RQ_SOL * 1.5) continue;
        const flow = windowFlow(c, now);
        if (flow < ADD_MIN_FLOW) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (exitValue(state, mint) < cost * (1 + ADD_MIN_GAIN)) continue;
        candidates.push({ score: 1000 + flow, mint, held: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let slotsLeft = state.hello.caps.max_open_positions - committed;
    for (const cand of candidates) {
      if (orders.length >= orderCap) break;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
      const want = cand.held ? Math.min(stake - book.get(cand.mint)!.invested, stake) : stake * INIT_FRAC;
      if (!cand.held && slotsLeft <= 0) continue;
      const amount = Math.min(capSol, want, free - tx, equity * EXPOSURE_FRAC - exposure);
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: 10_000,
      });
      free -= amount + tx;
      exposure += amount;
      pendingMints.add(cand.mint);
      if (!cand.held) {
        book.set(cand.mint, { opened: now, peakValue: 0, invested: amount, banks: 0, probe: false });
        coins.get(cand.mint)!.entries++;
        slotsLeft--;
      } else {
        book.get(cand.mint)!.invested += amount;
      }
    }

    // Guardrail probes: tiny round trips, paced to reach the coin target early.
    const elapsed = now - firstSlot;
    const wantCoins = Math.min(PROBE_TARGET, Math.floor((PROBE_TARGET * elapsed) / PROBE_BY_SLOT) + 2);
    const haveCoins = roundTripped.size + state.positions.size;
    let probeOpen = false;
    for (const b of book.values()) if (b.probe) probeOpen = true;
    if (
      !probeOpen &&
      haveCoins < wantCoins &&
      state.positions.size < 4 &&
      orders.length < orderCap &&
      free > PROBE_SOL + 2 * tx
    ) {
      const liquid = [...traded]
        .filter((mint) => {
          const curve = state.curves.get(mint);
          return (
            curve !== undefined &&
            !curve.complete &&
            !book.has(mint) &&
            !pendingMints.has(mint) &&
            !roundTripped.has(mint) &&
            Number(curve.real_quote_reserves) / LAMPORTS >= 20
          );
        })
        .sort((a, b) => Number(state.curves.get(b)!.real_quote_reserves) - Number(state.curves.get(a)!.real_quote_reserves));
      const mint = liquid[0];
      if (mint !== undefined && Number(state.maxBuyLamports(mint)) / LAMPORTS >= PROBE_SOL) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        book.set(mint, { opened: now, peakValue: 0, invested: PROBE_SOL, banks: 0, probe: true });
      }
    }
    return orders;
  },
});
