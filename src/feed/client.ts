/**
 * The reference feed's two routes for one game, by the key: the game's row and its latest numbers. One request a
 * call, with no retry, no redirect and a timeout the caller sets. The key is sent percent-encoded as one path segment,
 * and an answer counts as the key's only where its `gameId` is the key, byte for byte (and, for the row, where its
 * seat-3 id is too). Every field is read by name. A price or a line is the number served, or null where null was
 * served; a field that is absent makes the answer `unreadable`, never null, and nothing is defaulted. Times are read
 * as instants. A team served as the fallback the feed uses for a team it does not know is `teamUnknown`.
 *
 * No answer carries a body or a transport error's own text, and no detail carries the feed's URL: a value the feed
 * sends can echo it, so each part of the URL is taken out of a detail before the answer is returned.
 */

import { clip, shortened } from '../detail/index.js';
import type { Url } from '../settings/index.js';
import { readInstant, type Instant } from './time.js';

export interface FeedOptions {
  url: Url;
  /** Each request's timeout, in milliseconds. */
  timeoutMs: number;
  fetch?: typeof fetch;
}

export interface FeedIds {
  /** The row's seat-2 id; null where the row has none. An empty string is served, and kept, as it is. */
  seat2: string | null;
  /** The row's seat-3 id: the key itself. */
  seat3: string;
}

export interface GameRow {
  gameId: string;
  /** The row's `sport`, lowercased. */
  league: string;
  /** The teams' names, byte for byte as served. */
  home: string;
  away: string;
  /** The raw primary start. */
  gameMatchTime: Instant;
  /** The bounded earliest start. */
  matchTime: Instant;
  feedIds: FeedIds;
}

export type Unreadable = { kind: 'unreadable'; status: number | null; detail: string };
export type NotSent = { kind: 'notSent'; detail: string };

export type RowAnswer =
  | ({ kind: 'row'; status: 200 } & GameRow)
  | { kind: 'teamUnknown'; status: 200; teams: Array<'home' | 'away'> }
  | { kind: 'notFound'; status: 404 }
  | Unreadable
  | NotSent;

export interface Stamps {
  /** When the feed's own row last moved. */
  upstreamLastUpdated: Instant;
  /** When the writer last read it. */
  pollCapturedAt: Instant;
  /** When a price or the line last changed. */
  changedAt: Instant;
}

/** What a market's answer holds beside its numbers. */
export interface MarketRead {
  at: Stamps;
  /** The feed's words for why the market has no number, cleaned and cut short; absent where it gives none. */
  noNumberReason?: string;
}

export interface MoneylineOdds extends MarketRead {
  awayOddsAmerican: number | null;
  homeOddsAmerican: number | null;
}

export interface SpreadOdds extends MarketRead {
  /** The home team's handicap, as stored: negative where home is favoured. */
  homeLine: number | null;
  /** The negative of `homeLine`, as served. */
  awayLine: number | null;
  awayOddsAmerican: number | null;
  homeOddsAmerican: number | null;
}

export interface TotalOdds extends MarketRead {
  line: number | null;
  overOddsAmerican: number | null;
  underOddsAmerican: number | null;
}

export interface GameOdds {
  gameId: string;
  /** Each market, or null where the feed holds no row for it. */
  moneyline: MoneylineOdds | null;
  spread: SpreadOdds | null;
  total: TotalOdds | null;
}

export type OddsAnswer = ({ kind: 'odds'; status: 200 } & GameOdds) | { kind: 'notFound'; status: 404 } | Unreadable | NotSent;

/** The name and abbreviation the feed serves for a team it does not know. */
export const UNKNOWN_TEAM = { name: 'Unknown', abbreviation: '???' } as const;

class Fault extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

function obj(v: unknown, where: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Fault(`${where}: not an object`);
  return v as Record<string, unknown>;
}

function need(o: Record<string, unknown>, key: string, where: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(o, key)) throw new Fault(`${where}: no ${key}`);
  return o[key];
}

function str(o: Record<string, unknown>, key: string, where: string): string {
  const v = need(o, key, where);
  if (typeof v !== 'string') throw new Fault(`${where}.${key}: not a string`);
  return v;
}

/** A number as served, or null where null was served. Absent is a fault, never null. */
function num(o: Record<string, unknown>, key: string, where: string): number | null {
  const v = need(o, key, where);
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Fault(`${where}.${key}: not a number or null`);
  return v;
}

