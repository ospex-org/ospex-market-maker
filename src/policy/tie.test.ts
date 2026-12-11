import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';

import type { GameIdentity, OpenGame } from '../chain/index.js';
import { readInstant, type Instant, type RowAnswer } from '../feed/index.js';
import { chooseLowest, tieBeforeFeed, tieWithRow, type TieAnswer, type Tied } from './tie.js';

function instant(served: string): Instant {
  const at = readInstant(served);
  if (at === null) throw new Error(`not an instant: ${served}`);
  return at;
}

/** The courier's published reporter, a made-up address of one repeated digit. */
const REPORTER: Address = '0x1111111111111111111111111111111111111111';
/** Another made-up reporter, not on the published list. */
const STRANGER: Address = '0x2222222222222222222222222222222222222222';
/** The made-up feed key of the Clippers at the Suns: its seat-3 id. */
const KEY = 'a-made-up-seat-3-id';
/** Its made-up seat-2 id. */
const SEAT_2 = 'a-made-up-seat-2-id';

/** 8:00:00 PM CT, Tue 12/1: the written start and the row's primary start, 2026-12-02T02:00:00Z. */
const START = 1_796_176_800n;
/** H's time, 7:45:59 PM CT. */
const H_TIME = 1_796_175_959n;

function open(gameId: bigint, change: Partial<OpenGame> = {}): OpenGame {
  return { gameId, status: 2, start: START, window: 21_600n, day7Clock: 0n, disputedAt: 0n, league: 'nba', date: START, ...change };
}

function identity(gameId: bigint, change: Partial<GameIdentity> = {}): GameIdentity {
  return {
    gameId,
    league: 'nba',
    home: 'Phoenix Suns',
    away: 'LA Clippers',
    date: START,
    hints: [
      { seat: 2, id: SEAT_2 },
      { seat: 3, id: KEY },
    ],
    reporters: [{ reporter: REPORTER, kind: 1 }],
    ...change,
  };
}

function row(change: Partial<Extract<RowAnswer, { kind: 'row' }>> = {}): RowAnswer {
  return {
    kind: 'row',
    status: 200,
    gameId: KEY,
    league: 'nba',
    home: 'Phoenix Suns',
    away: 'LA Clippers',
    gameMatchTime: instant('2026-12-02T02:00:00+00:00'),
    matchTime: instant('2026-12-02T02:00:00+00:00'),
    feedIds: { seat2: SEAT_2, seat3: KEY },
    ...change,
  };
}

/** The whole tie for one game: tests 1 and 2, the key, then tests 3 to 5 with the feed's answer. */
function tie(o: OpenGame, id: GameIdentity, answer: RowAnswer, published: readonly Address[] = [REPORTER], hTime: bigint = H_TIME): TieAnswer {
  const first = tieBeforeFeed(o, id, published, hTime);
  if (first.kind !== 'readFeed') return first;
  return tieWithRow(o, id, first.key, answer);
}

function refusalOf(a: TieAnswer): string {
  return a.kind === 'refused' ? a.refusal : a.kind;
}

function tied(a: TieAnswer): Tied {
  if (a.kind !== 'tied') throw new Error(`not tied: ${refusalOf(a)}`);
  return a;
}

