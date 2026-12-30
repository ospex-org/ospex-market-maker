import { orderHash, packNonce, signOrder, signStop, type OspexOrder, type TypedDataSigner } from '@ospex/rules';
import { getAddress, type Address, type Hex } from 'viem';

import { GAME_STATUS, type BettingSet, type Fill, type GameIdentity, type LineKey } from '../chain/index.js';
import { orderToWire, type CourierClient, type HandOff, type OrderRecord, type PostAnswer, type StopResult } from '../courier/index.js';
import type { OperationRead } from '../hold/journal.js';
import { HAND_STEP, judgeHold } from '../hold/release.js';
import { budgetOf, capMessage, consumedSinceTrip, droppedAboveFinal, evaluateCap, freezeTrip, frozenRoom, isAdmittedAtCap, matchedTotal, type CapTrip } from '../policy/cap.js';
import { filledByHash, filledFinal, fillIdentity, isReleased, keepsBound, lineBookAt, lineId, lineOfFill, lotFloor, minimumFillFor, remaining, sideRoom, withCandidate, type LineBook, type Reservation } from '../policy/ledger.js';
import { checkMoney, type MoneyAnswer } from '../policy/money.js';
import type { Fraction, Market, MarketPrice, MarketRefusal, ServedNumbers, SideIndex } from '../policy/price.js';
import { chooseLowest, type TieAnswer, type Tied } from '../policy/tie.js';
import { printLifecycle, type EventWriter } from '../records/index.js';
import type { Settings } from '../settings/index.js';
import { fillLineWriter, recordDropped, recordFills, type MakerState, type StoredReservation, type StoredTrip } from '../state/v3/index.js';
import type { PhaseOutcome } from './budget.js';
import { asReservation, bookOf, decide, isOnMarket, isAtPrice, isPending, isReplaced, lineOfStored, marketSideKey, sideOf, type ChosenGame, type NumberGone, type StopReason, type StopWanted, type Want, type WantKind } from './decide.js';
import { runReport, type Episodes } from './episodes.js';
import { readInventory } from './inventory.js';
import { MS_PER_SECOND, OWN_GRANT, STOP_BATCH } from './limits.js';
import { distinctLines, lineOfPrice, marketOf, priceGame, scorerOf } from './markets.js';
import { ageSecondsOf, marketIdOf, MICROS, notPulledDetail, numberText, outcomeOf, stampsText, type Gone, type PriceSeen, type PullOutcome, type Unpriced, type Withdrawal } from './numbers.js';
import type { BlockMark, GameOddsRead, ReadInput, ReadResult } from './reads.js';
import { fillSettlement, marketKey, OUTCOME, type MarketAt } from './settle.js';

/** The courier as the pass uses it: post, stop, a record by hash, a game's and a market's pages, and the status. */
export type CourierPort = Pick<CourierClient, 'post' | 'stop' | 'record' | 'bookGame' | 'bookMarket' | 'status'>;

/** What a pass needs from outside: the settings and set, the typed-data signer, the courier, the read phase, the records. */
export interface PassDeps {
  settings: Settings;
  set: BettingSet;
  signer: TypedDataSigner;
  courier: CourierPort;
  /** Runs one read phase under the pass's budget, from the pass's start on the monotonic clock. */
  read: (input: ReadInput, started: number) => Promise<PhaseOutcome>;
  writer: EventWriter;
  episodes: Episodes;
  save: (state: MakerState) => void;
  /** The operation journal's current operation for a hold: read, never written, by the maker. */
  journal: (holdId: string) => OperationRead;
  /** The fill identities the event log holds. */
  logged: Set<string>;
  now: () => Date;
  monotonic: () => number;
  out: { write(text: string): unknown };
}

/** The start's stops: whether the book's inventory is read, and the hashes the start stops that still have no answer. */
export interface StartStops {
  inventory: 'pending' | 'done';
  /** Every hash the start stops, by lowercase hash, until its stop has a known answer. */
  open: Set<string>;
  /** Hashes the book lists for the account that the state does not hold, by lowercase hash. */
  unknown: Map<string, Hex>;
}

/** What the loop keeps between passes in memory: never a reason to sign, only to wait, to order or to skip a repeat. */
/** A quote held back: what names it in an event, why it was first held back, and since when by the maker's clock. */
export interface HeldBack {
  named: Record<string, unknown>;
  reason: StopReason;
  sinceMs: number;
}

export interface LoopMemory {
  passId: number;
  /** The highest header a pass has used: headers never go backwards. */
  lastHeader: bigint;
  /** The newest courier block the maker has seen: a post's received block or a book page's block. */
  watermark: bigint;
  identities: Map<bigint, GameIdentity>;
  /** Each game's last decided tie: tied or not. A row that could not be read keeps it. */
  tied: Map<bigint, boolean>;
  /** Each game's last feed earliest start, in seconds. */
  matchTimes: Map<bigint, bigint>;
  /** Each market's last priced numbers, by game and market, while its game is on the open list. */
  prices: Map<string, PriceSeen>;
  /** Each market with no number to quote from, by game and market, while its game is on the open list. */
  gone: Map<string, Gone>;
  /** Each market's refusals as last recorded, by game and market: recorded again only when they change. */
  refused: Map<string, string>;
  /** A side that lost a clock race, with the header that lost: signed again only from a newer one. */
  lostRace: Map<string, bigint>;
  /** Hashes stopped, ended or refused, with their expiry: never signed again while they could still be made. */
  spent: Map<string, bigint>;
  /** The games known to have ended, each with its status at the end. */
  ended: Map<bigint, number>;
  /** The market sides whose quotes were stopped to be replaced, with why, until a quote is signed there. */
  replacing: Map<string, WantKind>;
  /** The orders signed by this process whose post has no known answer, by hash: replayed as they are, never re-signed. */
  signatures: Map<string, { order: OspexOrder; signature: Hex }>;
  /** The quotes with no known answer that are not posted again, by hash: each until the maker posts it again, its answer is known or it leaves the ledger. */
  heldBack: Map<string, HeldBack>;
  /** Hashes a stop refused: a fault in the maker's records, counted until their expiry and never sent in a stop again. */
  stopRefused: Set<string>;
  /** The lines recorded done. */
  doneLines: Set<string>;
  /** The start's stops, made at each process's first complete pass: nothing is signed until each is answered. */
  start: StartStops;
}

export function freshMemory(): LoopMemory {
  return {
    passId: 0,
    lastHeader: 0n,
    watermark: 0n,
    identities: new Map(),
    tied: new Map(),
    matchTimes: new Map(),
    prices: new Map(),
    gone: new Map(),
    refused: new Map(),
    lostRace: new Map(),
    spent: new Map(),
    ended: new Map(),
    replacing: new Map(),
    signatures: new Map(),
    heldBack: new Map(),
    stopRefused: new Set(),
    doneLines: new Set(),
    start: { inventory: 'pending', open: new Set(), unknown: new Map() },
  };
}

/** A pass's account of itself, for the loop. `waitFor` is the courier block a replacement waits for, or null. */
export interface PassReport {
  kind: 'complete' | 'incomplete';
  detail: string;
  waitFor: bigint | null;
  stopped: number;
  signed: number;
  posted: number;
}

/** The statuses at which a game has ended: scored, voided or released. */
const ENDED: ReadonlySet<number> = new Set([GAME_STATUS.scored, GAME_STATUS.voided, GAME_STATUS.released]);

/** The final block before any is seen: below every block, so every fill is above it. */
const NO_FINAL_BLOCK = -1n;

/** The markets in the order a game's prices are read. */
const MARKET_ORDER: readonly Market[] = ['moneyline', 'spread', 'total'];

const lower = (h: Hex): string => h.toLowerCase();
const sideKeyOf = (line: LineKey, side: number): string => `${lineId(line)}:${side}`;

/** A kept trip as the cap reads it, from the state. */
export function tripOf(stored: StoredTrip | null): CapTrip | null {
  if (stored === null) return null;
  return {
    threshold: stored.threshold,
    matchedAtTrip: stored.matchedAtTrip,
    residualAtTrip: stored.residualAtTrip,
    tripBlock: { number: stored.tripBlockNumber, hash: stored.tripBlockHash },
    allotments: new Map(stored.allotments.map((a) => [a.key, a.amount])),
  };
}

