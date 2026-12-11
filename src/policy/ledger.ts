import { getAddress, type Hex } from 'viem';

import type { Fill, LineKey, LineState, LogPlace } from '../chain/index.js';
import { RISK_LOT_WEI6 } from '../pricing/constants.js';
import type { SideIndex } from './price.js';

/** A stake is signed in whole lots of this many units. */
export const LOT_UNITS = BigInt(RISK_LOT_WEI6);

/** One line's identity as text, for maps: the game, the market contract checksummed, and the line in tenths. */
export function lineId(line: LineKey): string {
  return `${line.gameId}:${getAddress(line.scorer)}:${line.lineTicks}`;
}

/** The largest whole number of lots at or under an amount; zero for an amount at or under zero. */
export function lotFloor(units: bigint): bigint {
  if (units <= 0n) return 0n;
  return (units / LOT_UNITS) * LOT_UNITS;
}

/**
 * The states in which a signature can still fill, and so keeps its reservation. `posting`: signed and recorded, its
 * post sent, no final answer yet. `live`: the courier holds it resting. `stopping`: its stop sent, no answer yet.
 * `unresolved`: its post's answer never came, until the courier's record by hash resolves it. `stopped`: its stop
 * answered with no hand-off, until a pass's header reaches a courier block seen after that answer. `handedOff`: its
 * stop answered with a hand-off, until that Cross's receipt is in a block on the final chain, at or under its tip.
 */
export const COUNTED_STATES = ['posting', 'live', 'stopping', 'unresolved', 'stopped', 'handedOff'] as const;
export type ReservationState = (typeof COUNTED_STATES)[number];

/** One signature the maker made, while it can still fill. */
export interface Reservation {
  orderHash: Hex;
  line: LineKey;
  side: SideIndex;
  /** The stake it was signed for, in units. */
  stake: bigint;
  /** Its canonical fills at the pass's header, in the maker's units. */
  filled: bigint;
  state: ReservationState;
  /** The signed expiry, in the chain's seconds. */
  expiry: bigint;
  /** For `stopped`: the number of a courier block seen after the stop's answer; null until one is seen. */
  courierBlockAfterStop: bigint | null;
  /** For `handedOff`: whether the Cross's receipt is shown in a block on the final chain, at or under its tip. */
  handOffFinal: boolean;
  /** The account version it is signed at: it can fill only while the account's version is this one. */
  version: bigint;
}

/** What is left of a reservation's stake: the stake less its canonical fills, never below zero. */
export function remaining(r: Reservation): bigint {
  return r.stake > r.filled ? r.stake - r.filled : 0n;
}

/**
 * The pass's view that decides a release: its header, the tip of its final chain and the account's version at that tip,
 * the cut complete and joined.
 */
export interface ReleaseView {
  headerNumber: bigint;
  finalTipTime: bigint;
  finalVersion: bigint;
}

/**
 * Whether a reservation's unfilled remainder is released at this pass. Any state, once a final block's time is at or
 * past the signed expiry: nothing can fill it after that block. Any state, once the account's version at the final tip
 * is above the one it is signed at: a cancel only ever raises the version, so the contract skips it as cancelled at
 * every later block. A final tip read below the cancel shows a version not above it, and releases nothing. `stopped`,
 * once the pass's header is at or past a courier block seen after the stop's answer. `handedOff`, once its Cross's
 * receipt is shown final. Nothing else releases it: a header past the stops alone never releases a hand-off, and a
 * mined receipt alone never does.
 */
export function isReleased(r: Reservation, view: ReleaseView): boolean {
  if (view.finalTipTime >= r.expiry) return true;
  if (view.finalVersion > r.version) return true;
  if (r.state === 'stopped') return r.courierBlockAfterStop !== null && view.headerNumber >= r.courierBlockAfterStop;
  if (r.state === 'handedOff') return r.handOffFinal;
  return false;
}

