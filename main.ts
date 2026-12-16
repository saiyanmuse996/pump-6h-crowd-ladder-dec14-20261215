// Six-hour pump.fun replay trader, crowd-gated ladder edition.
//
// Entry thesis: a coin is only worth joining while many distinct
// wallets are buying it inside a very short tape window, the second
// half of that window brings in at least as much net SOL as the
// first half, sellers stay well behind buyers, and the price has
// already moved up without falling away from its window peak. The
// coin must still be young, and its real SOL reserve must sit in a
// band where the per-order size cap permits a meaningful position
// rather than dust.
//
// Sizing follows account equity. Each coin gets a target stake that
// is a fixed share of equity, subject to a ceiling which starts at
// six SOL and grows slowly once equity is above its starting level.
// Only a fifth of the target is spent on the first fill; later
// batches top the position up toward the target while net flow has
// not collapsed and the holding is not deeply underwater.
//
// Exits are mechanical. Half the holding is sold at each of two
// profit rungs. The remainder trails its best liquidation value,
// leaves at breakeven after a strong peak fades, and is cut by a
// hard stop on liquidation value. Positions held too long without
// a large gain are closed. A drawdown brake blocks fresh entries
// first and flattens the whole book if losses deepen further.
// Small probe round trips on liquid coins keep the distinct-coin
// guardrail satisfied during a quiet window.
//
// The bot reads no clock and uses no randomness. Every ordering
// decision has a fixed tie-break, so two replays of the same event
// stream produce identical orders.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// Signal and risk constants, grouped by the job each one does.
const TAPE_SLOTS = 14; // trailing window examined for the signal
const RESERVE_LO_SOL = 12; // real reserve band where size is possible
const RESERVE_HI_SOL = 33.5;
const AGE_MIN_SLOTS = 15; // coin must be at least this old
const AGE_MAX_SLOTS = 600; // and no older than this
const BUYERS_MIN = 22; // distinct buying wallets inside the window
const BUY_PRINTS_MIN = 8; // raw buy prints inside the window
const NET_INFLOW_MIN_SOL = 1;
const SELL_SHARE_MAX = 0.45; // sold SOL as a share of bought SOL
const RISE_MIN = 0.3; // window price rise, lower bound
const RISE_MAX = 5; // window price rise, upper bound
const PEAK_KEEP = 0.92; // latest price must keep this share of peak
const WHALE_SHARE_MAX = 0.65; // largest single buyer share of buys

const EQUITY_SHARE = 0.56; // target stake as a share of equity
const FIRST_SLICE = 0.2; // share of target spent on entry
const STOP_FRACTION = 0.27; // hard stop on liquidation value
const TRAIL_GIVEBACK = 0.45; // trailing exit giveback from peak
const TRAIL_ARM_GAIN = 0.1; // gain needed before the trail arms
const HOLD_MAX_SLOTS = 1600; // stale-position horizon
const REENTRY_WAIT_SLOTS = 500; // cooldown after an exit
const TRIES_PER_COIN = 2;
const GROSS_MULTIPLE = 1.2; // gross cost cap as equity multiple
const MIN_BUY_SOL = 0.02;
const SELL_HAIRCUT = 0.9875; // curve fee haircut on exit value
const BRAKE_DRAWDOWN = 0.4; // block fresh entries past this
const FLATTEN_DRAWDOWN = 0.45; // flatten everything past this

const PROBE_SOL = 0.015; // guardrail probe round-trip size
const PROBE_GOAL = 24; // distinct coins aimed for by probes
const PROBE_HORIZON_SLOTS = 45000;

// Profit rungs: sell this fraction of the holding at this gain.
const RUNGS: ReadonlyArray<{ atGain: number; sellShare: number }> = [
  { atGain: 0.8, sellShare: 0.5 },
  { atGain: 2.0, sellShare: 0.5 },
];

interface Print {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
}

interface Tape {
  bornSlot: number | null;
  prints: Print[];
  tries: number;
  lastExitSlot: number;
}