function instant(o: Record<string, unknown>, key: string, where: string): Instant {
  const v = str(o, key, where);
  const i = readInstant(v);
  if (i === null) throw new Fault(`${where}.${key}: not a date and time with its offset, ${clip(v)}`);
  return i;
}

function stamps(o: Record<string, unknown>, where: string): Stamps {
  return { upstreamLastUpdated: instant(o, 'upstreamLastUpdated', where), pollCapturedAt: instant(o, 'pollCapturedAt', where), changedAt: instant(o, 'changedAt', where) };
}

/** One market's object, or null where null was served; its `market` must name it. */
function market<T>(odds: Record<string, unknown>, name: 'moneyline' | 'spread' | 'total', read: (o: Record<string, unknown>, where: string) => T): T | null {
  const v = need(odds, name, 'odds');
  if (v === null) return null;
  const where = `odds.${name}`;
  const o = obj(v, where);
  const named = need(o, 'market', where);
  if (named !== name) throw new Fault(`${where}.market: ${clip(named)}`);
  return read(o, where);
}

/** A row read whole, or the fault that makes it unreadable; its teams are judged after, by the caller. */
function readRow(body: unknown, key: string): GameRow & { teams: { home: { name: string; abbreviation: string }; away: { name: string; abbreviation: string } } } {
  const o = obj(body, 'row');
  const gameId = str(o, 'gameId', 'row');
  if (gameId !== key) throw new Fault('row.gameId: the row is for another key');
  const team = (side: 'homeTeam' | 'awayTeam') => {
    const t = obj(need(o, side, 'row'), `row.${side}`);
    return { name: str(t, 'name', `row.${side}`), abbreviation: str(t, 'abbreviation', `row.${side}`) };
  };
  const ids = obj(need(o, 'feedIds', 'row'), 'row.feedIds');
  const seat2 = need(ids, 'seat2', 'row.feedIds');
  if (seat2 !== null && typeof seat2 !== 'string') throw new Fault('row.feedIds.seat2: not a string or null');
  const seat3 = str(ids, 'seat3', 'row.feedIds');
  if (seat3 !== key) throw new Fault('row.feedIds.seat3: not the key');
  const home = team('homeTeam');
  const away = team('awayTeam');
  return {
    gameId,
    league: str(o, 'sport', 'row').toLowerCase(),
    home: home.name,
    away: away.name,
    gameMatchTime: instant(o, 'gameMatchTime', 'row'),
    matchTime: instant(o, 'matchTime', 'row'),
    feedIds: { seat2, seat3 },
    teams: { home, away },
  };
}

/**
 * What a market's object holds beside its numbers: its three times, and the feed's reason for having no number where it
 * gives one as text. The reason decides nothing, so an answer without it, or with it in another form, is read as whole.
 */
function besides(o: Record<string, unknown>, where: string, shown: (text: string) => string): MarketRead {
  const { blend } = o;
  const reason: unknown = typeof blend === 'object' && blend !== null && 'noNumberReason' in blend ? blend.noNumberReason : null;
  return { at: stamps(o, where), ...(typeof reason === 'string' ? { noNumberReason: shown(reason) } : {}) };
}

function readOdds(body: unknown, key: string, shown: (text: string) => string): GameOdds {
  const o = obj(body, 'odds');
  const gameId = str(o, 'gameId', 'odds');
  if (gameId !== key) throw new Fault('odds.gameId: the numbers are for another key');
  const odds = obj(need(o, 'odds', 'odds'), 'odds.odds');
  const moneyline = market(odds, 'moneyline', (m, w) => ({ ...besides(m, w, shown), awayOddsAmerican: num(m, 'awayOddsAmerican', w), homeOddsAmerican: num(m, 'homeOddsAmerican', w) }));
  const spread = market(odds, 'spread', (m, w) => {
    const homeLine = num(m, 'homeLine', w);
    const awayLine = num(m, 'awayLine', w);
    // The away line is the negative of the home line, and null with it: numbers that disagree are not read.
    if ((homeLine === null) !== (awayLine === null) || (homeLine !== null && awayLine !== -homeLine)) throw new Fault(`${w}.awayLine: not the negative of homeLine`);
    return { ...besides(m, w, shown), homeLine, awayLine, awayOddsAmerican: num(m, 'awayOddsAmerican', w), homeOddsAmerican: num(m, 'homeOddsAmerican', w) };
  });
  const total = market(odds, 'total', (m, w) => ({ ...besides(m, w, shown), line: num(m, 'line', w), overOddsAmerican: num(m, 'overOddsAmerican', w), underOddsAmerican: num(m, 'underOddsAmerican', w) }));
  return { gameId, moneyline, spread, total };
}

