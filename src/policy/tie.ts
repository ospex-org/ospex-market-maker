import { getAddress, type Address } from 'viem';

import { GAME_STATUS, type GameIdentity, type OpenGame } from '../chain/index.js';
import type { RowAnswer } from '../feed/index.js';

/** The seat whose hint is the feed's game key; a game is read from the feed only by it. */
export const KEY_SEAT = 3;

/** The seat whose hint, where the row has an id there, must be that id. */
export const SECOND_SEAT = 2;

/** A written start must lie above H's time by more than this many seconds. */
export const START_AHEAD_SECONDS = 1n;

/** A written start may lie at most this many seconds before the row's primary start, and never after it. */
export const START_BAND_SECONDS = 3_600n;

/** Microseconds in a second: the feed's instants are in microseconds, the chain's times in seconds. */
export const MICROS_PER_SECOND = 1_000_000n;

/** The test a game failed, in the order the tie runs them. */
export type TieRefusal =
  | 'NOT_VERIFIED'
  | 'START_NOT_AHEAD'
  | 'REPORTERS_NOT_PUBLISHED'
  | 'NO_SINGLE_KEY'
  | 'NO_FEED_ROW'
  | 'TEAM_UNKNOWN'
  | 'LEAGUE_DIFFERS'
  | 'NAMES_DIFFER'
  | 'DATE_DIFFERS'
  | 'HINTS_DIFFER'
  | 'START_OUT_OF_BAND'
  | 'NOT_THE_LOWEST_COPY';

/** The chain's side of a game, as read: every value a record shows beside the feed's. */
export interface ChainGameSeen {
  gameId: string;
  status: number;
  start: string;
  league: string;
  home: string;
  away: string;
  date: string;
  hints: Array<{ seat: number; id: string }>;
  reporters: Address[];
}

/** The feed's side of a game, as served; null where no row was read. */
export interface FeedRowSeen {
  league: string;
  home: string;
  away: string;
  gameMatchTime: string;
  feedIds: { seat2: string | null; seat3: string };
}

/**
 * The tie's answer for one game. `readFeed`: tests 1 and 2 pass and the game has one seat-3 hint, so its row is read
 * from the feed by that key. `tied`: tests 1 to 5 pass for the row; the lowest of the copies is chosen apart
 * (`chooseLowest`). `unknown`: the row could not be read this pass, so the game's tie is not decided either way.
 * `refused`: the first test the game failed, with both sides' values as read.
 */
export type TieAnswer =
  | { kind: 'readFeed'; gameId: bigint; key: string }
  | { kind: 'tied'; gameId: bigint; key: string; chain: ChainGameSeen; feed: FeedRowSeen }
  | { kind: 'unknown'; gameId: bigint; key: string; detail: string }
  | { kind: 'refused'; gameId: bigint; refusal: TieRefusal; chain: ChainGameSeen; feed: FeedRowSeen | null };

export type Tied = Extract<TieAnswer, { kind: 'tied' }>;

/** The chain's side, as a record shows it. */
export function chainSeen(open: OpenGame, identity: GameIdentity): ChainGameSeen {
  return {
    gameId: open.gameId.toString(),
    status: open.status,
    start: open.start.toString(),
    league: identity.league,
    home: identity.home,
    away: identity.away,
    date: identity.date.toString(),
    hints: identity.hints.map((h) => ({ seat: h.seat, id: h.id })),
    reporters: identity.reporters.map((r) => r.reporter),
  };
}

/** Whether a game's reporters are exactly the courier's published list: the same addresses, each once, and no other. */
export function reportersArePublished(reporters: readonly Address[], published: readonly Address[]): boolean {
  if (reporters.length !== published.length) return false;
  const have = new Set(reporters.map((r) => getAddress(r)));
  if (have.size !== reporters.length) return false;
  return published.every((p) => have.has(getAddress(p)));
}

/**
 * Tests 1 and 2 of the tie, and the key: the game is Verified with its written start above H's time plus one, its
 * reporters are the courier's published list, and it has exactly one seat-3 hint. Only such a game is read from the
 * feed.
 */