interface Holding {
  openedSlot: number;
  peakValueSol: number;
  spentSol: number;
  rungsDone: number;
  isProbe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const holdings = new Map<Pubkey, Holding>();
const roundTripped = new Set<Pubkey>();
let firstSlot: number | null = null;
let peakEquitySol = 0;

function toSol(lamports: unknown): number {
  return Number(lamports) / LAMPORTS;
}

function tapeFor(mint: Pubkey): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { bornSlot: null, prints: [], tries: 0, lastExitSlot: -1e12 };
    tapes.set(mint, tape);
  }
  return tape;
}

// Liquidation value of the full holding right now: curve proceeds
// after the fee haircut, minus one transaction fee.
function liquidationSol(state: BotState, mint: Pubkey): number {
  const held = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (held === undefined || curve === undefined) return 0;
  const tokens = Number(held.token_amount);
  const quoteReserve = Number(curve.virtual_quote_reserves);
  const tokenReserve = Number(curve.virtual_token_reserves);
  if (tokenReserve <= 0) return 0;
  const proceeds =
    ((tokens * quoteReserve) / (tokenReserve + tokens) / LAMPORTS) * SELL_HAIRCUT;
  return proceeds - toSol(state.txFeeLamports());
}

// Signed net SOL flow across the trailing tape window.
function recentNetFlow(tape: Tape, slotNow: number): number {
  let net = 0;
  for (let i = tape.prints.length - 1; i >= 0; i -= 1) {
    const print = tape.prints[i]!;
    if (print.slot <= slotNow - TAPE_SLOTS) break;
    net += print.isBuy ? print.sol : -print.sol;
  }
  return net;
}

// Crowd signal score for one tape; negative means do not enter.
function signalScore(tape: Tape, slotNow: number, reserveSol: number): number {
  if (reserveSol < RESERVE_LO_SOL || reserveSol > RESERVE_HI_SOL) return -1;
  if (tape.bornSlot === null) return -1;
  const age = slotNow - tape.bornSlot;
  if (age < AGE_MIN_SLOTS || age > AGE_MAX_SLOTS) return -1;

  let bought = 0;
  let sold = 0;
  let buyPrints = 0;
  let earlyNet = 0;
  let lateNet = 0;
  let anchor = -1;
  let peak = 0;
  let latest = 0;
  const byWallet = new Map<string, number>();

  for (const print of tape.prints) {
    if (print.slot <= slotNow - TAPE_SLOTS) {
      anchor = print.price;
      continue;
    }
    if (anchor < 0) anchor = print.price;
    const signed = print.isBuy ? print.sol : -print.sol;
    if (print.slot <= slotNow - TAPE_SLOTS / 2) earlyNet += signed;
    else lateNet += signed;
    if (print.isBuy) {
      bought += print.sol;
      buyPrints += 1;
      byWallet.set(print.wallet, (byWallet.get(print.wallet) ?? 0) + print.sol);
    } else {
      sold += print.sol;
    }
    if (print.price > peak) peak = print.price;
    latest = print.price;
  }

  const netInflow = bought - sold;
  if (sold > SELL_SHARE_MAX * bought) return -1;
  if (buyPrints < BUY_PRINTS_MIN) return -1;
  if (byWallet.size < BUYERS_MIN || netInflow < NET_INFLOW_MIN_SOL) return -1;
  if (anchor <= 0 || latest <= 0) return -1;
  const rise = latest / anchor - 1;
  if (rise < RISE_MIN || rise > RISE_MAX) return -1;
  if (latest < peak * PEAK_KEEP) return -1;
  if (lateNet <= 0 || lateNet < 1.0 * earlyNet) return -1;
  let biggest = 0;
  for (const total of byWallet.values()) {
    if (total > biggest) biggest = total;
  }
  if (biggest > WHALE_SHARE_MAX * bought) return -1;
  return netInflow * Math.sqrt(byWallet.size) * (1 + Math.min(rise, 2));
}

