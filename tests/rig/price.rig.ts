// The price, end to end: numbers written by hand into the fake feed, through the maker, to the courier's book. Each
// expected tick, line and bettor's string is worked by hand from the matching contract's per-lot rule (a resting tick
// t risks 100 to win t − 100) and the courier's own form for the bettor's price, floor(t × 100 / (t − 100)) hundredths
// with two places; none comes from the maker's price function. A market the maker refuses is not quoted, and is
// recorded once with its numbers as served.

import { getAddress, type Address } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { postsArrived, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig, type QuoteOnBook } from './maker.js';

let mr: MakerRig;
let maker: MakerOnRig;
const games: Record<string, GameFixture> = {};
const PASSES_AFTER = 2;

const ml = (home: number, away: number) => ({ market: 'moneyline' as const, homeOddsAmerican: home, awayOddsAmerican: away, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' });
const sp = (homeLine: number, home: number, away: number) => ({ market: 'spread' as const, homeLine, awayLine: homeLine === 0 ? 0 : -homeLine, homeOddsAmerican: home, awayOddsAmerican: away, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' });
const tot = (line: number, over: number, under: number) => ({ market: 'total' as const, line, overOddsAmerican: over, underOddsAmerican: under, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' });

beforeAll(async () => {
  mr = await startMakerRig('mm_price');
  games.golden = await mr.tiedGame();
  games.d = await mr.tiedGame({ odds: { moneyline: ml(-500, 380), spread: sp(0, -110, -110), total: null } });
  games.d2 = await mr.tiedGame({ odds: { moneyline: ml(-1800, 1000), spread: null, total: null } });
  games.noBook = await mr.tiedGame({ odds: { moneyline: ml(100, 100), total: null } });
  games.notAmerican = await mr.tiedGame({ odds: { moneyline: ml(-50, 120), spread: sp(-3.5, -110.5, -110) } });
  games.belowZero = await mr.tiedGame({ odds: { total: tot(-5.5, -110, -110), spread: null } });
  games.outOfRange = await mr.tiedGame({ odds: { moneyline: ml(-5000, 4000), spread: null, total: null } });
  games.noDenominator = await mr.tiedGame({ odds: { moneyline: ml(-10000, 5000), spread: null, total: null } });
  maker = await mr.open();
  await maker.pass();
  const step = await mr.handStep(maker);
  if (step.kind !== 'sent') throw new Error(`the hand step: ${JSON.stringify(step)}`);
  await mr.rig.mine(1);
  await maker.pass();
  for (let i = 0; i < PASSES_AFTER; i++) await maker.pass();
});
afterAll(async () => {
  await mr?.close();
});

/** A game's quotes as the book lists them: market address, line, side, tick and the bettor's string. */
async function listed(g: GameFixture): Promise<Array<[Address, number, number, number, string]>> {
  const book: QuoteOnBook[] = await mr.book(g.gameId);
  return book.map((q) => [getAddress(q.scorer), q.lineTicks, q.positionType, q.oddsTick, q.bettorPrice] as [Address, number, number, number, string]).sort((a, b) => a[0].localeCompare(b[0]) || a[2] - b[2]);
}

function sorted(rows: Array<[Address, number, number, number, string]>): Array<[Address, number, number, number, string]> {
  return [...rows].sort((a, b) => a[0].localeCompare(b[0]) || a[2] - b[2]);
}

function signed(g: GameFixture): EventLine[] {
  return mr.events(maker).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === g.gameId.toString());
}

function refusedRecords(g: GameFixture): EventLine[] {
  return mr.events(maker).filter((e) => e.kind === 'priceRefused' && e.gameId === g.gameId.toString());
}

describe('the price on the book', () => {
  it('spread −110/−110 at −3.5, moneyline −200/+170, total 224.5 at −115/−105: line −35 at 204 and 204, 157 and 290, line 2245 at 199 and 208', async () => {
    const a = mr.rig.addresses;
    expect(await listed(games.golden as GameFixture)).toEqual(
      sorted([
        [getAddress(a.spread), -35, 0, 204, '1.96'],
        [getAddress(a.spread), -35, 1, 204, '1.96'],
        [getAddress(a.moneyline), 0, 0, 157, '2.75'],
        [getAddress(a.moneyline), 0, 1, 290, '1.52'],
        [getAddress(a.total), 2245, 0, 199, '2.01'],
        [getAddress(a.total), 2245, 1, 208, '1.92'],
      ]),
    );
    const american = signed(games.golden as GameFixture).map((e) => [(e.order as { scorer: string }).scorer.toLowerCase(), (e.order as { positionType: number }).positionType, e.bettorAmerican]);
    expect(american).toEqual(
      expect.arrayContaining([
        [a.spread.toLowerCase(), 0, -104],
        [a.spread.toLowerCase(), 1, -104],
        [a.moneyline.toLowerCase(), 0, 175],
        [a.moneyline.toLowerCase(), 1, -190],
        [a.total.toLowerCase(), 0, 101],
        [a.total.toLowerCase(), 1, -108],
      ]),
    );
    const each = [a.spread, a.moneyline, a.total].map((s) => signedAndPosted(games.golden as GameFixture, s));
    expect(each.map((n) => [n.signed > 0, n.posts > 0])).toEqual([
      [true, true],
      [true, true],
      [true, true],
    ]);
  });

  it('−500/+380: 126 and 543, "4.84" and "1.22"; a pick’em spread: line 0 on the spread contract; no total served, no total quoted', async () => {
    const a = mr.rig.addresses;
    expect(await listed(games.d as GameFixture)).toEqual(
      sorted([
        [getAddress(a.spread), 0, 0, 204, '1.96'],
        [getAddress(a.spread), 0, 1, 204, '1.96'],
        [getAddress(a.moneyline), 0, 0, 126, '4.84'],
        [getAddress(a.moneyline), 0, 1, 543, '1.22'],
      ]),
    );
    const american = signed(games.d as GameFixture).filter((e) => (e.order as { scorer: string }).scorer.toLowerCase() === a.moneyline.toLowerCase()).map((e) => e.bettorAmerican);
    expect(american.sort()).toEqual([-443, 384].sort());
    expect(signedAndPosted(games.d as GameFixture, a.total)).toEqual({ signed: 0, posts: 0 });
    const quoted = signedAndPosted(games.d as GameFixture, a.moneyline);
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });

  it('−1800/+1000: 110 and 1442, "11.00" and "1.07"', async () => {
    const a = mr.rig.addresses;
    expect(await listed(games.d2 as GameFixture)).toEqual(
      sorted([
        [getAddress(a.moneyline), 0, 0, 110, '11.00'],
        [getAddress(a.moneyline), 0, 1, 1442, '1.07'],
      ]),
    );
    const american = signed(games.d2 as GameFixture).map((e) => e.bettorAmerican);
    expect(american.sort()).toEqual([-1342, 1000].sort());
    const d2 = games.d2 as GameFixture;
    expect([signedAndPosted(d2, a.spread), signedAndPosted(d2, a.total)]).toEqual([
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
    ]);
    const quoted = signedAndPosted(d2, a.moneyline);
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });

  it('a moneyline whose chances add to 1 (+100/+100): not quoted, recorded once as served; the same game’s spread is quoted', async () => {
    const a = mr.rig.addresses;
    expect(await listed(games.noBook as GameFixture)).toEqual(sorted([[getAddress(a.spread), -35, 0, 204, '1.96'], [getAddress(a.spread), -35, 1, 204, '1.96']]));
    const records = refusedRecords(games.noBook as GameFixture);
    expect(records.map((e) => [e.market, e.reason, e.served])).toEqual([
      ['moneyline', 'NOT_A_BOOK', { homeOddsAmerican: 100, awayOddsAmerican: 100 }],
      ['total', 'NUMBERS_MISSING', {}],
    ]);
    const g = games.noBook as GameFixture;
    expect([signedAndPosted(g, a.moneyline), signedAndPosted(g, a.total)]).toEqual([
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
    ]);
    const quoted = signedAndPosted(g, a.spread);
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });

  it('a price between −100 and +100, and one not a whole number: neither market quoted, each recorded once as served; the total is quoted', async () => {
    const a = mr.rig.addresses;
    expect(await listed(games.notAmerican as GameFixture)).toEqual(sorted([[getAddress(a.total), 2245, 0, 199, '2.01'], [getAddress(a.total), 2245, 1, 208, '1.92']]));
    const records = refusedRecords(games.notAmerican as GameFixture).map((e) => [e.market, e.reason, e.served]);
    expect(records).toEqual([
      ['moneyline', 'NOT_AN_AMERICAN_PRICE', { homeOddsAmerican: -50, awayOddsAmerican: 120 }],
      ['spread', 'NOT_AN_AMERICAN_PRICE', { homeLine: -3.5, homeOddsAmerican: -110.5, awayOddsAmerican: -110 }],
    ]);
    const g = games.notAmerican as GameFixture;
    expect([signedAndPosted(g, a.moneyline), signedAndPosted(g, a.spread)]).toEqual([
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
    ]);
    const quoted = signedAndPosted(g, a.total);
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });

  it('a total line below zero: no total quoted, recorded once; the moneyline is quoted', async () => {
    const a = mr.rig.addresses;
    expect(await listed(games.belowZero as GameFixture)).toEqual(sorted([[getAddress(a.moneyline), 0, 0, 157, '2.75'], [getAddress(a.moneyline), 0, 1, 290, '1.52']]));
    expect(refusedRecords(games.belowZero as GameFixture).map((e) => [e.market, e.reason])).toEqual([
      ['spread', 'NUMBERS_MISSING'],
      ['total', 'TOTAL_BELOW_ZERO'],
    ]);
    const g = games.belowZero as GameFixture;
    expect([signedAndPosted(g, a.spread), signedAndPosted(g, a.total)]).toEqual([
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
    ]);
    const quoted = signedAndPosted(g, a.moneyline);
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });

  it('a final tick past 10,100 is never clamped: −5000/+4000 quotes the home side at 103 alone, and records the other side once', async () => {
    const a = mr.rig.addresses;
    const rows = await listed(games.outOfRange as GameFixture);
    expect(rows.map((r) => [r[0], r[1], r[2], r[3]])).toEqual([[getAddress(a.moneyline), 0, 0, 103]]);
    expect(refusedRecords(games.outOfRange as GameFixture).map((e) => [e.market, e.side, e.reason, e.tick])).toEqual([
      ['moneyline', 1, 'TICK_OUT_OF_RANGE', 21_010],
      ['spread', null, 'NUMBERS_MISSING', null],
      ['total', null, 'NUMBERS_MISSING', null],
    ]);
    const g = games.outOfRange as GameFixture;
    expect([signedAndPosted(g, a.moneyline, 1), signedAndPosted(g, a.spread), signedAndPosted(g, a.total)]).toEqual([
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
    ]);
    const quoted = signedAndPosted(g, a.moneyline, 0);
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });

  it('a side whose fair chance leaves no positive denominator: −10000/+5000 quotes the home side at 102 alone, and records the other side once', async () => {
    const a = mr.rig.addresses;
    const rows = await listed(games.noDenominator as GameFixture);
    expect(rows.map((r) => [r[0], r[1], r[2], r[3]])).toEqual([[getAddress(a.moneyline), 0, 0, 102]]);
    expect(refusedRecords(games.noDenominator as GameFixture).map((e) => [e.market, e.side, e.reason])).toEqual([
      ['moneyline', 1, 'NO_POSITIVE_DENOMINATOR'],
      ['spread', null, 'NUMBERS_MISSING'],
      ['total', null, 'NUMBERS_MISSING'],
    ]);
    const g = games.noDenominator as GameFixture;
    expect([signedAndPosted(g, a.moneyline, 1), signedAndPosted(g, a.spread), signedAndPosted(g, a.total)]).toEqual([
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
    ]);
    const quoted = signedAndPosted(g, a.moneyline, 0);
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });
});

/**
 * Flow A's signatures, and its posts as they arrived at the courier, on one market of a game or on one side of it, since
 * the rig began: the journal of arrivals starts with the rig, before the maker's first pass.
 */
function signedAndPosted(g: GameFixture, scorer: Address, side?: 0 | 1): { signed: number; posts: number } {
  const on = (order: unknown): boolean => {
    const o = (order ?? {}) as { gameId?: unknown; scorer?: unknown; positionType?: unknown };
    return String(o.gameId) === g.gameId.toString() && String(o.scorer).toLowerCase() === scorer.toLowerCase() && (side === undefined || Number(o.positionType) === side);
  };
  return {
    signed: signed(g).filter((e) => on(e.order)).length,
    posts: postsArrived(mr, 0, { gameId: g.gameId, scorer, side }),
  };
}
