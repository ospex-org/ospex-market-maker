import { getAddress, type Hex } from 'viem';

import type { LineKey } from '../chain/index.js';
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
}

/** What is left of a reservation's stake: the stake less its canonical fills, never below zero. */
export function remaining(r: Reservation): bigint {
  return r.stake > r.filled ? r.stake - r.filled : 0n;
}

/** The pass's view that decides a release: its header and the tip of its final chain, the cut complete and joined. */
export interface ReleaseView {
  headerNumber: bigint;
  finalTipTime: bigint;
}

/**
 * Whether a reservation's unfilled remainder is released at this pass. Any state, once a final block's time is at or
 * past the signed expiry: nothing can fill it after that block. `stopped`, once the pass's header is at or past a
 * courier block seen after the stop's answer. `handedOff`, once its Cross's receipt is shown final. Nothing else
 * releases it: a header past the stops alone never releases a hand-off, and a mined receipt alone never does.
 */
export function isReleased(r: Reservation, view: ReleaseView): boolean {
  if (view.finalTipTime >= r.expiry) return true;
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
