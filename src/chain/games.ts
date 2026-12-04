/**
 * A game's reads: its identity and reporters, which never change and are read
 * once a game, and its end: its status, with its scores once it is scored.
 */

import { decodeErrorResult, getAddress, type Address, type Hex } from 'viem';
import { GAMES_ABI, GAME_STATUS } from './abi.js';
import { run, viewAt, type BlockRef, type Decoded } from './calls.js';
import type { ChainNode } from './node.js';
import type { BettingSet } from './set.js';

export interface GameIdentity {
  gameId: bigint;
  league: string;
  home: string;
  away: string;
  date: bigint;
  hints: Array<{ seat: number; id: string }>;
  reporters: Array<{ reporter: Address; kind: number }>;
}

export type GameOnceAnswer = { kind: 'game'; game: GameIdentity; at: BlockRef } | { kind: 'unknownGame'; gameId: bigint; at: BlockRef } | { kind: 'incomplete'; detail: string };

export type GameEndAnswer =
  | { kind: 'end'; gameId: bigint; status: number; scores: { home: number; away: number } | null; at: BlockRef }
  | { kind: 'unknownGame'; gameId: bigint; at: BlockRef }
  | { kind: 'incomplete'; detail: string };

/** Whether a revert is the games set's UnknownGame for this game. */
function isUnknownGame(data: Hex, gameId: bigint): boolean {
  try {
    const e = decodeErrorResult({ abi: GAMES_ABI, data });
    return e.errorName === 'OspexGames__UnknownGame' && (e.args as readonly unknown[])[0] === gameId;
  } catch {
    return false;
  }
}

function failure(d: Decoded<unknown> | undefined, what: string): string {
  if (d === undefined) return `${what}: no answer`;
  if (d.kind === 'failed') return d.detail;
  if (d.kind === 'reverted') return `${what}: reverted (${d.data.slice(0, 10)})`;
  return `${what}: unexpected`;
}

/** A game's identity and reporters, at a block named by its hash. */
export async function readGameOnce(node: ChainNode, set: BettingSet, gameId: bigint, at: BlockRef): Promise<GameOnceAnswer> {
  const r = await run(node, [viewAt(GAMES_ABI, set.games, 'getGameIdentity', [gameId], at), viewAt(GAMES_ABI, set.games, 'getGameReporters', [gameId], at)]);
  if (r.kind === 'failed') return { kind: 'incomplete', detail: r.detail };
  const [identity, reporters] = r.value;
  if (identity?.kind === 'reverted' && isUnknownGame(identity.data, gameId) && reporters?.kind === 'reverted' && isUnknownGame(reporters.data, gameId)) {
    return { kind: 'unknownGame', gameId, at };
  }
  if (identity?.kind !== 'value') return { kind: 'incomplete', detail: failure(identity, 'getGameIdentity') };
  if (reporters?.kind !== 'value') return { kind: 'incomplete', detail: failure(reporters, 'getGameReporters') };
  const [league, home, away, date, hints] = identity.value as readonly [string, string, string, bigint, ReadonlyArray<{ seat: number; id: string }>];
  const [addresses, kinds] = reporters.value as readonly [readonly Address[], readonly number[]];
  if (addresses.length !== kinds.length) return { kind: 'incomplete', detail: `getGameReporters: ${addresses.length} reporters and ${kinds.length} kinds` };
  return {
    kind: 'game',
    game: {
      gameId,
      league,
      home,
      away,
      date,
      hints: hints.map((h) => ({ seat: Number(h.seat), id: h.id })),
      reporters: addresses.map((a, i) => ({ reporter: getAddress(a), kind: Number(kinds[i]) })),
    },
    at,
  };
}

/** A game's status, and its scores when it is scored, at a block named by its hash. */
export async function readGameEnd(node: ChainNode, set: BettingSet, gameId: bigint, at: BlockRef): Promise<GameEndAnswer> {
  const r = await run(node, [viewAt(GAMES_ABI, set.games, 'getGameStatus', [gameId], at)]);
  if (r.kind === 'failed') return { kind: 'incomplete', detail: r.detail };
  const s = r.value[0];
  if (s?.kind === 'reverted' && isUnknownGame(s.data, gameId)) return { kind: 'unknownGame', gameId, at };
  if (s?.kind !== 'value') return { kind: 'incomplete', detail: failure(s, 'getGameStatus') };
  const status = Number(s.value);
  if (status !== GAME_STATUS.scored) return { kind: 'end', gameId, status, scores: null, at };
  const r2 = await run(node, [viewAt(GAMES_ABI, set.games, 'getGameScores', [gameId], at)]);
  if (r2.kind === 'failed') return { kind: 'incomplete', detail: r2.detail };
  const sc = r2.value[0];
  if (sc?.kind !== 'value') return { kind: 'incomplete', detail: failure(sc, 'getGameScores') };
  const [home, away] = sc.value as readonly [number, number];
  return { kind: 'end', gameId, status, scores: { home: Number(home), away: Number(away) }, at };
}
