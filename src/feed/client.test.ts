// The feed client against a fake of the feed's two routes on the loopback (simulated: no feed behind it). The fake
// serves the interface's own examples as written: (a) a game with all three markets, (b) the same game part filled,
// (c) a games-set number sent as the key, and (d) the game's row with its start moved earlier. Where an example elides
// a value with "…", the case says what fills it. The rest of the cases change one thing of an example each.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { Url } from '../settings/index.js';
import { FeedClient } from './client.js';
import { readInstant } from './time.js';

const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** Example (a): a known game with all three markets, as the interface writes it. */
const EXAMPLE_A = `{
  "gameId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "odds": {
    "moneyline": {
      "upstreamLastUpdated": "2026-12-09T23:41:12+00:00",
      "pollCapturedAt": "2026-12-09T23:41:30.412873+00:00",
      "changedAt": "2026-12-09T22:58:30.118204+00:00",
      "market": "moneyline",
      "awayOddsAmerican": 130,
      "homeOddsAmerican": -150
    },
    "spread": {
      "upstreamLastUpdated": "2026-12-09T23:41:12+00:00",
      "pollCapturedAt": "2026-12-09T23:41:30.412873+00:00",
      "changedAt": "2026-12-09T21:12:00.604310+00:00",
      "market": "spread",
      "awayLine": 3.5,
      "homeLine": -3.5,
      "awayOddsAmerican": -110,
      "homeOddsAmerican": -110
    },
    "total": {
      "upstreamLastUpdated": "2026-12-09T23:41:12+00:00",
      "pollCapturedAt": "2026-12-09T23:41:30.412873+00:00",
      "changedAt": "2026-12-09T23:05:30.990001+00:00",
      "market": "total",
      "line": 224.5,
      "overOddsAmerican": -115,
      "underOddsAmerican": -105
    }
  }
}`;

/** Example (b), its elided timestamps filled with example (a)'s moneyline timestamps. */
const STAMPS = '"upstreamLastUpdated": "2026-12-09T23:41:12+00:00", "pollCapturedAt": "2026-12-09T23:41:30.412873+00:00", "changedAt": "2026-12-09T22:58:30.118204+00:00"';
const EXAMPLE_B = `{
  "gameId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "odds": {
    "moneyline": { ${STAMPS},
                   "market": "moneyline", "awayOddsAmerican": 130, "homeOddsAmerican": -150 },
    "spread":    { ${STAMPS},
                   "market": "spread", "awayLine": null, "homeLine": null,
                   "awayOddsAmerican": null, "homeOddsAmerican": null },
    "total": null
  }
}`;

/** Example (c): the games-set number sent as the key. */
const EXAMPLE_C = '{ "error": "Game not found: 105", "code": "NOT_FOUND" }';

/** Example (d): the game's row, its tip moved earlier, as the interface writes it. Its two elided lines are kept as "…" keys, the second in words of this file's own; the client reads neither. */
const EXAMPLE_D = `{
  "gameId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "slug": "bos-mil-2026-12-09",
  "sport": "nba",
  "matchTime": "2026-12-10T00:30:00+00:00",
  "gameMatchTime": "2026-12-10T01:00:00+00:00",
  "earliestMatchTime": "2026-12-10T01:00:00+00:00",
  "…": "the two provider snapshot fields, named for their feeds, unchanged: one holds 2026-12-10T00:30:00+00:00, the other null",
  "status": "upcoming",
  "homeTeam": { "name": "Milwaukee Bucks", "abbreviation": "MIL" },
  "awayTeam": { "name": "Boston Celtics", "abbreviation": "BOS" },
  "hasOdds": true,
  "contestCreated": false,
  "contestId": null,
  "canCreateContest": true,
  "…": "the three ids of the feeds, unchanged",
  "probablePitchers": { "home": null, "away": null },
  "feedIds": { "seat2": "seat-2-made-up-id", "seat3": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }
}`;

const rowD = (): Record<string, unknown> => JSON.parse(EXAMPLE_D) as Record<string, unknown>;
const oddsA = (): Record<string, unknown> => JSON.parse(EXAMPLE_A) as Record<string, unknown>;

type Reply = { status: number; raw: string; headers?: Record<string, string> } | 'drop' | 'silent';