export function tieBeforeFeed(open: OpenGame, identity: GameIdentity, published: readonly Address[], hTime: bigint): TieAnswer {
  const refused = (refusal: TieRefusal): TieAnswer => ({ kind: 'refused', gameId: open.gameId, refusal, chain: chainSeen(open, identity), feed: null });
  if (open.status !== GAME_STATUS.verified) return refused('NOT_VERIFIED');
  if (open.start <= hTime + START_AHEAD_SECONDS) return refused('START_NOT_AHEAD');
  if (!reportersArePublished(identity.reporters.map((r) => r.reporter), published)) return refused('REPORTERS_NOT_PUBLISHED');
  const keys = identity.hints.filter((h) => h.seat === KEY_SEAT);
  const only = keys[0];
  if (keys.length !== 1 || only === undefined) return refused('NO_SINGLE_KEY');
  return { kind: 'readFeed', gameId: open.gameId, key: only.id };
}

const byHint = (a: { seat: number; id: string }, b: { seat: number; id: string }): number => a.seat - b.seat || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Whether a game's hints are exactly (2, the row's seat-2 id) where that id is not null, and (3, the key), each once. */
export function hintsAreTheRows(hints: ReadonlyArray<{ seat: number; id: string }>, feedIds: { seat2: string | null; seat3: string }): boolean {
  const expected = [...(feedIds.seat2 === null ? [] : [{ seat: SECOND_SEAT, id: feedIds.seat2 }]), { seat: KEY_SEAT, id: feedIds.seat3 }].sort(byHint);
  const have = [...hints].sort(byHint);
  return have.length === expected.length && have.every((h, i) => h.seat === expected[i]?.seat && h.id === expected[i]?.id);
}

/**
 * Tests 3 to 5 of the tie, for a game that passed `tieBeforeFeed`, with the feed's answer for its key: the row
 * exists; league, home and away are the row's byte for byte, in order; the date is the row's `gameMatchTime` to the
 * second; the hints are exactly the row's; and the written start lies in the band, not after `gameMatchTime` and no
 * more than an hour before it.
 */
export function tieWithRow(open: OpenGame, identity: GameIdentity, key: string, answer: RowAnswer): TieAnswer {
  const chain = chainSeen(open, identity);
  if (answer.kind === 'unreadable' || answer.kind === 'notSent') return { kind: 'unknown', gameId: open.gameId, key, detail: answer.detail };
  if (answer.kind === 'notFound') return { kind: 'refused', gameId: open.gameId, refusal: 'NO_FEED_ROW', chain, feed: null };
  if (answer.kind === 'teamUnknown') return { kind: 'refused', gameId: open.gameId, refusal: 'TEAM_UNKNOWN', chain, feed: null };
  const feed: FeedRowSeen = {
    league: answer.league,
    home: answer.home,
    away: answer.away,
    gameMatchTime: answer.gameMatchTime.served,
    feedIds: { seat2: answer.feedIds.seat2, seat3: answer.feedIds.seat3 },
  };
  const refused = (refusal: TieRefusal): TieAnswer => ({ kind: 'refused', gameId: open.gameId, refusal, chain, feed });
  if (answer.feedIds.seat3 !== key) return refused('NO_FEED_ROW');
  if (identity.league !== answer.league) return refused('LEAGUE_DIFFERS');
  if (identity.home !== answer.home || identity.away !== answer.away) return refused('NAMES_DIFFER');
  const primary = answer.gameMatchTime.epochMicros;
  if (identity.date * MICROS_PER_SECOND !== primary) return refused('DATE_DIFFERS');
  if (!hintsAreTheRows(identity.hints, answer.feedIds)) return refused('HINTS_DIFFER');
  const start = open.start * MICROS_PER_SECOND;
  if (start > primary || start < primary - START_BAND_SECONDS * MICROS_PER_SECOND) return refused('START_OUT_OF_BAND');
  return { kind: 'tied', gameId: open.gameId, key, chain, feed };
}

/**
 * Test 6: among the games tied to one row, the lowest id, whoever created it. Returns the chosen game for each key,
 * and each other copy as refused `NOT_THE_LOWEST_COPY`, with its own chain and feed values.
 */
export function chooseLowest(tied: readonly Tied[]): { chosen: Map<string, bigint>; copies: TieAnswer[] } {
  const chosen = new Map<string, bigint>();
  for (const t of tied) {
    const have = chosen.get(t.key);
    if (have === undefined || t.gameId < have) chosen.set(t.key, t.gameId);
  }
  const copies: TieAnswer[] = tied
    .filter((t) => chosen.get(t.key) !== t.gameId)
    .map((t) => ({ kind: 'refused', gameId: t.gameId, refusal: 'NOT_THE_LOWEST_COPY', chain: t.chain, feed: t.feed }));
  return { chosen, copies };
}