/**
 * One line as the ledger reads it at a pass, per side: filled risk and profit at the header, the profit of fills in
 * blocks above the final tip, the counted remainders of its signatures, and the amount the positions contract holds.
 */
export interface LineBook {
  line: LineKey;
  risk: readonly [bigint, bigint];
  profit: readonly [bigint, bigint];
  notFinalProfit: readonly [bigint, bigint];
  outstanding: readonly [bigint, bigint];
  held: bigint;
}

export const otherSide = (side: SideIndex): SideIndex => (side === 0 ? 1 : 0);

/** p^final: a side's profit at the header less the profit of its fills in blocks not yet final. */
export function finalProfit(book: LineBook, side: SideIndex): bigint {
  return book.profit[side] - book.notFinalProfit[side];
}

/** What side X loses if it loses, every counted X signature filled, net of side Y's final profit: r_X + o_X − p_Y^final. */
export function exposure(book: LineBook, side: SideIndex): bigint {
  return book.risk[side] + book.outstanding[side] - finalProfit(book, otherSide(side));
}

/** The book with a candidate's stake counted on one side. */
export function withCandidate(book: LineBook, side: SideIndex, stake: bigint): LineBook {
  const outstanding: [bigint, bigint] = [book.outstanding[0], book.outstanding[1]];
  outstanding[side] += stake;
  return { ...book, outstanding };
}

/** Whether the line is done: the filled stakes of both sides together have reached the line threshold. */
export function isLineDone(book: LineBook, lineThreshold: bigint): boolean {
  return book.risk[0] + book.risk[1] >= lineThreshold;
}

/**
 * The stake a new or re-signed quote on side X may carry: lotFloor(max(0, min(S, D − r_X + p_Y^final − o_X))), every
 * counted signature on X in o_X, and only final profit credited.
 */
export function sideRoom(book: LineBook, side: SideIndex, size: bigint, directionalLimit: bigint): bigint {
  const directional = directionalLimit - exposure(book, side);
  return lotFloor(directional < size ? directional : size);
}

/** Whether a stake on side X keeps the line's bound, r_X + o_X − p_Y^final ≤ D, with that stake counted in. */
export function keepsBound(book: LineBook, side: SideIndex, stake: bigint, directionalLimit: bigint): boolean {
  return exposure(withCandidate(book, side, stake), side) <= directionalLimit;
}

/** A quote's minimum fill: the setting, or the stake where the stake is smaller. */
export function minimumFillFor(setting: bigint, stake: bigint): bigint {
  return setting < stake ? setting : stake;
}

/** The reservations with each signature once: the first one read for each hash, whatever the case it is written in. */
export function distinctByHash(reservations: readonly Reservation[]): Reservation[] {
  const seen = new Set<string>();
  return reservations.filter((r) => {
    const hash = r.orderHash.toLowerCase();
    if (seen.has(hash)) return false;
    seen.add(hash);
    return true;
  });
}

/** Each side's counted remainder on each line, from the reservations, each counted once by its hash. */
export function outstandingByLine(reservations: readonly Reservation[]): Map<string, [bigint, bigint]> {
  const out = new Map<string, [bigint, bigint]>();
  for (const r of distinctByHash(reservations)) {
    const id = lineId(r.line);
    const sides = out.get(id) ?? [0n, 0n];
    sides[r.side] += remaining(r);
    out.set(id, sides);
  }
  return out;
}

/** A fill the maker read from its logs, and whether the chain still holds the block it was read in. */
export interface FillSeen {
  fill: Fill;
  canonical: boolean;
}

/** A fill's identity: the hash of the block that held it, its transaction, and its place in that block. */
export function fillIdentity(place: LogPlace): string {
  return `${place.blockHash.toLowerCase()}:${place.transactionHash.toLowerCase()}:${place.logIndex}`;
}