describe('the tie: a game is quoted only when all six tests pass', () => {
  it('the Clippers at the Suns, every test passing: read from the feed by its seat-3 key, then tied', () => {
    expect(tieBeforeFeed(open(429n), identity(429n), [REPORTER], H_TIME)).toEqual({ kind: 'readFeed', gameId: 429n, key: KEY });
    expect(tie(open(429n), identity(429n), row())).toMatchObject({ kind: 'tied', gameId: 429n, key: KEY });
  });

  it.each([
    ['unverified', 1],
    ['disputed', 3],
    ['scored', 4],
    ['voided', 5],
    ['released', 6],
  ])('a game %s (status %i) is refused before the feed is read', (_name, status) => {
    const a = tieBeforeFeed(open(429n, { status }), identity(429n), [REPORTER], H_TIME);
    expect(a).toMatchObject({ kind: 'refused', refusal: 'NOT_VERIFIED', feed: null, chain: { gameId: '429', status } });
  });

  it('a written start at H plus one is refused; at H plus two it passes', () => {
    expect(refusalOf(tieBeforeFeed(open(429n, { start: H_TIME + 1n }), identity(429n), [REPORTER], H_TIME))).toBe('START_NOT_AHEAD');
    expect(refusalOf(tieBeforeFeed(open(429n, { start: H_TIME }), identity(429n), [REPORTER], H_TIME))).toBe('START_NOT_AHEAD');
    expect(tieBeforeFeed(open(429n, { start: H_TIME + 2n }), identity(429n), [REPORTER], H_TIME)).toMatchObject({ kind: 'readFeed' });
  });

  it('a game with no written start (zero) is refused', () => {
    expect(refusalOf(tieBeforeFeed(open(429n, { start: 0n }), identity(429n), [REPORTER], H_TIME))).toBe('START_NOT_AHEAD');
  });

  it.each([
    ['another reporter', [{ reporter: STRANGER, kind: 1 }]],
    ['an extra reporter', [{ reporter: REPORTER, kind: 1 }, { reporter: STRANGER, kind: 1 }]],
    ['the published reporter twice', [{ reporter: REPORTER, kind: 1 }, { reporter: REPORTER, kind: 2 }]],
    ['no reporter', []],
  ])('reporters that are not the courier’s published list: %s', (_name, reporters) => {
    expect(refusalOf(tieBeforeFeed(open(429n), identity(429n, { reporters }), [REPORTER], H_TIME))).toBe('REPORTERS_NOT_PUBLISHED');
  });

  it('the published list is compared by address, whatever the case it is written in', () => {
    const lower = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address;
    const checksummed = '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD' as Address;
    expect(tieBeforeFeed(open(429n), identity(429n, { reporters: [{ reporter: checksummed, kind: 1 }] }), [lower], H_TIME)).toMatchObject({ kind: 'readFeed' });
  });

  it('two published reporters in either order', () => {
    const both = [
      { reporter: STRANGER, kind: 1 },
      { reporter: REPORTER, kind: 1 },
    ];
    expect(tieBeforeFeed(open(429n), identity(429n, { reporters: both }), [REPORTER, STRANGER], H_TIME)).toMatchObject({ kind: 'readFeed' });
    expect(refusalOf(tieBeforeFeed(open(429n), identity(429n, { reporters: both }), [REPORTER], H_TIME))).toBe('REPORTERS_NOT_PUBLISHED');
  });

  it('a game with no seat-3 hint, or two, has no key: refused before the feed is read', () => {
    expect(refusalOf(tieBeforeFeed(open(429n), identity(429n, { hints: [{ seat: 2, id: SEAT_2 }] }), [REPORTER], H_TIME))).toBe('NO_SINGLE_KEY');
    const two = [
      { seat: 3, id: KEY },
      { seat: 3, id: 'a-second-made-up-id' },
    ];
    expect(refusalOf(tieBeforeFeed(open(429n), identity(429n, { hints: two }), [REPORTER], H_TIME))).toBe('NO_SINGLE_KEY');
  });

  it('a key the feed has no row for is refused; one it cannot read this pass is unknown, not refused', () => {
    expect(refusalOf(tie(open(429n), identity(429n), { kind: 'notFound', status: 404 }))).toBe('NO_FEED_ROW');
    expect(refusalOf(tie(open(429n), identity(429n), { kind: 'teamUnknown', status: 200, teams: ['away'] }))).toBe('TEAM_UNKNOWN');
    expect(tie(open(429n), identity(429n), { kind: 'unreadable', status: 503, detail: 'the feed answered HTTP 503' })).toEqual({
      kind: 'unknown',
      gameId: 429n,
      key: KEY,
      detail: 'the feed answered HTTP 503',
    });
    expect(refusalOf(tie(open(429n), identity(429n), { kind: 'notSent', detail: 'not sent' }))).toBe('unknown');
  });

  it('a stranger’s game with home and away swapped is refused, with both sides’ names as read', () => {
    const a = tie(open(431n), identity(431n, { home: 'LA Clippers', away: 'Phoenix Suns' }), row());
    expect(a).toMatchObject({
      kind: 'refused',
      refusal: 'NAMES_DIFFER',
      chain: { gameId: '431', home: 'LA Clippers', away: 'Phoenix Suns', date: '1796176800', start: '1796176800', league: 'nba' },
      feed: { home: 'Phoenix Suns', away: 'LA Clippers', gameMatchTime: '2026-12-02T02:00:00+00:00', feedIds: { seat2: SEAT_2, seat3: KEY } },
    });
  });

  it.each([
    ['a trailing space', { home: 'Phoenix Suns ' }],
    ['another spelling', { away: 'Los Angeles Clippers' }],
    ['another case', { home: 'phoenix suns' }],
  ])('names are compared byte for byte: %s is refused', (_name, change) => {
    expect(refusalOf(tie(open(429n), identity(429n, change), row()))).toBe('NAMES_DIFFER');
  });

  it('the league is compared byte for byte', () => {
    expect(refusalOf(tie(open(429n), identity(429n, { league: 'NBA' }), row()))).toBe('LEAGUE_DIFFERS');
    expect(refusalOf(tie(open(429n), identity(429n, { league: 'nhl' }), row()))).toBe('LEAGUE_DIFFERS');
  });

  it('the date is the row’s primary start to the second, compared as instants and never as text', () => {
    expect(refusalOf(tie(open(429n), identity(429n, { date: START - 60n }), row()))).toBe('DATE_DIFFERS');
    expect(refusalOf(tie(open(429n), identity(429n), row({ gameMatchTime: instant('2026-12-02T02:00:00.5+00:00') })))).toBe('DATE_DIFFERS');
    expect(tie(open(429n), identity(429n), row({ gameMatchTime: instant('2026-12-01T20:00:00-06:00') }))).toMatchObject({ kind: 'tied' });
  });

  it('the hints are exactly the row’s, in any order', () => {
    const reversed = [
      { seat: 3, id: KEY },
      { seat: 2, id: SEAT_2 },
    ];
    expect(tie(open(429n), identity(429n, { hints: reversed }), row())).toMatchObject({ kind: 'tied' });
    expect(refusalOf(tie(open(429n), identity(429n, { hints: [{ seat: 3, id: KEY }] }), row()))).toBe('HINTS_DIFFER');
    expect(refusalOf(tie(open(429n), identity(429n, { hints: [{ seat: 2, id: 'another-id' }, { seat: 3, id: KEY }] }), row()))).toBe('HINTS_DIFFER');
  });

  it('a row with no seat-2 id (null) expects the key alone; a non-null id, even empty, must be on the game', () => {
    const keyOnly = [{ seat: 3, id: KEY }];
    expect(tie(open(429n), identity(429n, { hints: keyOnly }), row({ feedIds: { seat2: null, seat3: KEY } }))).toMatchObject({ kind: 'tied' });
    expect(refusalOf(tie(open(429n), identity(429n), row({ feedIds: { seat2: null, seat3: KEY } })))).toBe('HINTS_DIFFER');
    expect(refusalOf(tie(open(429n), identity(429n, { hints: keyOnly }), row({ feedIds: { seat2: '', seat3: KEY } })))).toBe('HINTS_DIFFER');
  });

  it('a near-copy with a lower id, dated one minute off, and another with an extra hint: both refused, the creator’s game tied', () => {
    const offByAMinute = tie(open(427n), identity(427n, { date: START - 60n }), row());
    const extraHint = tie(open(428n), identity(428n, { hints: [...identity(428n).hints, { seat: 4, id: 'a-made-up-seat-4-id' }] }), row());
    const creators = tie(open(429n), identity(429n), row());
    expect(refusalOf(offByAMinute)).toBe('DATE_DIFFERS');
    expect(refusalOf(extraHint)).toBe('HINTS_DIFFER');
    const { chosen, copies } = chooseLowest([tied(creators)]);
    expect(chosen.get(KEY)).toBe(429n);
    expect(copies).toEqual([]);
  });

  it('two exact copies for one row: the lower id is chosen, and the other is refused with its own values', () => {
    const { chosen, copies } = chooseLowest([tied(tie(open(433n), identity(433n), row())), tied(tie(open(430n), identity(430n), row()))]);
    expect(chosen.get(KEY)).toBe(430n);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ kind: 'refused', gameId: 433n, refusal: 'NOT_THE_LOWEST_COPY', chain: { gameId: '433' }, feed: { feedIds: { seat3: KEY } } });
  });

  it('copies of two rows are chosen apart, each the lowest of its own row', () => {
    const otherKey = 'another-made-up-seat-3-id';
    const other = (gameId: bigint): Tied =>
      tied(
        tie(
          open(gameId),
          identity(gameId, { hints: [{ seat: 3, id: otherKey }] }),
          row({ gameId: otherKey, feedIds: { seat2: null, seat3: otherKey } }),
        ),
      );
    const { chosen, copies } = chooseLowest([tied(tie(open(440n), identity(440n), row())), other(441n), other(439n), tied(tie(open(442n), identity(442n), row()))]);
    expect(chosen.get(KEY)).toBe(440n);
    expect(chosen.get(otherKey)).toBe(439n);
    expect(copies.map((c) => c.gameId).sort()).toEqual([441n, 442n]);
  });

  it('the start band alone: date and hints are the row’s, and the written start lies two hours before the primary start', () => {
    const early = START - 7_200n;
    const a = tie(open(429n, { start: early }), identity(429n), row(), [REPORTER], early - 600n);
    expect(refusalOf(a)).toBe('START_OUT_OF_BAND');
  });

  it('the band’s edges: an hour before the primary start and the primary start itself pass; a second outside either does not', () => {
    const h = START - 7_200n;
    const at = (start: bigint): string => refusalOf(tie(open(429n, { start }), identity(429n), row(), [REPORTER], h));
    expect(at(START - 3_600n)).toBe('tied');
    expect(at(START)).toBe('tied');
    expect(at(START - 3_601n)).toBe('START_OUT_OF_BAND');
    expect(at(START + 1n)).toBe('START_OUT_OF_BAND');
  });
});
