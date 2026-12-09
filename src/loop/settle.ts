import { getAddress, parseAbi, type Address } from 'viem';

import type { BlockRef, ChainNode, Fill } from '../chain/index.js';
import { run, viewAt } from '../chain/calls.js';

/** A market contract's one result read: its outcome for a game at a line. */
export const SCORER_ABI = parseAbi(['function outcomeOf(uint256 gameId, int32 lineTicks) view returns (uint8)']);

/** The outcomes, as the betting types' enum numbers them. Side A is paid on home or over, side B on away or under. */
export const OUTCOME = { none: 0, away: 1, home: 2, over: 3, under: 4, push: 5, void: 6 } as const;

/** The sides, as the betting types' enum numbers them: A the home team or over, B the away team or under. */
export const SIDE = { a: 0, b: 1 } as const;

/** What a fill came to on its market's outcome. */
export type FillResult = 'won' | 'lost' | 'push' | 'void';

/** A market of an ended game: its game, its market contract and its line. */
export interface MarketAt {
  gameId: bigint;
  scorer: Address;
  lineTicks: number;
}

/** A market's outcome as read, or null where the read did not give one: the game not yet scored at that block, or a refusal. */
export type OutcomeRead = MarketAt & { outcome: number | null };

/** A market's key: its game, its market contract and its line. */
export function marketKey(m: MarketAt): string {
  return `${m.gameId}:${getAddress(m.scorer)}:${m.lineTicks}`;
}

/**
 * Each market's outcome at a block, in one batch: a call that reverts or fails gives no outcome, and is read again at
 * a later pass. The exchange failing makes the read incomplete.
 */
export async function readOutcomes(node: ChainNode, markets: readonly MarketAt[], at: BlockRef): Promise<{ kind: 'read'; outcomes: OutcomeRead[] } | { kind: 'incomplete'; detail: string }> {
  const calls = markets.map((m) => viewAt<number>(SCORER_ABI, m.scorer, 'outcomeOf', [m.gameId, m.lineTicks], at, `outcomeOf(${m.gameId}, ${m.lineTicks})`));
  const r = await run(node, calls);
  if (r.kind === 'failed') return { kind: 'incomplete', detail: r.detail };
  return {
    kind: 'read',
    outcomes: markets.map((m, i) => {
      const d = r.value[i];
      return { gameId: m.gameId, scorer: getAddress(m.scorer), lineTicks: m.lineTicks, outcome: d?.kind === 'value' ? Number(d.value) : null };
    }),
  };
}

/**
 * One fill's settlement on its market's outcome, as the positions module pays: the maker's side wins its taker's
 * stake, loses its own, and on a push or a void every stake goes back, zero net. An outcome that is none or unknown,
 * or a side that is neither, settles nothing.
 */
export function fillSettlement(fill: Pick<Fill, 'makerPositionType' | 'makerRisk' | 'takerRisk'>, outcome: number): { result: FillResult; net: bigint } | null {
  if (outcome === OUTCOME.push) return { result: 'push', net: 0n };
  if (outcome === OUTCOME.void) return { result: 'void', net: 0n };
  const aWins = outcome === OUTCOME.home || outcome === OUTCOME.over;
  const bWins = outcome === OUTCOME.away || outcome === OUTCOME.under;
  if ((!aWins && !bWins) || (fill.makerPositionType !== SIDE.a && fill.makerPositionType !== SIDE.b)) return null;
  const makerOnA = fill.makerPositionType === SIDE.a;
  return makerOnA === aWins ? { result: 'won', net: fill.takerRisk } : { result: 'lost', net: -fill.makerRisk };
}