/** A trip as the state keeps it. */
export function storedTrip(trip: CapTrip): StoredTrip {
  return {
    threshold: trip.threshold,
    matchedAtTrip: trip.matchedAtTrip,
    residualAtTrip: trip.residualAtTrip,
    tripBlockNumber: trip.tripBlock.number,
    tripBlockHash: trip.tripBlock.hash,
    allotments: [...trip.allotments].map(([key, amount]) => ({ key, amount })),
  };
}

/** A courier record's state for the ledger: resting is live; any end is stopped, never live. */
export function stateOfRecord(record: OrderRecord): StoredReservation['state'] {
  return record.ended === null && record.state === 'resting' ? 'live' : 'stopped';
}

/** A stop's result for the ledger: a known stop with no hand-off is stopped, with one handed off; a refusal stays stopping. */
export function stateOfStop(result: StopResult): StoredReservation['state'] {
  if (result.status === 'refused') return 'stopping';
  return result.handOff === null ? 'stopped' : 'handedOff';
}

/** A block named by number and hash, as text for an event. */
function blockText(block: { number: bigint; hash: Hex } | null): { number: string; hash: Hex } | null {
  return block === null ? null : { number: block.number.toString(), hash: block.hash };
}

/** A stop's hand-off, as text for an event. */
function handOffText(handOff: HandOff | null): Record<string, unknown> | null {
  return handOff === null ? null : { txHash: handOff.txHash, state: handOff.state, bet: handOff.bet, block: blockText(handOff.block) };
}

/** Whether a stored quote is up at the courier, or could be: live, or with its post's or its stop's answer not known. */
function isUp(s: StoredReservation): boolean {
  return s.state === 'live' || isPending(s);
}

/** What a quote's pull came to, as text for an event. */
function pullText(came: PullOutcome): Record<string, unknown> {
  return came.outcome === 'handedOff' ? { ...came, handOff: handOffText(came.handOff) } : { ...came };
}

/**
 * One pass, in this order: the courier's published reporters; the read phase under its budget; the header
 * order; the fills; the numbers read; the reservations reconciled and released; the tie and the prices; the cap at the
 * reconciled cut; the decision; the stops and their answers; every signature signed and recorded before the first post;
 * the posts and their answers; then a courier block seen after the stops' answers, for the immediate pass. An unreadable
 * status, an incomplete read or a header behind signs nothing, stops the quotes of every market it knows to have no
 * number, sends the stops still unanswered again, and keeps every counted signature counted.
 */
export async function runPass(state0: MakerState, memory: LoopMemory, deps: PassDeps): Promise<{ state: MakerState; report: PassReport }> {
  memory.passId += 1;
  const started = deps.monotonic();
  const work = new PassWork(state0, memory, deps);
  const status = await deps.courier.status();
  if (status.kind !== 'status') {
    deps.episodes.notWorking('courier', `the status read was ${status.kind}`);
    return work.incomplete(`the courier's status: ${status.kind}`, []);
  }
  deps.episodes.working('courier');
  const phase = await deps.read(work.readInput(status.reporters), started);
  if (phase.kind === 'incomplete') {
    deps.episodes.notWorking('chain', `${phase.detail} (${phase.elapsedMs} ms)`);
    return work.incomplete(phase.detail, phase.odds);
  }
  const r = phase.result;
  if (r.H.number < memory.lastHeader || r.H.number < memory.watermark) {
    deps.episodes.notWorking('chain', `the header ${r.H.number} is behind the last header ${memory.lastHeader} or the courier's block ${memory.watermark}`);
    return work.incomplete('the header is behind', r.odds);
  }
  deps.episodes.working('chain');
  return work.complete(r);
}

/** A signature made this pass, waiting for its post. */
interface Signed {
  stored: StoredReservation;
  order: OspexOrder;
  signature: Hex;
}

/** One pass's work, on its own copy of the reservations, saved whole at each step that changes them. */
class PassWork {
  state: MakerState;
  res: StoredReservation[];
  readonly #memory: LoopMemory;
  readonly #deps: PassDeps;
  /** The newest courier block seen after the last stop's or end's answer this pass, or null. */
  #blockAfterAnswers: bigint | null = null;
  /** Whether a stop this pass, of a quote to be replaced, was answered. */
  #replacedAnswered = false;
  /** The numbers this pass took from their markets. */
  readonly #withdrawn: Withdrawal[] = [];
  /** What each stop sent this pass came to, by lowercase hash. */
  readonly #outcomes = new Map<string, PullOutcome>();
  /** The hold's current operation, read once from the journal for this pass; null where there is no hold. */
  readonly #operation: OperationRead | null;

  constructor(state: MakerState, memory: LoopMemory, deps: PassDeps) {
    this.state = state;
    this.res = [...state.reservations];
    this.#memory = memory;
    this.#deps = deps;
    this.#operation = state.hold === null ? null : deps.journal(state.hold.id);
  }

