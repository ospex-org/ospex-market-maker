import { splitNonce } from '@ospex/rules';
import { getAddress, type Address, type Hex } from 'viem';

import type { BettingSet, Cut, LineKey } from '../chain/index.js';
import { isLineDone, lineBookAt, lineId, type FillSeen, type LineBook, type Reservation } from '../policy/ledger.js';
import type { Market, MarketPrice, SideIndex, SidePrice } from '../policy/price.js';
import type { Life } from '../settings/index.js';
import type { StoredReservation } from '../state/v3/index.js';
import { FIVE_MINUTES, TEN_MINUTES } from './limits.js';
import { lineOfPrice } from './markets.js';

/** Why a market has no number to quote from: the board shows none, or the last one is past the operator's ceiling. */
export type NumberGone = 'noNumber' | 'stale';

/** Why a quote is stopped: its number moved, is gone or is too old, its line moved, its re-sign is due, its line is done, or its game is not quoted. */
export type StopReason = 'move' | 'oldLine' | 'resign' | 'lineDone' | 'game' | 'start' | 'shutdown' | NumberGone;

/** The stops whose quotes the maker means to replace: after them comes the immediate pass. */
const REPLACED: ReadonlySet<StopReason> = new Set(['move', 'oldLine', 'resign']);

/** Whether a stop is one the maker means to replace. */
export function isReplaced(reason: StopReason): boolean {
  return REPLACED.has(reason);
}

export interface StopWanted {
  hash: Hex;
  reason: StopReason;
}

/** A wanted quote's place in the post order: a move's replacement first, then re-signs, then new quotes. */
export type WantKind = 'move' | 'resign' | 'new';

const KIND_ORDER: Readonly<Record<WantKind, number>> = { move: 0, resign: 1, new: 2 };

/** A quote the pass wants on one side of one line, before it is sized. */
export interface Want {
  line: LineKey;
  side: SideIndex;
  market: Market;
  tick: number;
  price: Extract<SidePrice, { kind: 'tick' }>;
  served: MarketPrice['served'];
  expiry: bigint;
  start: bigint;
  kind: WantKind;
}

/** A game the pass quotes: its written start, the feed's earliest start in seconds, and its markets' prices. */
export interface ChosenGame {
  gameId: bigint;
  start: bigint;
  matchTime: bigint;
  prices: readonly MarketPrice[];
}

export interface DecideInput {
  set: BettingSet;
  life: Life;
  passSeconds: number;
  lineThreshold: bigint;
  hTime: bigint;
  finalTipNumber: bigint;
  cut: Cut;
  chosen: readonly ChosenGame[];
  /** Games whose quotes are stopped: not tied, or no longer on the open list. */
  untied: readonly bigint[];
  reservations: readonly StoredReservation[];
  fills: readonly FillSeen[];
  /** The market sides whose quotes an earlier pass stopped to replace, with why. */
  replacing: ReadonlyMap<string, WantKind>;
}

export interface Decision {
  stops: StopWanted[];
  /** The quotes wanted, in the post order, each by soonest start within its kind. */
  wants: Want[];
  done: LineKey[];
  /** Lines the feed names that the cut does not hold: deferred, never signed from a guess. */
  deferred: LineKey[];
}

/** The state of a quote the courier is known to carry: the only one a stop names. */
const LIVE = 'live';

/** The states that leave a market's answer unknown: nothing new goes up on the market until each is known. */
const PENDING: ReadonlySet<string> = new Set(['posting', 'unresolved', 'stopping']);

/** Whether a stored signature's answer is still unknown. */
export function isPending(r: StoredReservation): boolean {
  return PENDING.has(r.state);
}

/** A stored signature's side: 0 or 1, as its position type gives it. */
export function sideOf(r: StoredReservation): SideIndex {
  return r.positionType === 0 ? 0 : 1;
}

/** A stored signature's line. */
export function lineOfStored(r: StoredReservation): LineKey {
  return { gameId: r.gameId, scorer: getAddress(r.scorer), lineTicks: r.lineTicks };
}

/** A market side's key, whatever its line: the game, the scorer and the side. */
export function marketSideKey(gameId: bigint, scorer: Address, side: SideIndex): string {
  return `${gameId}:${getAddress(scorer)}:${side}`;
}

/** Whether a stored signature is on a market: the same game and scorer, any line. */
export function isOnMarket(r: StoredReservation, gameId: bigint, scorer: Address): boolean {
  return r.gameId === gameId && getAddress(r.scorer) === getAddress(scorer);
}

/** Whether a stored signature is at a market's price: on its line, at its side's tick. */
export function isAtPrice(r: StoredReservation, price: Extract<MarketPrice, { kind: 'priced' }>): boolean {
  const side = price.sides[sideOf(r)];
  return r.lineTicks === price.lineTicks && side.kind === 'tick' && side.tick === r.oddsTick;
}

/** A stored signature as the ledger counts it, its fills given apart. */
export function asReservation(r: StoredReservation, filled: bigint): Reservation {
  return {
    orderHash: r.orderHash,
    line: lineOfStored(r),
    side: sideOf(r),
    stake: r.riskAmount,
    filled,
    state: r.state,
    expiry: r.expiry,
    courierBlockAfterStop: r.courierBlockAfterStop,
    handOffFinal: r.handOffFinal,
    version: splitNonce(r.nonce).version,
  };
}