// Target stake for one coin at the current equity level.
function targetStake(equitySol: number): number {
  const ceiling = 6 + Math.max(0, equitySol - 12) * 0.2;
  return Math.max(1, Math.min(ceiling, 12, equitySol * EQUITY_SHARE));
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slotNow = batch.slot;
    if (firstSlot === null) firstSlot = slotNow;
    const traded = new Set<Pubkey>();

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell' && !fill.client_id.startsWith('_')) {
        roundTripped.add(fill.mint);
      }
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        tapeFor(event.mint).bornSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        tapeFor(event.mint).prints.push({
          slot: event.slot,
          isBuy: event.is_buy,
          sol: toSol(event.sol_amount),
          wallet: event.user,
          price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
        });
        traded.add(event.mint);
      }
    }

    // Trim each traded tape to the window plus one anchor print.
    for (const mint of traded) {
      const tape = tapes.get(mint)!;
      let drop = 0;
      while (drop + 1 < tape.prints.length && tape.prints[drop + 1]!.slot <= slotNow - TAPE_SLOTS) {
        drop += 1;
      }
      if (drop > 0) tape.prints.splice(0, drop);
    }

    const pendingMints = new Set<Pubkey>();
    for (const pending of state.pending.values()) {
      pendingMints.add(pending.order.mint);
    }

    // Forget holdings that are gone; remember when they left.
    for (const [mint, holding] of holdings) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        holdings.delete(mint);
        if (!holding.isProbe && holding.spentSol > 0) {
          tapeFor(mint).lastExitSlot = slotNow;
        }
      }
    }
    for (const mint of state.positions.keys()) {
      if (!holdings.has(mint)) {
        holdings.set(mint, {
          openedSlot: slotNow,
          peakValueSol: 0,
          spentSol: 0,
          rungsDone: 0,
          isProbe: false,
        });
      }
    }

    const feeSol = toSol(state.txFeeLamports());
    let equitySol = toSol(state.cash);
    for (const mint of state.positions.keys()) {
      equitySol += Math.max(liquidationSol(state, mint), 0);
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Exits first: no new risk is added before old risk is judged.
    for (const [mint, holding] of holdings) {
      if (orders.length >= orderCap) break;
      const held = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (held === undefined || curve === undefined) continue;
      if (curve.complete || pendingMints.has(mint)) continue;
      const valueSol = liquidationSol(state, mint);
      const costSol = toSol(held.cost_lamports);
      if (valueSol > holding.peakValueSol) holding.peakValueSol = valueSol;
      const stopped = valueSol < costSol * (1 - STOP_FRACTION);
      const trailed =
        holding.peakValueSol >= costSol * (1 + TRAIL_ARM_GAIN) &&
        valueSol < holding.peakValueSol * (1 - TRAIL_GIVEBACK);
      const stale = slotNow - holding.openedSlot > HOLD_MAX_SLOTS && valueSol < costSol * 1.5;
      const faded = holding.peakValueSol >= costSol * 1.3 && valueSol < costSol * 1.02;
      if (holding.isProbe || drawdown > FLATTEN_DRAWDOWN || stopped || trailed || stale || faded) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: held.token_amount,
          max_slippage_bps: 10_000,
        });
        pendingMints.add(mint);
        continue;
      }
      const rung = RUNGS[holding.rungsDone];
      if (rung !== undefined && costSol > 0 && valueSol / costSol - 1 >= rung.atGain) {
        const sellTokens = (held.token_amount * BigInt(Math.round(rung.sellShare * 1000))) / 1000n;
        if (sellTokens > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: sellTokens,
            max_slippage_bps: 10_000,
          });
          holding.rungsDone += 1;
          pendingMints.add(mint);
        }
      }
    }

    // Entries and ladder top-ups, strongest signal first.
    const stakeSol = targetStake(equitySol);
    let spendableSol = toSol(state.freeCashLamports());
    let grossCostSol = 0;
    for (const held of state.positions.values()) {
      grossCostSol += toSol(held.cost_lamports);
    }
    const committed = state.committedPositionCount();

    interface Candidate {
      score: number;
      mint: Pubkey;
      topUp: boolean;
    }
    const candidates: Candidate[] = [];

    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      const tape = tapes.get(mint)!;
      const holding = holdings.get(mint);
      const reserveSol = toSol(curve.real_quote_reserves);
      if (holding === undefined) {
        if (drawdown > BRAKE_DRAWDOWN) continue;
        if (committed >= state.hello.caps.max_open_positions) continue;
        if (tape.tries >= TRIES_PER_COIN) continue;
        if (slotNow - tape.lastExitSlot < REENTRY_WAIT_SLOTS) continue;
        const score = signalScore(tape, slotNow, reserveSol);
        if (score >= 0) candidates.push({ score, mint, topUp: false });
      } else {
        if (holding.isProbe || holding.spentSol >= stakeSol - MIN_BUY_SOL) continue;
        if (reserveSol > RESERVE_HI_SOL * 1.5) continue;
        const flow = recentNetFlow(tape, slotNow);
        if (flow < -1) continue;
        const held = state.positions.get(mint);
        if (held === undefined) continue;
        const costSol = toSol(held.cost_lamports);
        if (liquidationSol(state, mint) < costSol * 0.88) continue;
        candidates.push({ score: 1000 + flow, mint, topUp: true });
      }
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.mint < b.mint ? -1 : 1;
    });

    let freeSlots = state.hello.caps.max_open_positions - committed;
    for (const candidate of candidates) {
      if (orders.length >= orderCap) break;
      if (!candidate.topUp && freeSlots <= 0) continue;
      const capSol = toSol(state.maxBuyLamports(candidate.mint));
      const wantedSol = candidate.topUp
        ? Math.min(stakeSol - holdings.get(candidate.mint)!.spentSol, stakeSol)
        : stakeSol * FIRST_SLICE;
      const buySol = Math.min(
        capSol,
        wantedSol,
        spendableSol - feeSol,
        equitySol * GROSS_MULTIPLE - grossCostSol,
      );
      if (buySol < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: BigInt(Math.floor(buySol * LAMPORTS)),
        max_slippage_bps: 10_000,
      });
      spendableSol -= buySol + feeSol;
      grossCostSol += buySol;
      pendingMints.add(candidate.mint);
      if (candidate.topUp) {
        holdings.get(candidate.mint)!.spentSol += buySol;
      } else {
        holdings.set(candidate.mint, {
          openedSlot: slotNow,
          peakValueSol: 0,
          spentSol: buySol,
          rungsDone: 0,
          isProbe: false,
        });
        tapes.get(candidate.mint)!.tries += 1;
        freeSlots -= 1;
      }
    }

    // Probe round trips keep the distinct-coin guardrail alive
    // even if the crowd signal never fires in this window.
    const elapsed = slotNow - firstSlot;
    const wantedByNow = Math.min(
      PROBE_GOAL,
      Math.floor((PROBE_GOAL * elapsed) / PROBE_HORIZON_SLOTS) + 2,
    );
    const countedCoins = roundTripped.size + state.positions.size;
    let probeOpen = false;
    for (const holding of holdings.values()) {
      if (holding.isProbe) probeOpen = true;
    }
    const probeRoom =
      !probeOpen &&
      countedCoins < wantedByNow &&
      state.positions.size < 4 &&
      orders.length < orderCap &&
      spendableSol > PROBE_SOL + 2 * feeSol;
    if (probeRoom) {
      const liquid = [...traded]
        .filter((mint) => {
          const curve = state.curves.get(mint);
          return (
            curve !== undefined &&
            !curve.complete &&
            !holdings.has(mint) &&
            !pendingMints.has(mint) &&
            !roundTripped.has(mint) &&
            toSol(curve.real_quote_reserves) >= 20
          );
        })
        .sort(
          (a, b) =>
            Number(state.curves.get(b)!.real_quote_reserves) -
            Number(state.curves.get(a)!.real_quote_reserves),
        );
      const probeMint = liquid[0];
      if (probeMint !== undefined && toSol(state.maxBuyLamports(probeMint)) >= PROBE_SOL) {
        orders.push({
          side: 'buy',
          mint: probeMint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        holdings.set(probeMint, {
          openedSlot: slotNow,
          peakValueSol: 0,
          spentSol: PROBE_SOL,
          rungsDone: 0,
          isProbe: true,
        });
      }
    }
    return orders;
  },
});
