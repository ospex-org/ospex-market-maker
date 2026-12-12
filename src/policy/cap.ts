import { formatUnits, getAddress, type Address, type Hex } from 'viem';

import type { LineKey } from '../chain/index.js';
import { distinctByHash, remaining, type FillSeen, type LineBook, type Reservation } from './ledger.js';
import type { SideIndex } from './price.js';

/**
 * A frozen budget's key: one game, one market contract and one side. A move to a new line keeps its key, so the budget
 * follows a quote across moved lines; another game, market or side never shares it.
 */
export interface BudgetKey {
  gameId: bigint;
  scorer: Address;
  side: SideIndex;
}

/** A budget key as text, for maps. */
export function budgetId(key: BudgetKey): string {
  return `${key.gameId}:${getAddress(key.scorer)}:${key.side}`;
}

/** The budget key of a side of a line. */
export function budgetOf(line: LineKey, side: SideIndex): BudgetKey {
  return { gameId: line.gameId, scorer: line.scorer, side };
}

/**
 * The cap's trip, as reconciled at a complete cut and kept: the threshold then, the matched total at the trip
 * (M_trip), and the frozen residual, each budget key's counted remainder at the trip cut: posting, live, stopping,
 * unresolved, stopped and handed-off signatures, on old lines too. The threshold and M_trip are separate numbers; the
 * bound on what can fill after the trip is M_trip plus the residual.
 */
export interface CapTrip {
  threshold: bigint;
  matchedAtTrip: bigint;
  residualAtTrip: bigint;
  tripBlock: { number: bigint; hash: Hex };
  allotments: ReadonlyMap<string, bigint>;
}

/**
 * The cap at a pass. `clear`: below the threshold and nothing frozen. `trips`: this pass reaches it, and the trip is
 * frozen at this cut. `held`: a kept trip stands. `releases`: a kept trip ends, the matched total being under the
 * threshold.
 */
export type CapAnswer =
  | { kind: 'clear'; matched: bigint }
  | { kind: 'trips'; trip: CapTrip }
  | { kind: 'held'; trip: CapTrip; matched: bigint }
  | { kind: 'releases'; trip: CapTrip; matched: bigint };

/** The maker's own filled stakes, both sides, on the lines of games that have not ended: the cap's matched total. */
export function matchedTotal(books: readonly LineBook[], ended: (gameId: bigint) => boolean): bigint {
  return books.filter((b) => !ended(b.line.gameId)).reduce((sum, b) => sum + b.risk[0] + b.risk[1], 0n);
}

/**
 * Each transaction's stake in each signature it filled, from the fills given: keyed by the two hashes, so the same in
 * whichever block holds the transaction, and summed over every fill of that signature in it.
 */
function stakeByTransactionFill(seen: readonly FillSeen[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const s of seen) {
    const key = `${s.fill.transactionHash.toLowerCase()}:${s.fill.orderHash.toLowerCase()}`;
    out.set(key, (out.get(key) ?? 0n) + s.fill.makerRisk);
  }
  return out;
}

/**
 * The maker's stake in fills the chain dropped from blocks above the final tip, on games that have not ended: stake the
 * chain may still hold again before those blocks are final. A transaction's dropped stake in a signature is counted less
 * its canonical stake in that signature now, never below zero: what is left out is stake the positions count, and each
 * canonical fill leaves out at most its own stake, once.
 */
export function droppedAboveFinal(seen: readonly FillSeen[], finalTipNumber: bigint, ended: (gameId: bigint) => boolean): bigint {
  const heldAgain = stakeByTransactionFill(seen.filter((s) => s.canonical));
  const dropped = stakeByTransactionFill(seen.filter((s) => !s.canonical && s.fill.blockNumber > finalTipNumber && !ended(s.fill.gameId)));
  return [...dropped].reduce((sum, [key, stake]) => {
    const left = stake - (heldAgain.get(key) ?? 0n);
    return left > 0n ? sum + left : sum;
  }, 0n);
}

