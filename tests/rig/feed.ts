// A fake of the feed's two routes, on loopback, serving rows and numbers the test writes by hand in the served shape:
// a game's row at /v1/games/{key} and its latest numbers at /v1/games/{key}/odds. A key with no row answers the feed's
// 404. Every request is counted, so a test can show what the maker asked.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A row as the feed serves it. */
export interface FeedRow {
  gameId: string;
  sport: string;
  homeTeam: { name: string; abbreviation: string };
  awayTeam: { name: string; abbreviation: string };
  gameMatchTime: string;
  matchTime: string;
  feedIds: { seat2: string | null; seat3: string };
}

export interface Stamps {
  upstreamLastUpdated: string;
  pollCapturedAt: string;
  changedAt: string;
}

export interface FeedOdds {
  moneyline: (Stamps & { market: 'moneyline'; awayOddsAmerican: number | null; homeOddsAmerican: number | null }) | null;
  spread: (Stamps & { market: 'spread'; homeLine: number | null; awayLine: number | null; awayOddsAmerican: number | null; homeOddsAmerican: number | null }) | null;
  total: (Stamps & { market: 'total'; line: number | null; overOddsAmerican: number | null; underOddsAmerican: number | null }) | null;
}

export interface Feed {
  url: string;
  rows: Map<string, FeedRow>;
  odds: Map<string, FeedOdds>;
  /** Keys whose numbers route answers 503, as a feed that is down for them: their row is still served. */
  down: Set<string>;
  /** Every path asked, in order. */
  asked: string[];
  close(): Promise<void>;
}

/** A chain time, in seconds, as the feed writes a time: UTC with six places. */
export function feedTime(seconds: bigint): string {
  return `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19)}.000000+00:00`;
}

/** Stamps all at one time. */
export function stampsAt(seconds: bigint): Stamps {
  const t = feedTime(seconds);
  return { upstreamLastUpdated: t, pollCapturedAt: t, changedAt: t };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export async function startFeed(): Promise<Feed> {
  const feed: Feed = { url: '', rows: new Map(), odds: new Map(), down: new Set(), asked: [], close: async () => undefined };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? '';
    feed.asked.push(path);
    const m = /^\/v1\/games\/([^/]+)(\/odds)?$/.exec(path);
    if (req.method !== 'GET' || m === null) return send(res, 404, { code: 'NOT_FOUND' });
    const key = decodeURIComponent(m[1] as string);
    const row = feed.rows.get(key);
    if (row === undefined) return send(res, 404, { code: 'NOT_FOUND' });
    if (m[2] === undefined) return send(res, 200, row);
    if (feed.down.has(key)) return send(res, 503, { code: 'UNAVAILABLE' });
    const odds = feed.odds.get(key) ?? { moneyline: null, spread: null, total: null };
    return send(res, 200, { gameId: key, odds });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  feed.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  feed.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return feed;
}