/**
 * The fills seen, with a read's fills added. An identity already held is not added again, however often a read
 * returns it; one held as noncanonical and read again is canonical again. Nothing is removed.
 */
export function addFills(seen: readonly FillSeen[], read: readonly Fill[]): FillSeen[] {
  const byIdentity = new Map(seen.map((s) => [fillIdentity(s.fill), s]));
  for (const fill of read) {
    const id = fillIdentity(fill);
    const held = byIdentity.get(id);
    byIdentity.set(id, held === undefined ? { fill, canonical: true } : { ...held, canonical: true });
  }
  return [...byIdentity.values()];
}

/**
 * The fills seen after the chain dropped blocks: every fill above the common cut, in a block the chain no longer holds
 * by its number and hash, is marked noncanonical and kept. A fill at or under the common cut is left as it was.
 */
export function markDropped(seen: readonly FillSeen[], commonCut: bigint, holds: (blockNumber: bigint, blockHash: Hex) => boolean): FillSeen[] {
  return seen.map((s) => (s.fill.blockNumber > commonCut && !holds(s.fill.blockNumber, s.fill.blockHash) ? { ...s, canonical: false } : s));
}

/** Each signature's filled stake, by its hash in lower case, from the canonical fills alone. */
export function filledByHash(seen: readonly FillSeen[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const s of seen) {
    if (!s.canonical) continue;
    const hash = s.fill.orderHash.toLowerCase();
    out.set(hash, (out.get(hash) ?? 0n) + s.fill.makerRisk);
  }
  return out;
}

/** Whether every canonical fill of a signature is in a block at or under the final tip, where no change of the chain undoes it. */
export function filledFinal(seen: readonly FillSeen[], orderHash: Hex, finalTipNumber: bigint): boolean {
  const hash = orderHash.toLowerCase();
  return seen.every((s) => !s.canonical || s.fill.orderHash.toLowerCase() !== hash || s.fill.blockNumber <= finalTipNumber);
}

/** The reservations with each one's filled stake rebuilt from the canonical fills. */
export function refilled(reservations: readonly Reservation[], seen: readonly FillSeen[]): Reservation[] {
  const filled = filledByHash(seen);
  return reservations.map((r) => ({ ...r, filled: filled.get(r.orderHash.toLowerCase()) ?? 0n }));
}

/** The line a fill is on. */
export function lineOfFill(fill: Fill): LineKey {
  return { gameId: fill.gameId, scorer: fill.scorer, lineTicks: fill.lineTicks };
}

/**
 * The profit of one side's canonical fills on one line in blocks above the final tip: profit the positions at H count
 * and the ledger does not credit. A fill whose side is neither 0 nor 1 credits no profit to either side.
 */
export function notFinalProfitOf(seen: readonly FillSeen[], line: LineKey, side: SideIndex, finalTipNumber: bigint): bigint {
  const id = lineId(line);
  return seen
    .filter((s) => s.canonical && s.fill.blockNumber > finalTipNumber && s.fill.makerPositionType === side && lineId(lineOfFill(s.fill)) === id)
    .reduce((sum, s) => sum + s.fill.takerRisk, 0n);
}

/**
 * One line's book at a pass: risk, profit and the amount held from the positions read at H, the profit of fills above
 * the final tip, and the remainders of the reservations still counted at this pass.
 */
export function lineBookAt(state: LineState, seen: readonly FillSeen[], finalTipNumber: bigint, counted: readonly Reservation[]): LineBook {
  const [p0, p1] = state.positions;
  return {
    line: state.line,
    risk: [p0.risk, p1.risk],
    profit: [p0.profit, p1.profit],
    notFinalProfit: [notFinalProfitOf(seen, state.line, 0, finalTipNumber), notFinalProfitOf(seen, state.line, 1, finalTipNumber)],
    outstanding: outstandingByLine(counted).get(lineId(state.line)) ?? [0n, 0n],
    held: state.held,
  };
}