/** The trip, frozen at this cut: each budget key's counted remainder, each signature counted once by its hash. */
export function freezeTrip(threshold: bigint, matched: bigint, tripBlock: { number: bigint; hash: Hex }, reservations: readonly Reservation[]): CapTrip {
  const allotments = new Map<string, bigint>();
  for (const r of distinctByHash(reservations)) {
    const left = remaining(r);
    if (left === 0n) continue;
    const id = budgetId(budgetOf(r.line, r.side));
    allotments.set(id, (allotments.get(id) ?? 0n) + left);
  }
  const residualAtTrip = [...allotments.values()].reduce((a, b) => a + b, 0n);
  return { threshold, matchedAtTrip: matched, residualAtTrip, tripBlock, allotments };
}

/**
 * The cap at a complete, reconciled cut, before any posting decision. With no kept trip, reaching the threshold trips
 * it here. A kept trip stands while the matched total is at or above the threshold, and is never frozen again from the
 * book at a later cut; under the threshold it releases.
 */
export function evaluateCap(matched: bigint, threshold: bigint, kept: CapTrip | null, freeze: () => CapTrip): CapAnswer {
  if (kept === null) return matched >= threshold ? { kind: 'trips', trip: freeze() } : { kind: 'clear', matched };
  return matched >= threshold ? { kind: 'held', trip: kept, matched } : { kind: 'releases', trip: kept, matched };
}

/** A fill as the cap counts it: its line, the maker's side, the maker's filled stake, and its block. */
export interface CapFill {
  line: LineKey;
  side: SideIndex;
  makerRisk: bigint;
  blockNumber: bigint;
}

/** What the canonical fills after the trip's block have taken of each budget key's residual. */
export function consumedSinceTrip(trip: CapTrip, fills: readonly CapFill[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const f of fills) {
    if (f.blockNumber <= trip.tripBlock.number) continue;
    const id = budgetId(budgetOf(f.line, f.side));
    out.set(id, (out.get(id) ?? 0n) + f.makerRisk);
  }
  return out;
}

/**
 * The stake a signature on a budget key may carry while the cap is held: none for a game or market with no residual
 * at the trip (no new game and no new market); otherwise the key's residual at the trip, less what fills since the
 * trip have taken, less every remainder still counted on the key, on any of its lines. A replacement so gets only what
 * the signatures it replaces have truly released; a renewal, a restart, a same-market post and the other side's final
 * profit add nothing.
 */
export function frozenRoom(trip: CapTrip, key: BudgetKey, consumed: ReadonlyMap<string, bigint>, reservations: readonly Reservation[]): bigint {
  const id = budgetId(key);
  const allotted = trip.allotments.get(id);
  if (allotted === undefined) return 0n;
  const outstanding = distinctByHash(reservations)
    .filter((r) => budgetId(budgetOf(r.line, r.side)) === id)
    .reduce((sum, r) => sum + remaining(r), 0n);
  const left = allotted - (consumed.get(id) ?? 0n) - outstanding;
  return left > 0n ? left : 0n;
}

/**
 * Whether a side of a line may be signed at all while the cap is held: its game, market contract and side had a
 * residual at the trip. A game or a market new since the trip has none.
 */
export function isAdmittedAtCap(trip: CapTrip, line: LineKey, side: SideIndex): boolean {
  return trip.allotments.has(budgetId(budgetOf(line, side)));
}

/** The number of decimals the cap's message always shows. */
export const MESSAGE_DECIMALS = 2;

/** An amount of the coin as the cap's message writes it: exact, with at least two decimals and no trailing zero past them. */
export function coinText(units: bigint, decimals: number): string {
  const [whole, fraction = ''] = formatUnits(units, decimals).split('.');
  return `${whole}.${fraction.padEnd(MESSAGE_DECIMALS, '0')}`;
}

/** The cap's message, once at the trip: the matched total at the trip, the limit and the frozen residual, each apart. */
export function capMessage(trip: CapTrip, decimals: number): string {
  return (
    `The maker has stopped adding quotes: ${coinText(trip.matchedAtTrip, decimals)} USDC of its money is matched in games not yet over, ` +
    `and its limit is ${coinText(trip.threshold, decimals)}. Its quotes already up stay up and can still be taken, at their current prices, ` +
    `for at most ${coinText(trip.residualAtTrip, decimals)} USDC more. To raise the limit, set \`cap\` higher in the config and restart it.`
  );
}