/**
 * A quote's expiry at H: the earliest of the written start, the feed's earliest start and, in the ten- and five-minute
 * modes, H's time plus the life. Null where the feed's earliest start is at or before H's time, or the expiry would not
 * be after H's time: the market gets no signature.
 */
export function expiryAt(life: Life, hTime: bigint, start: bigint, matchTime: bigint): bigint | null {
  if (matchTime <= hTime) return null;
  let expiry = start < matchTime ? start : matchTime;
  if (life === 'ten-minutes' && hTime + TEN_MINUTES < expiry) expiry = hTime + TEN_MINUTES;
  if (life === 'five-minutes' && hTime + FIVE_MINUTES < expiry) expiry = hTime + FIVE_MINUTES;
  return expiry > hTime ? expiry : null;
}

/**
 * Whether a live quote's re-sign is due: the life renews (not the start-only mode), its expiry is its life's term and
 * not the start or the feed's earliest start, and H's time is within one pass of it.
 */
export function resignDue(life: Life, quoteExpiry: bigint, hTime: bigint, passSeconds: number, start: bigint, matchTime: bigint): boolean {
  if (life === 'start') return false;
  const endsAtGame = quoteExpiry >= start || quoteExpiry >= matchTime;
  return !endsAtGame && quoteExpiry - hTime <= BigInt(passSeconds);
}

/** One line's book at this pass, from the cut's positions, the fills seen and every counted signature. */
export function bookOf(line: LineKey, cut: Cut, fills: readonly FillSeen[], counted: readonly Reservation[], finalTipNumber: bigint): LineBook | null {
  const id = lineId(line);
  const state = cut.lines.find((l) => lineId(l.line) === id);
  return state === undefined ? null : lineBookAt(state, fills, finalTipNumber, counted);
}

/** The post order: by kind, then by soonest start. */
function postOrder(a: Want, b: Want): number {
  const byKind = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  if (byKind !== 0) return byKind;
  return a.start < b.start ? -1 : a.start > b.start ? 1 : 0;
}

/**
 * The pass's decision, before sizing. Stops: a live quote on an old line; on a done line; of a game not quoted; both
 * live quotes of a market whose tick moved on either side; a quote whose re-sign is due. Wants: each priced side that
 * has no live quote standing at its tick, unless a signature on its market has no known answer yet. A side whose
 * quote is stopped this pass is wanted again, and sized later with the stopped quote still counted, so only spare room
 * goes up before the immediate pass. A line the cut does not hold is deferred.
 */
export function decide(input: DecideInput, counted: readonly Reservation[]): Decision {
  const stops: StopWanted[] = [];
  const wants: Want[] = [];
  const done: LineKey[] = [];
  const deferred: LineKey[] = [];
  const stop = (r: StoredReservation, reason: StopReason): void => {
    if (r.state === LIVE && !stops.some((s) => s.hash === r.orderHash)) stops.push({ hash: r.orderHash, reason });
  };
  const untied = new Set(input.untied);
  for (const r of input.reservations) if (untied.has(r.gameId)) stop(r, 'game');

  for (const game of input.chosen) {
    for (const price of game.prices) {
      if (price.kind !== 'priced') continue;
      const line = lineOfPrice(input.set, game.gameId, price);
      const onMarket = input.reservations.filter((r) => isOnMarket(r, game.gameId, line.scorer));
      const oldLine = onMarket.filter((r) => r.lineTicks !== line.lineTicks && r.state === LIVE);
      for (const r of oldLine) stop(r, 'oldLine');
      const book = bookOf(line, input.cut, input.fills, counted, input.finalTipNumber);
      if (book === null) {
        deferred.push(line);
        continue;
      }
      const live = onMarket.filter((r) => r.lineTicks === line.lineTicks && r.state === LIVE);
      if (isLineDone(book, input.lineThreshold)) {
        for (const r of live) stop(r, 'lineDone');
        done.push(line);
        continue;
      }
      const moved = live.some((r) => !isAtPrice(r, price));
      const resigned = new Set<SideIndex>();
      for (const r of live) {
        if (moved) stop(r, 'move');
        else if (resignDue(input.life, r.expiry, input.hTime, input.passSeconds, game.start, game.matchTime)) {
          stop(r, 'resign');
          resigned.add(sideOf(r));
        }
      }
      const expiry = expiryAt(input.life, input.hTime, game.start, game.matchTime);
      if (expiry === null || onMarket.some(isPending)) continue;
      for (const side of [0, 1] as const) {
        const s = price.sides[side];
        if (s.kind !== 'tick') continue;
        const standing = live.some((r) => sideOf(r) === side);
        if (standing && !moved && !resigned.has(side)) continue;
        const movedOff = oldLine.some((r) => sideOf(r) === side);
        const kind: WantKind = moved || movedOff ? 'move' : resigned.has(side) ? 'resign' : (input.replacing.get(marketSideKey(game.gameId, line.scorer, side)) ?? 'new');
        wants.push({ line, side, market: price.market, tick: s.tick, price: s, served: price.served, expiry, start: game.start, kind });
      }
    }
  }
  return { stops, wants: wants.sort(postOrder), done, deferred };
}