type Exchange = { kind: 'answer'; status: number; body: unknown; json: boolean } | { kind: 'none'; detail: string };

/** The key as one path segment, every character the path would read as its own percent-encoded; or why it is not sent. */
function segmentOf(key: string): string | NotSent {
  if (key === '') return { kind: 'notSent', detail: 'the key is empty' };
  // The encoding leaves "." and ".." as they are, and a URL resolves them away: the request would leave its route.
  if (key === '.' || key === '..') return { kind: 'notSent', detail: 'the key is a dot segment, which a URL resolves away' };
  try {
    return encodeURIComponent(key);
  } catch {
    // A lone half of a surrogate pair has no encoding as text.
    return { kind: 'notSent', detail: 'the key is not text that can be encoded' };
  }
}

export class FeedClient {
  readonly #url: Url;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: FeedOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) throw new Error('feed: timeoutMs must be a whole number above zero');
    this.#url = options.url;
    this.#timeoutMs = options.timeoutMs;
    this.#fetch = options.fetch ?? fetch;
  }

  async #get(path: string): Promise<Exchange> {
    const base = this.#url.reveal().replace(/\/+$/, '');
    let res: Response;
    try {
      res = await this.#fetch(`${base}${path}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      return { kind: 'none', detail: name === 'TimeoutError' || name === 'AbortError' ? 'the feed did not answer in time' : 'no answer from the feed' };
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      return { kind: 'answer', status: res.status, body: null, json: false };
    }
    try {
      return { kind: 'answer', status: res.status, body: JSON.parse(text) as unknown, json: true };
    } catch {
      return { kind: 'answer', status: res.status, body: null, json: false };
    }
  }

  /** The answer to one of the two routes: a 200 read whole by `read`, the feed's 404, or unreadable with what decided it. */
  async #route<T>(path: string, read: (body: unknown) => T): Promise<T | { kind: 'notFound'; status: 404 } | Unreadable> {
    const ex = await this.#get(path);
    if (ex.kind === 'none') return { kind: 'unreadable', status: null, detail: ex.detail };
    const s = ex.status;
    if (!ex.json) return { kind: 'unreadable', status: s, detail: `HTTP ${s}, and the answer is not JSON` };
    const code = typeof ex.body === 'object' && ex.body !== null && !Array.isArray(ex.body) ? (ex.body as Record<string, unknown>).code : undefined;
    // A value the feed sent can echo the feed's URL: a detail that shows one has the URL's parts taken out.
    if (s === 404) return code === 'NOT_FOUND' ? { kind: 'notFound', status: 404 } : { kind: 'unreadable', status: 404, detail: this.#url.hide(`HTTP 404 with code ${clip(code)}`) };
    if (s !== 200) return { kind: 'unreadable', status: s, detail: this.#url.hide(`HTTP ${s}${code === undefined ? '' : ` with code ${clip(code)}`}`) };
    try {
      return read(ex.body);
    } catch (err) {
      if (err instanceof Fault) return { kind: 'unreadable', status: 200, detail: this.#url.hide(err.detail) };
      throw err;
    }
  }

  /** The game's row, by the key. */
  async gameRow(key: string): Promise<RowAnswer> {
    const segment = segmentOf(key);
    if (typeof segment !== 'string') return segment;
    return this.#route(`/v1/games/${segment}`, (body): RowAnswer => {
      const { teams, ...row } = readRow(body, key);
      // The feed's fallback for a team it does not know: its name and its abbreviation both.
      const unknown = (['home', 'away'] as const).filter((side) => teams[side].name === UNKNOWN_TEAM.name && teams[side].abbreviation === UNKNOWN_TEAM.abbreviation);
      if (unknown.length > 0) return { kind: 'teamUnknown', status: 200, teams: unknown };
      return { kind: 'row', status: 200, ...row };
    });
  }

  /** The game's latest numbers, by the key. */
  async gameOdds(key: string): Promise<OddsAnswer> {
    const segment = segmentOf(key);
    if (typeof segment !== 'string') return segment;
    return this.#route(`/v1/games/${segment}/odds`, (body): OddsAnswer => ({ kind: 'odds', status: 200, ...readOdds(body, key, (text) => this.#url.hide(shortened(text))) }));
  }
}