  /** The read phase's input, from the state and the loop's memory. */
  readInput(published: Address[]): ReadInput {
    const s = this.state;
    const finalNumber = s.finalSeen?.number ?? NO_FINAL_BLOCK;
    const fillsOpen = s.fills.filter((f) => f.canonical && !this.#memory.ended.has(f.fill.gameId));
    const openBlocks = new Map<string, BlockMark>();
    for (const f of s.fills) if (f.canonical && f.fill.blockNumber > finalNumber) openBlocks.set(lower(f.fill.blockHash), { number: f.fill.blockNumber, hash: f.fill.blockHash });
    return {
      passId: this.#memory.passId,
      set: this.#deps.set,
      account: this.#deps.settings.account,
      cursorNext: s.cursor.next,
      finalSeen: s.finalSeen,
      trackedGames: [...new Set([...s.reservations.map((x) => x.gameId), ...fillsOpen.map((f) => f.fill.gameId)])],
      heldLines: distinctLines([...s.reservations.map(lineOfStored), ...fillsOpen.map((f) => lineOfFill(f.fill))]),
      pricedLines: distinctLines([...this.#memory.prices.values()].map((seen) => lineOfPrice(this.#deps.set, seen.gameId, seen.price))),
      openFillBlocks: [...openBlocks.values()],
      identities: [...this.#memory.identities.values()],
      published,
      marginBps: this.#deps.settings.marginBps,
      holdTx: this.#operation?.kind === 'recorded' ? this.#operation.txHash : null,
      handOffTxs: s.reservations.flatMap((x) => (x.state === 'handedOff' && x.handOffTx !== null ? [x.handOffTx] : [])),
      settling: this.#settling(),
    };
  }

  /** The ended games with canonical fills whose `gameEnded` line is not written yet, each with those fills. */
  #unsettled(): Array<{ gameId: bigint; status: number; fills: Fill[] }> {
    const done = new Set(this.state.settled.map((s) => s.gameId));
    const out: Array<{ gameId: bigint; status: number; fills: Fill[] }> = [];
    for (const [gameId, status] of this.#memory.ended) {
      if (done.has(gameId)) continue;
      const fills = this.state.fills.filter((f) => f.canonical && f.fill.gameId === gameId).map((f) => f.fill);
      if (fills.length > 0) out.push({ gameId, status, fills });
    }
    return out;
  }

  /** The markets whose outcome the next read asks: those of scored games with fills not yet settled, each once. */
  #settling(): MarketAt[] {
    const markets = new Map<string, MarketAt>();
    for (const g of this.#unsettled()) {
      if (g.status !== GAME_STATUS.scored) continue;
      for (const f of g.fills) markets.set(marketKey(f), { gameId: f.gameId, scorer: f.scorer, lineTicks: f.lineTicks });
    }
    return [...markets.values()];
  }

  /**
   * Each ended game's settlement, written once: a scored game's fills on their markets' outcomes read at the final
   * tip, a voided or released game's fills as Void, zero net. A game whose every market has no outcome yet waits for a
   * later pass. The line is written before the game is kept as settled in the state.
   */
  #settleGames(r: ReadResult): void {
    const outcomes = new Map(r.outcomes.map((o) => [marketKey(o), o.outcome]));
    const added: MakerState['settled'] = [];
    for (const g of this.#unsettled()) {
      const outcomeOf = (f: Fill): number | null => (g.status === GAME_STATUS.scored ? (outcomes.get(marketKey(f)) ?? null) : OUTCOME.void);
      const rows = g.fills.map((f) => {
        const outcome = outcomeOf(f);
        return { f, outcome, settled: outcome === null ? null : fillSettlement(f, outcome) };
      });
      if (rows.some((x) => x.settled === null)) continue;
      this.#deps.writer.write('gameEnded', {
        gameId: g.gameId.toString(),
        status: g.status,
        finalTip: r.finalTip.number.toString(),
        fills: rows.map(({ f, outcome, settled }) => ({
          identity: fillIdentity(f),
          scorer: f.scorer,
          lineTicks: f.lineTicks,
          positionType: f.makerPositionType,
          outcome,
          result: settled?.result ?? null,
          net: settled?.net.toString() ?? null,
        })),
      });
      added.push({ gameId: g.gameId });
    }
    if (added.length > 0) this.state = { ...this.state, settled: [...this.state.settled, ...added] };
  }

  /**
   * An incomplete pass, with the odds it had read before it ended: the quotes of every market with no number to quote from
   * are stopped, the stops still unanswered are sent again, and nothing is signed.
   */
  async incomplete(detail: string, odds: readonly GameOddsRead[]): Promise<{ state: MakerState; report: PassReport }> {
    const hold = this.state.hold;
    if (hold !== null) this.#deps.episodes.recordsHeld(hold.id, hold.lastRead ?? 'nothing read yet');
    this.#keepNumbers(odds);
    const stopped = await this.#stopAndTell(this.#pulls());
    await this.blockAfterStops();
    return { state: this.state, report: { kind: 'incomplete', detail, waitFor: null, stopped, signed: 0, posted: 0 } };
  }

  /** A complete pass, from its read. */
  async complete(r: ReadResult): Promise<{ state: MakerState; report: PassReport }> {
    const m = this.#memory;
    const { settings, set } = this.#deps;
    m.lastHeader = r.H.number;
    for (const g of r.identities) m.identities.set(g.gameId, g);
    for (const g of r.cut.offList) if (ENDED.has(g.status)) m.ended.set(g.gameId, g.status);
    for (const [hash, expiry] of m.spent) if (expiry <= r.H.timestamp) m.spent.delete(hash);
    this.#recordFills(r);
    this.#settleGames(r);
    this.#keepNumbers(r.odds);
    this.#keepTies(r);
    await this.#reconcile(r);
    const startStops = await this.#startInventory(r);
    this.#hold(r);
    const chosen = this.#gamesToQuote(r);
    const trip = this.#cap(r);
    const decision = decide(
      {
        set,
        life: settings.life,
        passSeconds: settings.passSeconds,
        lineThreshold: settings.lineThreshold,
        hTime: r.H.timestamp,
        finalTipNumber: r.finalTip.number,
        cut: r.cut,
        chosen,
        untied: this.#untied(r),
        reservations: this.res,
        fills: this.state.fills,
        replacing: m.replacing,
      },
      this.#counted(),
    );
    for (const line of decision.done) this.#lineDone(line);
    const starting = new Set(startStops.map((s) => lower(s.hash)));
    const decided = [...decision.stops.filter((s) => !starting.has(lower(s.hash))), ...startStops];
    const named = new Set(decided.map((s) => lower(s.hash)));
    const stopped = await this.#stopAndTell([...decided, ...this.#pulls().filter((s) => !named.has(lower(s.hash)))]);
    const signed = await this.#signAll(r, decision.wants, trip);
    const posted = await this.#postAll(r, signed);
    const block = await this.blockAfterStops();
    this.state = { ...this.state, finalSeen: { number: r.finalTip.number, hash: r.finalTip.hash }, reservations: this.res };
    this.#deps.save(this.state);
    const waitFor = this.#replacedAnswered ? block : null;
    return { state: this.state, report: { kind: 'complete', detail: '', waitFor, stopped, signed: signed.length, posted } };
  }

  /** Every signature that can still fill, as the ledger counts it, its fills rebuilt from the canonical fills. */
  #counted(): Reservation[] {
    const filled = filledByHash(this.state.fills);
    return this.res.map((s) => asReservation(s, filled.get(lower(s.orderHash)) ?? 0n));
  }

  #save(): void {
    this.state = { ...this.state, reservations: this.res };
    this.#deps.save(this.state);
  }

  #set(hash: Hex, change: Partial<StoredReservation>): void {
    this.res = this.res.map((s) => (lower(s.orderHash) === lower(hash) ? { ...s, ...change } : s));
  }

  #drop(hash: Hex, expiry: bigint): void {
    this.#tellHeldBackOver(hash, 'released');
    this.res = this.res.filter((s) => lower(s.orderHash) !== lower(hash));
    this.#memory.spent.set(lower(hash), expiry);
    this.#memory.signatures.delete(lower(hash));
  }

  /** The fills of a pass: dropped blocks marked first, then the fills read recorded before the cursor moves, then finality. */
  #recordFills(r: ReadResult): void {
    const { writer, logged, now, save } = this.#deps;
    const fillDeps = { writer: fillLines(writer, r, this.#deps), logged, now, save };
    let state = this.state;
    const dropped = r.blocks.filter((b) => !b.onChain);
    let next = r.cursorNext;
    if (dropped.length > 0) {
      const commonCut = dropped.reduce((low, b) => (b.number < low ? b.number : low), r.H.number) - 1n;
      const gone = new Set(dropped.map((b) => `${b.number}:${lower(b.hash)}`));
      state = recordDropped(state, commonCut, (n, h) => !gone.has(`${n}:${lower(h)}`), fillDeps);
      if (commonCut + 1n < next) next = commonCut + 1n;
    }
    for (const s of r.skipped) writer.write('skip', { identity: fillIdentity(s), orderHash: s.orderHash, takingOrderHash: s.takingOrderHash, reason: s.reason, blockNumber: s.blockNumber.toString() });
    const finalBefore = state.finalSeen?.number ?? NO_FINAL_BLOCK;
    state = recordFills(state, r.matched, next, fillDeps);
    for (const f of state.fills) {
      const n = f.fill.blockNumber;
      if (f.canonical && n > finalBefore && n <= r.finalTip.number) writer.write('fillFinal', { identity: fillIdentity(f.fill), finalTip: r.finalTip.number.toString() });
    }
    this.state = { ...state, reservations: this.res };
  }

  /**
   * Keeps what the odds read say of each market: a priced number replaces the last one, and a refusal takes it away. Then
   * takes away each number too old to quote from, where a quote is up or unanswered. A number taken away is told once the
   * pass's stops are answered, and nothing more is written of its market until it has a number to quote from again, which is
   * written here.
   */
  #keepNumbers(odds: readonly GameOddsRead[]): void {
    const m = this.#memory;
    const readAtMs = this.#deps.now().getTime();
    for (const { gameId, answer } of odds) {
      if (answer.kind !== 'odds') continue;
      for (const p of priceGame(answer, this.#deps.settings.marginBps)) {
        const id = marketIdOf(gameId, p.market);
        const read = answer[p.market];
        const gone = m.gone.get(id);
        const was = m.prices.get(id);
        if (p.kind === 'priced' && read !== null) {
          const seen: PriceSeen = { gameId, key: answer.gameId, price: p, at: read.at, readAtMs };
          m.prices.set(id, seen);
          this.#recordRefusals(gameId, p);
          if (gone === undefined || this.#tooOld(seen)) continue;
          if (gone.was !== null) this.#tellBack(gone, gone.was, seen);
          m.gone.delete(id);
        } else if (p.kind === 'refused') {
          m.prices.delete(id);
          if (gone === undefined && was !== undefined) {
            this.#withdraw(id, was, 'noNumber', { refusal: p.reason, boardReason: read?.noNumberReason ?? null, served: p.served, at: read?.at ?? null });
          } else if (gone === undefined || gone.was === null) {
            m.gone.set(id, { gameId, why: 'noNumber', sinceMs: gone?.sinceMs ?? readAtMs, was: null });
            this.#recordRefusals(gameId, p);
          }
        }
      }
    }
    for (const s of this.res) {
      const id = this.#marketIdOfStored(s);
      if (id !== null && isUp(s)) this.#judgeAge(id);
    }
  }

  /** Whether a number is older than the operator's ceiling, by the board's fetch; never while the ceiling is off. */
  #tooOld(seen: PriceSeen): boolean {
    const { settings, now } = this.#deps;
    return settings.stalenessCeilingSeconds !== null && ageSecondsOf(seen, now().getTime()) > settings.stalenessCeilingSeconds;
  }

  /** Takes a market's last number away once it is too old to quote from, unless one was taken away and is not back. */
  #judgeAge(id: string): void {
    const seen = this.#memory.prices.get(id);
    const told = (this.#memory.gone.get(id)?.was ?? null) !== null;
    if (seen !== undefined && this.#tooOld(seen) && !told) this.#withdraw(id, seen, 'stale', null);
  }

  /** Takes a market's number away: its quotes are stopped and none is signed there until a number is back. */
  #withdraw(id: string, was: PriceSeen, why: NumberGone, now: Unpriced | null): void {
    const nowMs = this.#deps.now().getTime();
    this.#memory.gone.set(id, { gameId: was.gameId, why, sinceMs: nowMs, was });
    this.#withdrawn.push({ was, why, ageSeconds: ageSecondsOf(was, nowMs), now });
  }

  /** What names a market in an event, in the order a count reads it: the league, null before a complete pass has read its game, then the market and the game. */
  #marketNamed(gameId: bigint, market: Market | null): Record<string, unknown> {
    return { league: this.#memory.identities.get(gameId)?.league ?? null, market, gameId: gameId.toString() };
  }

  /** A market has a number to quote from again: written once, with why it had none, the one before it and how long it was gone. */
  #tellBack(gone: Gone, was: PriceSeen, seen: PriceSeen): void {
    this.#deps.writer.write('numberBack', {
      ...this.#marketNamed(seen.gameId, seen.price.market),
      key: seen.key,
      reason: gone.why,
      goneAt: new Date(gone.sinceMs).toISOString(),
      goneSeconds: Math.floor((seen.readAtMs - gone.sinceMs) / MS_PER_SECOND),
      was: numberText(was),
      now: numberText(seen),
    });
  }

  /** The market a stored quote is on, by its scorer; null for a scorer outside the set. */
  #marketOfStored(s: StoredReservation): Market | null {
    return marketOf(this.#deps.set, getAddress(s.scorer));
  }

  /** The key of the market a stored quote is on; null for a scorer outside the set. */
  #marketIdOfStored(s: StoredReservation): string | null {
    const market = this.#marketOfStored(s);
    return market === null ? null : marketIdOf(s.gameId, market);
  }

  /** Why the market a stored quote is on has no number to quote from, or null where it has one. */
  #goneFor(s: StoredReservation): NumberGone | null {
    return this.#memory.gone.get(this.#marketIdOfStored(s) ?? '')?.why ?? null;
  }

  /**
   * Whether a stored quote is one the maker still quotes: its game open and tied, and its line and tick those of the
   * number its market is quoted from, which is not too old at this moment.
   */
  #isStillQuoted(r: ReadResult, s: StoredReservation): boolean {
    const m = this.#memory;
    const id = this.#marketIdOfStored(s);
    const seen = id === null || m.gone.has(id) ? undefined : m.prices.get(id);
    return seen !== undefined && !this.#tooOld(seen) && isAtPrice(s, seen.price) && !this.#untied(r).includes(s.gameId);
  }

  /** Why a quote is held back, in a stop's words, by the last number of its market. */
  #heldBackFor(r: ReadResult, s: StoredReservation, seen: PriceSeen | undefined): StopReason {
    if (this.#untied(r).includes(s.gameId)) return 'game';
    const gone = this.#goneFor(s);
    if (gone !== null || seen === undefined) return gone ?? 'noNumber';
    if (this.#tooOld(seen)) return 'stale';
    return seen.price.lineTicks === s.lineTicks ? 'move' : 'oldLine';
  }

  /**
   * A quote with no known answer that this process signed is not posted again: written when it is first held back, with
   * its market's last number, and not again until that is over.
   */
  #tellHeldBack(r: ReadResult, s: StoredReservation): void {
    const m = this.#memory;
    const hash = lower(s.orderHash);
    if (!m.signatures.has(hash) || m.heldBack.has(hash)) return;
    const seen = m.prices.get(this.#marketIdOfStored(s) ?? '');
    const held: HeldBack = { named: { ...this.#marketNamed(s.gameId, this.#marketOfStored(s)), orderHash: s.orderHash }, reason: this.#heldBackFor(r, s, seen), sinceMs: this.#deps.now().getTime() };
    m.heldBack.set(hash, held);
    this.#deps.writer.write('quoteHeldBack', {
      ...held.named,
      reason: held.reason,
      side: sideOf(s),
      lineTicks: s.lineTicks,
      oddsTick: s.oddsTick,
      stake: s.riskAmount.toString(),
      expiry: s.expiry.toString(),
      now: seen === undefined ? null : numberText(seen),
    });
  }

  /**
   * A quote is no longer held back: written once, with how that ended and how long it was held. Nothing for a quote that
   * was not. A write takes time, so a quote posted again is told after its post, never between the check and the post.
   */
  #tellHeldBackOver(orderHash: Hex, ended: 'postedAgain' | 'answered' | 'released'): void {
    const m = this.#memory;
    const held = m.heldBack.get(lower(orderHash));
    if (held === undefined) return;
    m.heldBack.delete(lower(orderHash));
    const { writer, now } = this.#deps;
    writer.write('quoteHeldBackOver', { ...held.named, reason: held.reason, ended, heldAt: new Date(held.sinceMs).toISOString(), heldSeconds: Math.floor((now().getTime() - held.sinceMs) / MS_PER_SECOND) });
  }

  /** The live quotes on every market with no number to quote from, each to be stopped with why. */
  #pulls(): StopWanted[] {
    return this.res.flatMap((s) => {
      const reason = s.state === 'live' ? this.#goneFor(s) : null;
      return reason === null ? [] : [{ hash: s.orderHash, reason }];
    });
  }

  /**
   * Sends the pass's stops, then tells what they came to where a market has no number to quote from: one line for each
   * number taken away this pass, with every quote its market had up or unanswered; and one for each quote so pulled that
   * the courier refused to stop or did not answer for.
   */
  async #stopAndTell(stops: readonly StopWanted[]): Promise<number> {
    const { set, writer, out } = this.#deps;
    const up = this.res.filter(isUp);
    const gone = this.#withdrawn.map((w) => ({ w, quotes: up.filter((s) => isOnMarket(s, w.was.gameId, scorerOf(set, w.was.price.market))) }));
    const named = new Set(stops.map((s) => lower(s.hash)));
    const pulled = new Set([...gone.flatMap((g) => g.quotes), ...up.filter((s) => named.has(lower(s.orderHash)) && this.#goneFor(s) !== null)]);
    const stopped = await this.sendStops(stops);
    const filled = filledByHash(this.state.fills);
    const full = new Set(this.#counted().filter((c) => remaining(c) === 0n).map((c) => lower(c.orderHash)));
    const cameTo = (s: StoredReservation): PullOutcome => {
      const hash = lower(s.orderHash);
      if (full.has(hash)) return { outcome: 'filled' };
      return this.#outcomes.get(hash) ?? (this.#memory.stopRefused.has(hash) ? { outcome: 'refused', code: null } : { outcome: 'notReached' });
    };
    const told = (s: StoredReservation): Record<string, unknown> => ({
      orderHash: s.orderHash,
      expiry: s.expiry.toString(),
      stake: s.riskAmount.toString(),
      filled: (filled.get(lower(s.orderHash)) ?? 0n).toString(),
      ...pullText(cameTo(s)),
    });
    for (const { w, quotes } of gone) {
      writer.write('numberWithdrawn', {
        ...this.#marketNamed(w.was.gameId, w.was.price.market),
        key: w.was.key,
        reason: w.why,
        refusal: w.now?.refusal ?? null,
        boardReason: w.now?.boardReason ?? null,
        ageSeconds: w.ageSeconds,
        was: numberText(w.was),
        now: w.now === null ? null : { served: w.now.served, stamps: w.now.at === null ? null : stampsText(w.now.at) },
        pulled: quotes.map(told),
      });
    }
    for (const s of pulled) {
      const { outcome } = cameTo(s);
      if (outcome !== 'refused' && outcome !== 'notReached') continue;
      const detail = notPulledDetail(s.orderHash, s.expiry);
      writer.write('quoteNotPulled', { ...this.#marketNamed(s.gameId, this.#marketOfStored(s)), reason: this.#goneFor(s), ...told(s), detail });
      printLifecycle('quote not pulled', detail, out);
    }
    return stopped;
  }

  /**
   * Each post with no known answer is read back by its hash; a 404 resolves nothing, and an order this process signed
   * is then posted again as it is, under the same hash, only while the maker still quotes that line and tick. One not
   * posted again stays counted, and its market waits, until it is released. Then each reservation released at this cut,
   * or wholly filled with every fill of it at or under the final tip, leaves the ledger.
   */
  async #reconcile(r: ReadResult): Promise<void> {
    const { courier } = this.#deps;
    this.res = this.res.map((s) => (s.state === 'posting' ? { ...s, state: 'unresolved' } : s));
    for (const s of this.res.filter((x) => x.state === 'unresolved')) {
      const answer = await courier.record(s.orderHash);
      if (answer.kind === 'record') this.#settle(s, stateOfRecord(answer.record));
      else if (answer.kind === 'stoppedAhead') this.#settle(s, 'stopped');
      else {
        const kept = this.#isStillQuoted(r, s) ? this.#memory.signatures.get(lower(s.orderHash)) : undefined;
        if (answer.kind === 'unknown' && kept === undefined) this.#tellHeldBack(r, s);
        if (answer.kind === 'unknown' && kept !== undefined) {
          const again = await courier.post('rest', kept.order, kept.signature);
          this.#tellHeldBackOver(s.orderHash, 'postedAgain');
          this.#typePost(r, s, again);
        }
      }
    }
    const final = new Set(r.handOffsFinal.map(lower));
    for (const s of this.res) if (s.state === 'handedOff' && s.handOffTx !== null && final.has(lower(s.handOffTx))) this.#set(s.orderHash, { handOffFinal: true });
    const view = { headerNumber: r.H.number, finalTipTime: r.finalTip.timestamp, finalVersion: r.cut.versionAtFinalTip };
    for (const c of this.#counted()) {
      const filledAndFinal = remaining(c) === 0n && c.state !== 'unresolved' && filledFinal(this.state.fills, c.orderHash, r.finalTip.number);
      if (isReleased(c, view) || filledAndFinal) this.#drop(c.orderHash, c.expiry);
    }
    this.#save();
  }

  /** A signature whose post is now answered: live, or ended and never live. */
  #settle(s: StoredReservation, state: StoredReservation['state']): void {
    this.#tellHeldBackOver(s.orderHash, 'answered');
    this.#set(s.orderHash, { state, courierBlockAfterStop: null });
    this.#memory.signatures.delete(lower(s.orderHash));
    if (state !== 'live') {
      this.#memory.spent.set(lower(s.orderHash), s.expiry);
      this.#blockAfterAnswers = null;
    }
  }

  /**
   * At a process's first complete pass: the book's inventory for every open game and every game the state holds. Each
   * quote the state holds live, or the book lists, is stopped; each listed hash the state does not hold is kept apart and
   * stopped with them. Each of those, and each quote already stopping, must have a known answer before anything is
   * signed. An inventory not read whole is tried again at the next complete pass. Returns the state's quotes to stop.
   */
  async #startInventory(r: ReadResult): Promise<Array<{ hash: Hex; reason: StopReason }>> {
    const m = this.#memory;
    if (m.start.inventory === 'done') return [];
    const { courier, settings, writer, out } = this.#deps;
    const games = [...new Set([...r.cut.openGames.map((g) => g.gameId), ...this.res.map((s) => s.gameId)])];
    const inventory = await readInventory(courier, games, settings.account);
    if (inventory.block > m.watermark) m.watermark = inventory.block;
    if (inventory.kind === 'incomplete') {
      writer.write('startStops', { state: 'incomplete', detail: inventory.detail, pages: inventory.pages });
      return [];
    }
    m.start.inventory = 'done';
    const listed = new Set(inventory.quotes.map((q) => lower(q.hash)));
    const held = new Set(this.res.map((s) => lower(s.orderHash)));
    for (const q of inventory.quotes) if (!held.has(lower(q.hash))) m.start.unknown.set(lower(q.hash), q.hash);
    const own = this.res.filter((s) => s.state === 'live' || listed.has(lower(s.orderHash)));
    const stopping = this.res.filter((s) => s.state === 'stopping');
    for (const s of [...own, ...stopping]) m.start.open.add(lower(s.orderHash));
    for (const k of m.start.unknown.keys()) m.start.open.add(k);
    writer.write('startStops', { state: 'read', listed: inventory.quotes.length, fromRecords: own.length + stopping.length, unknown: m.start.unknown.size, pages: inventory.pages, block: inventory.block.toString() });
    printLifecycle('stops at start', `${m.start.open.size} quotes to stop, from ${inventory.pages} book pages`, out);
    return own.map((s) => ({ hash: s.orderHash, reason: 'start' as const }));
  }

  /** Whether the start's stops are done: the inventory read whole, and every start stop answered. */
  #startDone(): boolean {
    return this.#memory.start.inventory === 'done' && this.#memory.start.open.size === 0;
  }

  /**
   * The hold after lost records, judged at this cut from its current operation. It is written when it begins, with the
   * version at its first coherent final cut and the one hand step. Each new reading of its operation is written once,
   * and reported once where the step may run again or reconciliation is required; the hold is reported daily while it
   * lasts. Only the whole joined proof ends it: the verified cancel recorded, the hold cleared and saved, and resumed
   * reported once, all before any signature.
   */
  #hold(r: ReadResult): void {
    const hold = this.state.hold;
    if (hold === null) return;
    const { set, settings, writer, episodes } = this.#deps;
    if (hold.lastRead === null) writer.write('recordsLost', { holdId: hold.id, version: r.cut.versionAtFinalTip.toString(), finalTip: blockText(r.finalTip), step: HAND_STEP });
    const cut = { H: r.H, finalTip: r.finalTip, versionAtH: r.cut.versionAtH, versionAtFinalTip: r.cut.versionAtFinalTip };
    const verdict = judgeHold(hold.id, this.#operation ?? { kind: 'none' }, r.handStep, cut, set, settings.account);
    if (verdict.kind === 'released') {
      writer.write('holdOperationEnded', { holdId: hold.id, n: verdict.n, txHash: verdict.txHash, block: blockText(verdict.block), versionSet: verdict.versionSet.toString(), H: blockText(r.H), finalTip: blockText(r.finalTip) });
      this.state = { ...this.state, hold: null };
      this.#save();
      writer.write('resumed', { holdId: hold.id, txHash: verdict.txHash, block: blockText(verdict.block) });
      episodes.recordsReleased(hold.id, `hold ${hold.id} ended by ${verdict.txHash} in block ${verdict.block.number}`);
      return;
    }
    const reading = `${verdict.branch}: ${verdict.reason}`;
    if (reading !== hold.lastRead) {
      writer.write('holdOperationRead', { holdId: hold.id, n: verdict.n, branch: verdict.branch, reason: verdict.reason });
      this.state = { ...this.state, hold: { ...hold, lastRead: reading } };
      this.#save();
      if (verdict.branch === 'runAgain') runReport(settings.reportCommand, 'held', `hold ${hold.id}: ${verdict.reason}; run the step again`, writer);
      if (verdict.branch === 'reconcile') runReport(settings.reportCommand, 'held', `hold ${hold.id}: ${verdict.reason}; reconciliation required`, writer);
    }
    episodes.recordsHeld(hold.id, reading);
  }

  /** The tie's verdicts recorded where they changed. */
  #keepTies(r: ReadResult): void {
    const m = this.#memory;
    const { writer } = this.#deps;
    const tied = r.ties.filter((t): t is Tied => t.kind === 'tied');
    const { chosen, copies } = chooseLowest(tied);
    const chosenIds = new Set(chosen.values());
    const verdicts: TieAnswer[] = [...r.ties.filter((t) => t.kind === 'refused'), ...tied.filter((t) => chosenIds.has(t.gameId)), ...copies];
    for (const t of verdicts) {
      if (t.kind !== 'tied' && t.kind !== 'refused') continue;
      const now = t.kind === 'tied';
      const before = m.tied.get(t.gameId);
      if (before === now) continue;
      m.tied.set(t.gameId, now);
      if (t.kind === 'tied') writer.write('gameTied', { gameId: t.gameId.toString(), key: t.key, chain: t.chain, feed: t.feed });
      else writer.write(before === true ? 'gameUntied' : 'gameRefused', { gameId: t.gameId.toString(), refusal: t.refusal, chain: t.chain, feed: t.feed });
    }
  }

  /** The feed's starts kept, and the numbers of the games on the open list; the games the pass quotes. */
  #gamesToQuote(r: ReadResult): ChosenGame[] {
    const m = this.#memory;
    const { episodes } = this.#deps;
    for (const t of r.matchTimes) m.matchTimes.set(t.gameId, t.matchTime.epochMicros / MICROS);
    const failed = r.odds.filter((o) => o.answer.kind !== 'odds' && o.answer.kind !== 'notFound').length;
    if (failed > 0) episodes.notWorking('feed', `${failed} odds reads failed`);
    else if (r.odds.length > 0) episodes.working('feed');
    const open = new Set(r.cut.openGames.map((g) => g.gameId));
    for (const kept of [m.prices, m.gone]) for (const [id, { gameId }] of kept) if (!open.has(gameId)) kept.delete(id);
    const out: ChosenGame[] = [];
    for (const open of r.cut.openGames) {
      const matchTime = m.matchTimes.get(open.gameId);
      if (m.tied.get(open.gameId) !== true || matchTime === undefined) continue;
      const ids = MARKET_ORDER.map((k) => marketIdOf(open.gameId, k));
      for (const id of ids) this.#judgeAge(id);
      const prices = ids.map((id) => (m.gone.has(id) ? undefined : m.prices.get(id)?.price)).filter((p): p is PriceSeen['price'] => p !== undefined);
      out.push({ gameId: open.gameId, start: open.start, matchTime, prices });
    }
    return out;
  }

  /**
   * A market refused, or a side of a priced market not quoted, recorded with the numbers as served: once, and again
   * only when the refusals change.
   */
  #recordRefusals(gameId: bigint, p: MarketPrice): void {
    const key = marketIdOf(gameId, p.market);
    const refusals =
      p.kind === 'refused'
        ? [{ side: null, reason: p.reason, tick: null }]
        : p.sides.flatMap((s) => (s.kind === 'noQuote' ? [{ side: s.side, reason: s.reason, tick: s.tick }] : []));
    if (refusals.length === 0) {
      this.#memory.refused.delete(key);
      return;
    }
    const seen = JSON.stringify({ refusals, served: p.served });
    if (this.#memory.refused.get(key) === seen) return;
    this.#memory.refused.set(key, seen);
    for (const r of refusals) this.#deps.writer.write('priceRefused', { gameId: gameId.toString(), market: p.market, ...r, served: p.served });
  }

  /** The games whose quotes stop: decided not tied, or off the open list. */
  #untied(r: ReadResult): bigint[] {
    const open = new Set(r.cut.openGames.map((g) => g.gameId));
    return [...new Set(this.res.map((s) => s.gameId))].filter((g) => !open.has(g) || this.#memory.tied.get(g) === false);
  }

  /** A line done at the threshold: written once. */
  #lineDone(line: LineKey): void {
    const id = lineId(line);
    if (this.#memory.doneLines.has(id)) return;
    this.#memory.doneLines.add(id);
    this.#deps.writer.write('lineDone', { gameId: line.gameId.toString(), scorer: line.scorer, lineTicks: line.lineTicks });
  }

  #books(r: ReadResult, counted: readonly Reservation[]): LineBook[] {
    return r.cut.lines.map((l) => lineBookAt(l, this.state.fills, r.finalTip.number, counted));
  }

  /**
   * The cap at the reconciled cut, before any posting decision: tripped and kept, held, released, or clear. A kept trip
   * is not released while fills the chain dropped from blocks above the final tip would hold the matched total at or
   * above the cap.
   */
  #cap(r: ReadResult): CapTrip | null {
    const { settings, writer, set, out } = this.#deps;
    const counted = this.#counted();
    const ended = (g: bigint): boolean => this.#memory.ended.has(g);
    const matched = matchedTotal(this.#books(r, counted), ended);
    const kept = tripOf(this.state.capTrip);
    const answer = evaluateCap(matched, settings.cap, kept, () => freezeTrip(settings.cap, matched, { number: r.H.number, hash: r.H.hash }, counted));
    if (answer.kind === 'clear') return null;
    if (answer.kind === 'releases') {
      if (answer.matched + droppedAboveFinal(this.state.fills, r.finalTip.number, ended) >= settings.cap) return answer.trip;
      this.state = { ...this.state, capTrip: null };
      this.#save();
      writer.write('capReleased', { matched: answer.matched.toString(), threshold: answer.trip.threshold.toString() });
      runReport(settings.reportCommand, 'cap released', `matched ${answer.matched} under ${answer.trip.threshold}`, writer);
      return null;
    }
    if (answer.kind === 'trips') {
      this.state = { ...this.state, capTrip: storedTrip(answer.trip) };
      this.#save();
      const message = capMessage(answer.trip, set.coinDecimals);
      writer.write('capHeld', { matchedAtTrip: answer.trip.matchedAtTrip.toString(), threshold: answer.trip.threshold.toString(), residualAtTrip: answer.trip.residualAtTrip.toString(), message });
      printLifecycle('cap held', message, out);
      runReport(settings.reportCommand, 'cap held', message, writer);
    }
    return answer.trip;
  }

  /**
   * The stops. Each newly stopped quote is marked stopping and saved before its stop goes; then every stopping hash a
   * stop has not refused is sent, in stops of at most a hundred. A result of a known kind with no hand-off is stopped,
   * with one handed off. A refusal is recorded and its hash stays counted until its expiry, never sent again. Any
   * other answer leaves the hash stopping, to be sent again at the next pass.
   */
  async sendStops(fresh: readonly StopWanted[]): Promise<number> {
    const { settings, set, signer, courier, writer } = this.#deps;
    const m = this.#memory;
    this.#blockAfterAnswers = null;
    const reasons = new Map<string, StopReason>(fresh.map((f) => [lower(f.hash), f.reason]));
    for (const k of m.start.unknown.keys()) reasons.set(k, 'start');
    for (const f of fresh) {
      const s = this.res.find((x) => lower(x.orderHash) === lower(f.hash));
      if (s === undefined) continue;
      this.#set(f.hash, { state: 'stopping' });
      if (isReplaced(f.reason)) m.replacing.set(marketSideKey(s.gameId, s.scorer, sideOf(s)), f.reason === 'resign' ? 'resign' : 'move');
    }
    const unknown = [...m.start.unknown.values()].filter((h) => !m.stopRefused.has(lower(h)));
    const hashes = [...this.res.filter((s) => s.state === 'stopping' && !m.stopRefused.has(lower(s.orderHash))).map((s) => s.orderHash), ...unknown];
    if (hashes.length === 0) return 0;
    this.#save();
    let answered = 0;
    for (let i = 0; i < hashes.length; i += STOP_BATCH) {
      const batch = hashes.slice(i, i + STOP_BATCH);
      const signature = await signStop(settings.account, batch, set.chainId, set.relay, signer);
      const answer = await courier.stop(settings.account, batch, signature);
      if (answer.kind !== 'answered') {
        if (answer.kind === 'refused') for (const h of batch) this.#outcomes.set(lower(h), { outcome: 'refused', code: answer.code });
        writer.write('stopAnswer', { hashes: batch, answer: answer.kind, status: answer.kind === 'notSent' ? null : answer.status, code: answer.kind === 'refused' ? answer.code : null });
        continue;
      }
      for (const result of answer.results) {
        this.#outcomes.set(lower(result.hash), outcomeOf(result));
        const why = reasons.get(lower(result.hash)) ?? 'again';
        m.start.open.delete(lower(result.hash));
        const wasUnknown = m.start.unknown.delete(lower(result.hash));
        if (result.status === 'refused') {
          m.stopRefused.add(lower(result.hash));
          writer.write('stopAnswer', { hash: result.hash, status: result.status, code: result.code, reason: why });
          continue;
        }
        if (wasUnknown) {
          answered += 1;
          writer.write('stopAnswer', { hash: result.hash, status: result.status, reason: why, handOff: handOffText(result.handOff), held: false });
          continue;
        }
        const s = this.res.find((x) => lower(x.orderHash) === lower(result.hash));
        this.#set(result.hash, { state: stateOfStop(result), courierBlockAfterStop: null, handOffTx: result.handOff === null ? null : result.handOff.txHash });
        if (s !== undefined) m.spent.set(lower(result.hash), s.expiry);
        answered += 1;
        this.#blockAfterAnswers = null;
        if (why !== 'again' && isReplaced(why)) this.#replacedAnswered = true;
        writer.write('stopAnswer', { hash: result.hash, status: result.status, reason: why, handOff: handOffText(result.handOff) });
      }
    }
    this.#save();
    return answered;
  }

  /**
   * A courier block seen after every stop's and end's answer, for each stopped quote still without one: the received
   * block of a post admitted after them, or else the block of one game page read now. Returns that block, or null.
   */
  async blockAfterStops(): Promise<bigint | null> {
    const waiting = this.res.filter((s) => s.state === 'stopped' && s.courierBlockAfterStop === null);
    const first = waiting[0];
    if (first === undefined) return null;
    let block = this.#blockAfterAnswers;
    if (block === null) {
      const page = await this.#deps.courier.bookGame(first.gameId);
      if (page.kind !== 'page') return null;
      block = page.block.number;
      if (block > this.#memory.watermark) this.#memory.watermark = block;
    }
    for (const s of waiting) this.#set(s.orderHash, { courierBlockAfterStop: block });
    this.#save();
    return block;
  }

  /** Whether a want is held at sign time: a stop or a post on its market with no known answer. */
  #marketPending(line: LineKey): boolean {
    return this.res.some((s) => isOnMarket(s, line.gameId, line.scorer) && (s.state === 'stopping' || s.state === 'unresolved'));
  }

  /**
   * Signs and records every wanted quote before any is posted, in the post order. Before each signature: no hold, the
   * version final, the relay registered, the header not behind the courier, no lost race at this header, no stop or
   * post on its market unanswered, the number still there and inside any staleness ceiling, the floor at H, the size
   * from the ledger with every counted signature in it, the cap's admission and frozen room, and both money checks. The
   * quote's event is on disk, and its reservation saved, before the next one is sized. After the last, the money holds
   * are reported.
   */
  async #signAll(r: ReadResult, wants: readonly Want[], trip: CapTrip | null): Promise<Signed[]> {
    const { settings, set, signer, writer, episodes } = this.#deps;
    const m = this.#memory;
    const out: Signed[] = [];
    if (this.state.hold !== null || !this.#startDone() || wants.length === 0) return out;
    if (r.cut.versionAtH !== r.cut.versionAtFinalTip) {
      episodes.held('version', 'account', { versionAtH: r.cut.versionAtH.toString(), versionAtFinalTip: r.cut.versionAtFinalTip.toString() });
      return out;
    }
    episodes.released('version', 'account');
    if (!r.cut.registered) {
      episodes.held('registration', 'relay', { relay: set.relay });
      return out;
    }
    episodes.released('registration', 'relay');
    const capFills = this.state.fills.filter((f) => f.canonical).map((f) => ({ line: lineOfFill(f.fill), side: f.fill.makerPositionType === 0 ? (0 as const) : (1 as const), makerRisk: f.fill.makerRisk, blockNumber: f.fill.blockNumber }));
    const consumed = trip === null ? new Map<string, bigint>() : consumedSinceTrip(trip, capFills);
    const nowMs = this.#deps.now().getTime();
    const tally: MoneyTally = { books: this.#books(r, this.#counted()), answers: [], candidates: [] };
    for (const want of wants) {
      if (r.H.number < m.watermark) return out;
      const lost = m.lostRace.get(sideKeyOf(want.line, want.side));
      if (lost !== undefined && r.H.number <= lost) continue;
      if (this.#marketPending(want.line)) continue;
      const seen = m.prices.get(marketIdOf(want.line.gameId, want.market));
      if (seen === undefined || this.#tooOld(seen)) continue;
      const floor = r.cut.floors.find((f) => lineId(f.line) === lineId(want.line));
      if (floor === undefined) continue;
      if (floor.floor > r.H.timestamp) {
        episodes.held('floor', lineId(want.line), { floor: floor.floor.toString(), hTime: r.H.timestamp.toString() });
        continue;
      }
      episodes.released('floor', lineId(want.line));
      const counted = this.#counted();
      const book = bookOf(want.line, r.cut, this.state.fills, counted, r.finalTip.number);
      if (book === null) continue;
      let stake = sideRoom(book, want.side, settings.size, settings.directionalLimit);
      if (trip !== null) {
        if (!isAdmittedAtCap(trip, want.line, want.side)) continue;
        const frozen = lotFloor(frozenRoom(trip, budgetOf(want.line, want.side), consumed, counted));
        if (frozen < stake) stake = frozen;
      }
      if (stake <= 0n || !keepsBound(book, want.side, stake, settings.directionalLimit)) continue;
      const candidate: Candidate = { line: want.line, side: want.side, stake };
      const books = withCandidates(this.#books(r, counted), [candidate]);
      const money = checkMoney(books, { balance: r.cut.balance, allowance: r.cut.allowance, reserve: settings.reserve });
      tally.answers.push(money);
      if (money.kind !== 'fits') {
        tally.candidates.push(candidate);
        continue;
      }
      const order: OspexOrder = {
        account: getAddress(settings.account),
        gameId: want.line.gameId,
        scorer: want.line.scorer,
        lineTicks: want.line.lineTicks,
        positionType: want.side,
        oddsTick: want.tick,
        riskAmount: stake,
        nonce: packNonce(r.cut.versionAtH, OWN_GRANT, r.H.timestamp),
        expiry: want.expiry,
        minFill: minimumFillFor(settings.minimumFill, stake),
      };
      const hash = orderHash(order, set.chainId, set.matching);
      const alreadyCounted = this.res.some((s) => lower(s.orderHash) === lower(hash));
      if (!alreadyCounted) tally.candidates.push(candidate);
      if (m.spent.has(lower(hash)) || alreadyCounted) continue;
      const signature = await signOrder(order, set.chainId, set.matching, signer);
      writer.write('quoteSigned', {
        orderHash: hash,
        order: orderToWire(order),
        place: want.kind,
        market: want.market,
        fair: { n: want.price.fair.n.toString(), d: want.price.fair.d.toString() },
        bettorAmerican: want.price.bettorAmerican,
        served: want.served,
        numberReadAt: new Date(seen.readAtMs).toISOString(),
        numberFetchedAt: seen.at.pollCapturedAt.served,
        numberAgeSeconds: ageSecondsOf(seen, nowMs),
        H: { number: r.H.number.toString(), hash: r.H.hash, time: r.H.timestamp.toString() },
        F: r.F.number.toString(),
        courierBlock: m.watermark.toString(),
      });
      const stored: StoredReservation = {
        orderHash: hash,
        account: order.account,
        gameId: order.gameId,
        scorer: order.scorer,
        lineTicks: order.lineTicks,
        positionType: order.positionType,
        oddsTick: order.oddsTick,
        riskAmount: order.riskAmount,
        nonce: order.nonce,
        expiry: order.expiry,
        minFill: order.minFill,
        state: 'posting',
        courierBlockAfterStop: null,
        handOffTx: null,
        handOffFinal: false,
      };
      this.res.push(stored);
      this.#save();
      m.replacing.delete(marketSideKey(want.line.gameId, want.line.scorer, want.side));
      m.signatures.set(lower(hash), { order, signature });
      out.push({ stored, order, signature });
    }
    this.#reportMoney(r, tally);
    return out;
  }

  /**
   * The money holds, once a pass, after its last money check. The balance is held where the pass refused a candidate
   * for it, and clear where it checked one and refused none; the allowance likewise, over the candidates that reached
   * its check. A pass that checked no candidate reports neither. A held line's numbers are the money check's over the
   * books before the pass with each of its candidates added once; the allowance's are read with the balance set to that
   * need and the reserve, so that its check is reached. Each held event keeps the answer of the first candidate refused.
   */
  #reportMoney(r: ReadResult, tally: MoneyTally): void {
    const { settings, episodes } = this.#deps;
    const answers = tally.answers;
    if (answers.length === 0) return;
    const byBalance = answers.find((a) => a.kind === 'heldByBalance');
    const byAllowance = answers.find((a) => a.kind === 'heldByAllowance');
    const books = withCandidates(tally.books, tally.candidates);
    const money = { balance: r.cut.balance, allowance: r.cut.allowance, reserve: settings.reserve };
    const ofPass = checkMoney(books, money);
    const drawn = ofPass.kind === 'heldByBalance' ? checkMoney(books, { ...money, balance: ofPass.need + ofPass.reserve }) : ofPass;
    if (byBalance !== undefined && ofPass.kind === 'heldByBalance') episodes.held('balance', 'account', { need: byBalance.need.toString(), reserve: byBalance.reserve.toString(), balance: byBalance.balance.toString() }, { ...ofPass, account: settings.account });
    if (byBalance === undefined) episodes.released('balance', 'account', { balance: r.cut.balance });
    if (byAllowance !== undefined && drawn.kind === 'heldByAllowance') episodes.held('allowance', 'account', { counted: byAllowance.counted.toString(), allowance: byAllowance.allowance.toString() }, drawn);
    if (byAllowance === undefined && answers.some((a) => a.kind !== 'heldByBalance')) episodes.released('allowance', 'account', { allowance: r.cut.allowance });
  }

  /**
   * One post's answer: admitted, or on record and resting, is live; on record and ended is stopped, never live; a
   * refusal, a budget hold or a request never sent leaves nothing counted, an EXPIRED refusal recording a lost race;
   * anything else leaves the post unresolved, to be read back by its hash. Returns whether the quote is live.
   */
  #typePost(r: ReadResult, s: StoredReservation, answer: PostAnswer): boolean {
    const { writer, episodes } = this.#deps;
    const m = this.#memory;
    const hash = s.orderHash;
    if (answer.kind === 'admitted' || answer.kind === 'onRecord') {
      const block = answer.record.receivedBlock.number;
      if (block > m.watermark) m.watermark = block;
      const state = stateOfRecord(answer.record);
      writer.write('postAnswer', { orderHash: hash, answer: answer.kind, status: answer.status, state: answer.record.state, ended: answer.record.ended, receivedAt: answer.record.receivedAt, receivedBlock: blockText(answer.record.receivedBlock) });
      this.#settle(s, state);
      if (state === 'live' && answer.kind === 'admitted' && (this.#blockAfterAnswers === null || block > this.#blockAfterAnswers)) this.#blockAfterAnswers = block;
      return state === 'live';
    }
    if (answer.kind === 'refused' || answer.kind === 'held' || answer.kind === 'notSent') {
      this.#drop(hash, s.expiry);
      if (answer.kind === 'refused' && answer.code === 'EXPIRED') m.lostRace.set(sideKeyOf(lineOfStored(s), sideOf(s)), r.H.number);
      if (answer.kind === 'held') episodes.held('budget', answer.budget, { retryAfterSeconds: answer.retryAfterSeconds });
      writer.write('postAnswer', { orderHash: hash, answer: answer.kind, status: answer.kind === 'notSent' ? null : answer.status, code: answer.kind === 'refused' ? answer.code : null });
      return false;
    }
    this.#set(hash, { state: 'unresolved' });
    writer.write('postAnswer', { orderHash: hash, answer: answer.kind, status: answer.status });
    return false;
  }

  /** Posts each signed quote in order, or does not send it once the maker no longer quotes it; types each answer, then saves once. */
  async #postAll(r: ReadResult, signed: readonly Signed[]): Promise<number> {
    let posted = 0;
    for (const s of signed) {
      const answer: PostAnswer = this.#isStillQuoted(r, s.stored) ? await this.#deps.courier.post('rest', s.order, s.signature) : { kind: 'notSent', detail: 'no longer quoted' };
      if (this.#typePost(r, s.stored, answer)) posted += 1;
    }
    if (signed.length > 0) {
      this.#save();
      if (posted > 0) printLifecycle('posted', `${posted} quotes at block ${r.H.number}`, this.#deps.out);
    }
    return posted;
  }
}

/** A quote the pass would sign: its line, its side and its stake. */
interface Candidate {
  line: LineKey;
  side: SideIndex;
  stake: bigint;
}

/**
 * What a pass's money checks found: the books before its first candidate, each check's answer in order, and each
 * candidate that could be a new liability, once: refused, signed, or let through and then skipped with no counted
 * signature of its own.
 */
interface MoneyTally {
  books: LineBook[];
  answers: MoneyAnswer[];
  candidates: Candidate[];
}

/** The books with each candidate's stake counted on its line's side. */
function withCandidates(books: readonly LineBook[], candidates: readonly Candidate[]): LineBook[] {
  return books.map((b) => candidates.reduce((book, c) => (lineId(c.line) === lineId(b.line) ? withCandidate(book, c.side, c.stake) : book), b));
}

/** A clean shutdown: every live quote stopped, in stops of at most a hundred, each answer recorded; the locks stay. */
export async function stopEverything(state: MakerState, memory: LoopMemory, deps: PassDeps): Promise<{ state: MakerState; stopped: number }> {
  const work = new PassWork(state, memory, deps);
  const live = work.res.filter((s) => s.state === 'live').map((s) => ({ hash: s.orderHash, reason: 'shutdown' as const }));
  const stopped = await work.sendStops(live);
  return { state: work.state, stopped };
}

/** The source a fill's first-observed reading names: the feed, by its game key. */
const READING_SOURCE = 'feed';

/**
 * Why a fill's line holds no reading first observed, by the log's names. `marketUnknown` says the fill itself is not of
 * a market the maker knows; every other reason says what the pass's odds held for a fill that is.
 */
const READING_UNAVAILABLE = {
  marketUnknown: 'marketUnknown',
  gameNotRead: 'gameNotRead',
  feedUnavailable: 'feedUnavailable',
  numbersMissing: 'numbersMissing',
  lineNotPresent: 'lineNotPresent',
  priceRefused: 'priceRefused',
} as const;

/** A game's odds as the pass read them: the feed's answer, numbers or not. */
type OddsRead = ReadResult['odds'][number]['answer'];

/**
 * What the pass first observed for a fill, at `passAt`: the feed's numbers for the fill's game, market and line, with
 * the feed's game key and its own three times as it served them, and the fill's side's fair chance worked from them by
 * the pricing; or why there is none, with the numbers served where the feed served some.
 */
type FirstObserved = { passAt: string } & (
  | {
      source: typeof READING_SOURCE;
      key: string;
      served: ServedNumbers;
      stamps: Record<'upstreamLastUpdated' | 'pollCapturedAt' | 'changedAt', string>;
      fair: ReturnType<typeof writtenFair>;
    }
  | { unavailable: typeof READING_UNAVAILABLE.marketUnknown | typeof READING_UNAVAILABLE.gameNotRead }
  | { unavailable: typeof READING_UNAVAILABLE.feedUnavailable; answer: Exclude<OddsRead['kind'], 'odds'> }
  | { unavailable: typeof READING_UNAVAILABLE.numbersMissing | typeof READING_UNAVAILABLE.lineNotPresent; served: ServedNumbers }
  | { unavailable: typeof READING_UNAVAILABLE.priceRefused; refusal: MarketRefusal; served: ServedNumbers }
);

/** A fair chance as the log writes one: n over d as decimal strings. */
function writtenFair(fair: Fraction): { n: string; d: string } {
  return { n: fair.n.toString(), d: fair.d.toString() };
}

/** Whether a fill's position type is one of a market's two sides. */
function isSide(positionType: number): positionType is SideIndex {
  return positionType === 0 || positionType === 1;
}

/**
 * The reading a pass first observed for a fill: the pass's own odds answer for the fill's game, priced by `priceGame`
 * as the pass prices it, at the fill's market and line; the fair chance is the fill's side's. Nothing is read from or
 * written to the pricing memory.
 */
function firstObserved(fill: Fill, odds: ReadResult['odds'], pricing: { set: BettingSet; marginBps: number }, at: Date): FirstObserved {
  const passAt = at.toISOString();
  const market = marketOf(pricing.set, fill.scorer);
  const sideIndex = fill.makerPositionType;
  if (market === null || !isSide(sideIndex)) return { passAt, unavailable: READING_UNAVAILABLE.marketUnknown };
  const answer = odds.find((o) => o.gameId === fill.gameId)?.answer;
  if (answer === undefined) return { passAt, unavailable: READING_UNAVAILABLE.gameNotRead };
  if (answer.kind !== 'odds') return { passAt, unavailable: READING_UNAVAILABLE.feedUnavailable, answer: answer.kind };
  const numbers = answer[market];
  const price = priceGame(answer, pricing.marginBps).find((p) => p.market === market);
  if (numbers === null || price === undefined || (price.kind === 'refused' && price.reason === 'NUMBERS_MISSING')) {
    return { passAt, unavailable: READING_UNAVAILABLE.numbersMissing, served: price?.served ?? {} };
  }
  if (price.kind === 'refused') return { passAt, unavailable: READING_UNAVAILABLE.priceRefused, refusal: price.reason, served: price.served };
  if (price.lineTicks !== fill.lineTicks) return { passAt, unavailable: READING_UNAVAILABLE.lineNotPresent, served: price.served };
  return {
    passAt,
    source: READING_SOURCE,
    key: answer.gameId,
    served: price.served,
    stamps: stampsText(numbers.at),
    fair: writtenFair(price.sides[sideIndex].fair),
  };
}

/**
 * The log as a pass's `#recordFills` writes a read's fills to it: each fill line with its quote's fair chance from the
 * log and the reading this pass first observed for the fill, both at one instant of the pass.
 */
export function fillLines(writer: EventWriter, r: Pick<ReadResult, 'matched' | 'odds'>, deps: { set: BettingSet; settings: Pick<Settings, 'marginBps'>; now: () => Date }) {
  const at = deps.now();
  return fillLineWriter(writer, r.matched, (fill) => firstObserved(fill, r.odds, { set: deps.set, marginBps: deps.settings.marginBps }, at), at);
}