/** The fake's books: by the decoded key, its row and its numbers. A key with no entry gets the feed's 404. */
let rows = new Map<string, string>();
let odds = new Map<string, string>();
/** A reply for the next request, ahead of the books. */
let next: Reply | null = null;
/** The old defect, served on purpose: a key followed by NUL and more is answered with the key's own entry. */
let alias = false;
let seen: string[] = [];
let base = '';

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const raw = req.url ?? '';
  seen.push(raw);
  // The feed's two routes are GET only: any other method is answered 405, whatever the case planned.
  if (req.method !== 'GET') {
    res.writeHead(405);
    res.end();
    return;
  }
  const reply = next;
  next = null;
  if (reply === 'silent') return;
  if (reply === 'drop') {
    res.socket?.destroy();
    return;
  }
  const send = (r: { status: number; raw: string; headers?: Record<string, string> }) => {
    res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) });
    res.end(r.raw);
  };
  if (reply !== null) return send(reply);
  const m = /^\/made-up-key-0123456789\/v1\/games\/([^/]+)(\/odds)?$/.exec(raw);
  if (m === null) return send({ status: 404, raw: '{"error":"Route not found","code":"ROUTE"}' });
  let key = decodeURIComponent(m[1] as string);
  if (alias && key.includes('\u0000')) key = key.slice(0, key.indexOf('\u0000'));
  const book = m[2] === undefined ? rows : odds;
  const body = book.get(key);
  return send(body === undefined ? { status: 404, raw: JSON.stringify({ error: `Game not found: ${key}`, code: 'NOT_FOUND' }) } : { status: 200, raw: body });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/made-up-key-0123456789`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  rows = new Map([[KEY, EXAMPLE_D]]);
  odds = new Map([[KEY, EXAMPLE_A]]);
  next = null;
  alias = false;
  seen = [];
});

const feed = (timeoutMs = 5_000) => new FeedClient({ url: new Url(base), timeoutMs });
const micros = (iso: string) => BigInt(Date.parse(iso)) * 1_000n;

describe('the interface examples', () => {
  it('(a) every number by name, literal: home and away, over and under, each line, each time', async () => {
    const a = await feed().gameOdds(KEY);
    expect(seen).toEqual([`/made-up-key-0123456789/v1/games/${KEY}/odds`]);
    expect(a.kind).toBe('odds');
    if (a.kind !== 'odds') return;
    expect(a.gameId).toBe(KEY);
    expect(a.moneyline).toMatchObject({ homeOddsAmerican: -150, awayOddsAmerican: 130 });
    expect(a.spread).toMatchObject({ homeLine: -3.5, awayLine: 3.5, homeOddsAmerican: -110, awayOddsAmerican: -110 });
    expect(a.total).toMatchObject({ line: 224.5, overOddsAmerican: -115, underOddsAmerican: -105 });
    expect(a.moneyline?.at).toEqual({
      upstreamLastUpdated: { served: '2026-12-09T23:41:12+00:00', epochMicros: micros('2026-12-09T23:41:12Z') },
      pollCapturedAt: { served: '2026-12-09T23:41:30.412873+00:00', epochMicros: micros('2026-12-09T23:41:30Z') + 412_873n },
      changedAt: { served: '2026-12-09T22:58:30.118204+00:00', epochMicros: micros('2026-12-09T22:58:30Z') + 118_204n },
    });
    expect(a.total?.at.changedAt.epochMicros).toBe(micros('2026-12-09T23:05:30Z') + 990_001n);
  });

  it("(b) a game part filled: the spread's four nulls as served, the total null, the moneyline whole", async () => {
    odds.set(KEY, EXAMPLE_B);
    const a = await feed().gameOdds(KEY);
    expect(a).toMatchObject({ kind: 'odds', total: null, moneyline: { homeOddsAmerican: -150, awayOddsAmerican: 130 } });
    if (a.kind !== 'odds') return;
    expect([a.spread?.homeLine, a.spread?.awayLine, a.spread?.homeOddsAmerican, a.spread?.awayOddsAmerican]).toEqual([null, null, null, null]);
  });

  it("(c) the games-set number sent as the key: the feed's 404, notFound, on both routes", async () => {
    next = { status: 404, raw: EXAMPLE_C };
    expect(await feed().gameOdds('105')).toEqual({ kind: 'notFound', status: 404 });
    expect(await feed().gameRow('105')).toEqual({ kind: 'notFound', status: 404 });
    expect(seen).toEqual(['/made-up-key-0123456789/v1/games/105/odds', '/made-up-key-0123456789/v1/games/105']);
  });

  it('(d) the row: the league, the teams by side, the two starts kept apart, the hints by seat', async () => {
    expect(await feed().gameRow(KEY)).toEqual({
      kind: 'row',
      status: 200,
      gameId: KEY,
      league: 'nba',
      home: 'Milwaukee Bucks',
      away: 'Boston Celtics',
      gameMatchTime: { served: '2026-12-10T01:00:00+00:00', epochMicros: 1_796_864_400_000_000n },
      matchTime: { served: '2026-12-10T00:30:00+00:00', epochMicros: 1_796_862_600_000_000n },
      feedIds: { seat2: 'seat-2-made-up-id', seat3: KEY },
    });
  });
});

describe('the key', () => {
  it('the alias, a standing regression: a request for the key followed by NUL and more, answered with the key\'s own entry, is unreadable on both routes', async () => {
    alias = true;
    const aliased = `${KEY}\u0000m2`;
    expect(await feed().gameRow(aliased)).toEqual({ kind: 'unreadable', status: 200, detail: 'row.gameId: the row is for another key' });
    expect(await feed().gameOdds(aliased)).toEqual({ kind: 'unreadable', status: 200, detail: 'odds.gameId: the numbers are for another key' });
    expect(seen).toEqual([`/made-up-key-0123456789/v1/games/${KEY}%00m2`, `/made-up-key-0123456789/v1/games/${KEY}%00m2/odds`]);
    // The control: the key itself, through the same fake, is read on both routes.
    expect((await feed().gameRow(KEY)).kind).toBe('row');
    expect((await feed().gameOdds(KEY)).kind).toBe('odds');
  });

  it("only the answer's gameId another key, every other field the key's (its seat-3 id included): unreadable on both routes", async () => {
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    rows.set(KEY, JSON.stringify({ ...rowD(), gameId: other }));
    odds.set(KEY, JSON.stringify({ ...oddsA(), gameId: other }));
    expect(await feed().gameRow(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'row.gameId: the row is for another key' });
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'odds.gameId: the numbers are for another key' });
  });

  it('keys holding a slash, a question mark, a hash, a percent sign, a space and letters past ASCII reach the feed as one encoded segment, and come back as the key', async () => {
    const keys = ['a/b', 'a?b=c', 'a#b', 'a%2Fb', 'a b', 'ñandú-é'];
    for (const key of keys) {
      rows.set(key, JSON.stringify({ ...rowD(), gameId: key, feedIds: { seat2: null, seat3: key } }));
      odds.set(key, JSON.stringify({ ...oddsA(), gameId: key }));
    }
    for (const key of keys) {
      expect(await feed().gameRow(key), key).toMatchObject({ kind: 'row', gameId: key, feedIds: { seat3: key } });
      expect(await feed().gameOdds(key), key).toMatchObject({ kind: 'odds', gameId: key });
    }
    const segments = seen.map((p) => /^\/made-up-key-0123456789\/v1\/games\/([^/]+)(\/odds)?$/.exec(p)?.[1]);
    expect(segments.map((s) => (s === undefined ? null : decodeURIComponent(s)))).toEqual(keys.flatMap((k) => [k, k]));
  });

  it('an empty key, and one that cannot be encoded as text, are not sent on either route; the key itself is sent on both', async () => {
    for (const read of [(k: string) => feed().gameRow(k), (k: string) => feed().gameOdds(k)]) {
      expect(await read('')).toEqual({ kind: 'notSent', detail: 'the key is empty' });
      expect(await read('a\ud800')).toEqual({ kind: 'notSent', detail: 'the key is not text that can be encoded' });
    }
    expect(seen).toEqual([]);
    // The control: the key itself, on both routes.
    expect((await feed().gameRow(KEY)).kind).toBe('row');
    expect((await feed().gameOdds(KEY)).kind).toBe('odds');
  });

  it('a key of "." or "..", which a URL resolves away, is not sent on either route; "..." is one segment, and is sent', async () => {
    for (const key of ['.', '..']) {
      expect(await feed().gameRow(key), key).toEqual({ kind: 'notSent', detail: 'the key is a dot segment, which a URL resolves away' });
      expect(await feed().gameOdds(key), key).toEqual({ kind: 'notSent', detail: 'the key is a dot segment, which a URL resolves away' });
    }
    expect(seen).toEqual([]);
    // The control: three dots are no dot segment. The request keeps its route, and the fake has no such game.
    expect(await feed().gameRow('...')).toEqual({ kind: 'notFound', status: 404 });
    expect(seen).toEqual(['/made-up-key-0123456789/v1/games/...']);
  });
});

describe('the numbers', () => {
  it('a home underdog and a pick\'em, served as they are', async () => {
    const withSpread = (homeLine: number, awayLine: number) => {
      const body = oddsA();
      (body.odds as { spread: Record<string, unknown> }).spread = { ...(body.odds as { spread: Record<string, unknown> }).spread, homeLine, awayLine };
      return JSON.stringify(body);
    };
    odds.set(KEY, withSpread(3.5, -3.5));
    expect(await feed().gameOdds(KEY)).toMatchObject({ kind: 'odds', spread: { homeLine: 3.5, awayLine: -3.5 } });
    odds.set(KEY, withSpread(0, 0));
    expect(await feed().gameOdds(KEY)).toMatchObject({ kind: 'odds', spread: { homeLine: 0, awayLine: 0 } });
    // An away line that is not the negative of the home line is not read.
    odds.set(KEY, withSpread(-3.5, -3.5));
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'odds.spread.awayLine: not the negative of homeLine' });
  });

  it('the spread at two different prices: the away price and the home price, each as served', async () => {
    const body = oddsA();
    const spread = (body.odds as { spread: Record<string, unknown> }).spread;
    (body.odds as { spread: Record<string, unknown> }).spread = { ...spread, awayOddsAmerican: -105, homeOddsAmerican: -115 };
    odds.set(KEY, JSON.stringify(body));
    expect(await feed().gameOdds(KEY)).toMatchObject({ kind: 'odds', spread: { awayLine: 3.5, homeLine: -3.5, awayOddsAmerican: -105, homeOddsAmerican: -115 } });
  });

  it('one moneyline price null, the other kept; a null is never read as 0', async () => {
    const body = oddsA();
    (body.odds as { moneyline: Record<string, unknown> }).moneyline.homeOddsAmerican = null;
    odds.set(KEY, JSON.stringify(body));
    const a = await feed().gameOdds(KEY);
    expect(a).toMatchObject({ kind: 'odds', moneyline: { homeOddsAmerican: null, awayOddsAmerican: 130 } });
    if (a.kind === 'odds') expect(a.moneyline?.homeOddsAmerican).toBeNull();
  });

  it('a field absent is unreadable, never null: each price, line and time of each market, and each market', async () => {
    const markets = oddsA().odds as Record<string, Record<string, unknown>>;
    for (const [name, m] of Object.entries(markets)) {
      for (const field of Object.keys(m)) {
        const body = oddsA();
        delete (body.odds as Record<string, Record<string, unknown>>)[name]?.[field];
        odds.set(KEY, JSON.stringify(body));
        expect(await feed().gameOdds(KEY), `${name}.${field}`).toEqual({ kind: 'unreadable', status: 200, detail: `odds.${name}: no ${field}` });
      }
      const body = oddsA();
      delete (body.odds as Record<string, unknown>)[name];
      odds.set(KEY, JSON.stringify(body));
      expect(await feed().gameOdds(KEY), name).toEqual({ kind: 'unreadable', status: 200, detail: `odds: no ${name}` });
    }
  });

  it('the probe pair: the keys in another order are read the same; one renamed is unreadable; a market under another market\'s name is unreadable', async () => {
    const reversed = oddsA();
    const inner = reversed.odds as Record<string, Record<string, unknown>>;
    reversed.odds = Object.fromEntries(Object.entries(inner).reverse().map(([k, v]) => [k, Object.fromEntries(Object.entries(v).reverse())]));
    odds.set(KEY, JSON.stringify(Object.fromEntries(Object.entries(reversed).reverse())));
    const a = await feed().gameOdds(KEY);
    odds.set(KEY, EXAMPLE_A);
    expect(a).toEqual(await feed().gameOdds(KEY));
    const renamed = oddsA();
    const total = (renamed.odds as Record<string, Record<string, unknown>>).total as Record<string, unknown>;
    total.over = total.overOddsAmerican;
    delete total.overOddsAmerican;
    odds.set(KEY, JSON.stringify(renamed));
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'odds.total: no overOddsAmerican' });
    const swapped = oddsA();
    const books = swapped.odds as Record<string, unknown>;
    books.moneyline = (oddsA().odds as Record<string, unknown>).spread;
    odds.set(KEY, JSON.stringify(swapped));
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'odds.moneyline.market: "spread"' });
  });

  it('a price or line that is not a number, and a time with no offset, are unreadable', async () => {
    const asText = oddsA();
    (asText.odds as Record<string, Record<string, unknown>>).moneyline!.homeOddsAmerican = '-150';
    odds.set(KEY, JSON.stringify(asText));
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'odds.moneyline.homeOddsAmerican: not a number or null' });
    const noOffset = oddsA();
    (noOffset.odds as Record<string, Record<string, unknown>>).total!.changedAt = '2026-12-09T23:05:30';
    odds.set(KEY, JSON.stringify(noOffset));
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'odds.total.changedAt: not a date and time with its offset, "2026-12-09T23:05:30"' });
  });
});

describe('the row', () => {
  it("a team served as the feed's fallback, Unknown and ???: teamUnknown; the same row with the team's own name and abbreviation: row", async () => {
    rows.set(KEY, JSON.stringify({ ...rowD(), awayTeam: { name: 'Unknown', abbreviation: '???' } }));
    expect(await feed().gameRow(KEY)).toEqual({ kind: 'teamUnknown', status: 200, teams: ['away'] });
    rows.set(KEY, JSON.stringify({ ...rowD(), homeTeam: { name: 'Unknown', abbreviation: '???' }, awayTeam: { name: 'Unknown', abbreviation: '???' } }));
    expect(await feed().gameRow(KEY)).toEqual({ kind: 'teamUnknown', status: 200, teams: ['home', 'away'] });
    rows.set(KEY, JSON.stringify({ ...rowD(), awayTeam: { name: 'Boston Celtics', abbreviation: 'BOS' } }));
    expect(await feed().gameRow(KEY)).toMatchObject({ kind: 'row', away: 'Boston Celtics' });
  });

  it('seat 3 another id: unreadable; seat 2 null: null; seat 2 absent: unreadable; seat 2 empty: the empty string, as served', async () => {
    const withIds = (feedIds: Record<string, unknown>) => JSON.stringify({ ...rowD(), feedIds });
    rows.set(KEY, withIds({ seat2: 'seat-2-made-up-id', seat3: 'another' }));
    expect(await feed().gameRow(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'row.feedIds.seat3: not the key' });
    rows.set(KEY, withIds({ seat2: null, seat3: KEY }));
    expect(await feed().gameRow(KEY)).toMatchObject({ kind: 'row', feedIds: { seat2: null, seat3: KEY } });
    rows.set(KEY, withIds({ seat3: KEY }));
    expect(await feed().gameRow(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'row.feedIds: no seat2' });
    rows.set(KEY, withIds({ seat2: '', seat3: KEY }));
    expect(await feed().gameRow(KEY)).toMatchObject({ kind: 'row', feedIds: { seat2: '', seat3: KEY } });
    const { feedIds: _gone, ...noIds } = rowD();
    rows.set(KEY, JSON.stringify(noIds));
    expect(await feed().gameRow(KEY)).toEqual({ kind: 'unreadable', status: 200, detail: 'row: no feedIds' });
  });

  it('each field the row is read for, absent: unreadable', async () => {
    for (const field of ['gameId', 'sport', 'homeTeam', 'awayTeam', 'gameMatchTime', 'matchTime']) {
      const body = rowD();
      delete body[field];
      rows.set(KEY, JSON.stringify(body));
      expect(await feed().gameRow(KEY), field).toEqual({ kind: 'unreadable', status: 200, detail: `row: no ${field}` });
    }
  });
});

describe('the answers that are not a body', () => {
  it("429, 500, 503, a timeout, a dropped connection and a body that is not JSON: unreadable, with the status; no detail names the feed's address", async () => {
    const answers = [];
    next = { status: 429, raw: '{"error":"Too many requests from this IP, please slow down.","code":"RATE_LIMIT_EXCEEDED"}' };
    answers.push(await feed().gameOdds(KEY));
    next = { status: 500, raw: '{"error":"Failed to fetch odds.","code":"INTERNAL_ERROR"}' };
    answers.push(await feed().gameOdds(KEY));
    next = { status: 503, raw: '<html>unavailable</html>' };
    answers.push(await feed().gameRow(KEY));
    next = 'silent';
    answers.push(await feed(300).gameRow(KEY));
    next = 'drop';
    answers.push(await feed().gameOdds(KEY));
    next = { status: 200, raw: 'not json' };
    answers.push(await feed().gameRow(KEY));
    expect(answers).toEqual([
      { kind: 'unreadable', status: 429, detail: 'HTTP 429 with code "RATE_LIMIT_EXCEEDED"' },
      { kind: 'unreadable', status: 500, detail: 'HTTP 500 with code "INTERNAL_ERROR"' },
      { kind: 'unreadable', status: 503, detail: 'HTTP 503, and the answer is not JSON' },
      { kind: 'unreadable', status: null, detail: 'the feed did not answer in time' },
      { kind: 'unreadable', status: null, detail: 'no answer from the feed' },
      { kind: 'unreadable', status: 200, detail: 'HTTP 200, and the answer is not JSON' },
    ]);
    expect(JSON.stringify(answers)).not.toContain('made-up-key');
    expect(JSON.stringify(answers)).not.toContain('127.0.0.1');
  });

  it("a 404 that is not the feed's NOT_FOUND is unreadable, not notFound", async () => {
    next = { status: 404, raw: '{"error":"Route not found","code":"ROUTE"}' };
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 404, detail: 'HTTP 404 with code "ROUTE"' });
  });

  it("a fetch that fails with the feed's URL in its cause: no answer, and neither the URL nor the error's own words in it", async () => {
    const failing: typeof fetch = async (input) => {
      throw new TypeError('fetch failed', { cause: new Error(`connect ECONNREFUSED ${String(input)}`) });
    };
    const f = new FeedClient({ url: new Url(base), timeoutMs: 5_000, fetch: failing });
    const answers = [await f.gameRow(KEY), await f.gameOdds(KEY)];
    expect(JSON.stringify(answers)).not.toContain('made-up-key');
    expect(JSON.stringify(answers)).not.toContain('ECONNREFUSED');
    expect(answers).toEqual([
      { kind: 'unreadable', status: null, detail: 'no answer from the feed' },
      { kind: 'unreadable', status: null, detail: 'no answer from the feed' },
    ]);
  });

  it("a redirect is no answer: a 302 to the key's own route is unreadable, and its target is never asked", async () => {
    next = { status: 302, raw: '', headers: { location: `/made-up-key-0123456789/v1/games/${KEY}` } };
    expect(await feed().gameRow(KEY)).toEqual({ kind: 'unreadable', status: null, detail: 'no answer from the feed' });
    expect(seen).toEqual([`/made-up-key-0123456789/v1/games/${KEY}`]);
  });
});

describe("no detail carries the feed's URL", () => {
  it("a value the feed sends that echoes its URL, whole or a part, short or cut at 40 characters: the URL's parts are taken out of each detail; a value of no part is still named, and a cut is marked", async () => {
    const url = new URL(base);
    const segment = url.pathname.slice(1);
    // The control: the URL the client uses holds the made-up key and the loopback address, and the whole is cut.
    expect(segment).toBe('made-up-key-0123456789');
    expect(base).toContain('127.0.0.1');
    expect(base.length).toBeGreaterThan(40);
    const answers = [];
    next = { status: 404, raw: JSON.stringify({ error: 'A sentence.', code: segment }) };
    answers.push(await feed().gameRow(KEY));
    next = { status: 500, raw: JSON.stringify({ error: 'A sentence.', code: base }) };
    answers.push(await feed().gameOdds(KEY));
    next = { status: 429, raw: JSON.stringify({ code: url.host }) };
    answers.push(await feed().gameOdds(KEY));
    odds.set(KEY, EXAMPLE_A.replace('"market": "moneyline"', `"market": ${JSON.stringify(base)}`));
    answers.push(await feed().gameOdds(KEY));
    expect(answers).toEqual([
      { kind: 'unreadable', status: 404, detail: 'HTTP 404 with code "[url hidden]"' },
      { kind: 'unreadable', status: 500, detail: 'HTTP 500 with code "[url hidden]…"' },
      { kind: 'unreadable', status: 429, detail: 'HTTP 429 with code "[url hidden]"' },
      { kind: 'unreadable', status: 200, detail: 'odds.moneyline.market: "[url hidden]…"' },
    ]);
    const text = JSON.stringify(answers);
    expect(text).not.toContain('made-up');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain(url.port);
    // The bounded diagnostic stays: a value with no part of the URL is named, cleaned, and cut with its mark.
    next = { status: 500, raw: '{"code":"SOMETHING_NEW"}' };
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 500, detail: 'HTTP 500 with code "SOMETHING_NEW"' });
    next = { status: 500, raw: JSON.stringify({ code: `A_CODE_OF_MORE_THAN_FORTY_CHARACTERS_${'X'.repeat(10)}` }) };
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 500, detail: 'HTTP 500 with code "A_CODE_OF_MORE_THAN_FORTY_CHARACTERS_XXX…"' });
  });

  it('a value with marks other than the plain ones: named with each mark as "?"', async () => {
    next = { status: 500, raw: JSON.stringify({ code: 'A "CODE" <with> marks/and{more}' }) };
    expect(await feed().gameOdds(KEY)).toEqual({ kind: 'unreadable', status: 500, detail: 'HTTP 500 with code "A ?CODE? ?with? marks?and?more?"' });
  });
});

describe('times', () => {
  it('are instants: the same instant under two offsets is equal, whatever the text order; a day the month lacks, or a time with no offset, is not read', () => {
    const a = readInstant('2026-12-09T23:41:30.5+00:00');
    const b = readInstant('2026-12-10T05:11:30.500000+05:30');
    expect(a?.epochMicros).toBe(b?.epochMicros);
    expect(readInstant('2026-12-10T00:41:30+01')?.epochMicros).toBe(readInstant('2026-12-09T23:41:30Z')?.epochMicros);
    // Text order and time order differ here: the later text is the earlier instant.
    const early = readInstant('2026-12-10T01:00:00+05:00');
    const late = readInstant('2026-12-09T23:00:00+00:00');
    expect('2026-12-10T01:00:00+05:00' > '2026-12-09T23:00:00+00:00').toBe(true);
    expect((early?.epochMicros ?? 0n) < (late?.epochMicros ?? 0n)).toBe(true);
    for (const bad of ['2026-11-31T00:00:00+00:00', '2026-12-09T24:00:00+00:00', '2026-12-09T23:41:30', '2026-12-09 23:41:30+00:00', '2026-12-09T23:41:30.1234567+00:00', '']) expect(readInstant(bad), bad).toBeNull();
  });
});

describe('why a market has no number', () => {
  /** Example (b) with its spread's prices null and one more field on it, as given. */
  const withBlend = (blend: string): string => EXAMPLE_B.replace('"market": "spread",', `"market": "spread", ${blend}`);

  it('the feed’s words come with that market, and with no other', async () => {
    odds.set(KEY, withBlend('"blend": { "sourcesAtLine": 1, "sourcesCounted": 2, "noNumberReason": "too few sources" },'));
    const answer = await feed().gameOdds(KEY);
    if (answer.kind !== 'odds') throw new Error(answer.kind);
    expect([answer.spread?.noNumberReason, answer.moneyline?.noNumberReason]).toEqual(['too few sources', undefined]);
  });

  it('none given, or given in another form: the numbers are read as they are, and no words come with them', async () => {
    for (const blend of ['', '"blend": null,', '"blend": {},', '"blend": { "noNumberReason": null },', '"blend": { "noNumberReason": 7 },', '"blend": "too few sources",', '"blend": [1],']) {
      odds.set(KEY, withBlend(blend));
      const answer = await feed().gameOdds(KEY);
      if (answer.kind !== 'odds') throw new Error(`${blend}: ${answer.kind}`);
      expect(answer.spread, blend).not.toHaveProperty('noNumberReason');
      expect(answer.spread?.homeOddsAmerican, blend).toBeNull();
    }
  });

  it('words of any length or content: cleaned, cut short, and with no part of the feed’s URL', async () => {
    const seenWords = [];
    for (const words of ['a price\ntoo long to show', 'x'.repeat(41), base]) {
      odds.set(KEY, withBlend(`"blend": { "noNumberReason": ${JSON.stringify(words)} },`));
      const answer = await feed().gameOdds(KEY);
      if (answer.kind !== 'odds') throw new Error(answer.kind);
      seenWords.push(answer.spread?.noNumberReason);
    }
    expect(seenWords).toEqual(['a price?too long to show', `${'x'.repeat(40)}…`, '[url hidden]…']);
  });
});
