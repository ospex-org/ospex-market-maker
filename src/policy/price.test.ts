import { describe, expect, it } from 'vitest';

import { readInstant, type Instant, type MoneylineOdds, type SpreadOdds, type Stamps, type TotalOdds } from '../feed/index.js';
import { bettorAmerican, lineInTenths, priceMoneyline, priceSpread, priceTotal, type MarketPrice } from './price.js';

/** The ruled margin, 2%, in basis points. */
const MARGIN_BPS = 200;

function instant(served: string): Instant {
  const at = readInstant(served);
  if (at === null) throw new Error(`not an instant: ${served}`);
  return at;
}

/** One reading's three stamps, as the feed serves them. */
const AT: Stamps = {
  upstreamLastUpdated: instant('2026-12-02T01:45:12+00:00'),
  pollCapturedAt: instant('2026-12-02T01:45:30.412873+00:00'),
  changedAt: instant('2026-12-02T01:30:00.118204+00:00'),
};

const moneyline = (homeOddsAmerican: number | null, awayOddsAmerican: number | null): MoneylineOdds => ({ at: AT, homeOddsAmerican, awayOddsAmerican });
const spread = (homeLine: number | null, homeOddsAmerican: number | null, awayOddsAmerican: number | null): SpreadOdds => ({
  at: AT,
  homeLine,
  awayLine: homeLine === null ? null : -homeLine,
  homeOddsAmerican,
  awayOddsAmerican,
});
const total = (line: number | null, overOddsAmerican: number | null, underOddsAmerican: number | null): TotalOdds => ({ at: AT, line, overOddsAmerican, underOddsAmerican });

/** The two sides' ticks and bettors' American prices, or a side's refusal, as plain values. */
function sides(p: MarketPrice): Array<{ tick: number; american: number } | string> {
  if (p.kind !== 'priced') throw new Error(`refused: ${p.reason}`);
  return p.sides.map((s) => (s.kind === 'tick' ? { tick: s.tick, american: s.bettorAmerican } : s.reason));
}

function lineOf(p: MarketPrice): number {
  if (p.kind !== 'priced') throw new Error(`refused: ${p.reason}`);
  return p.lineTicks;
}

function refusal(p: MarketPrice): string {
  return p.kind === 'refused' ? p.reason : 'priced';
}

describe('the price table, home or over as side 0', () => {
  it.each([
    [-110, -110, 204, -104, 204, -104],
    [-150, 130, 175, 133, 244, -144],
    [-200, 170, 157, 175, 290, -190],
    [-300, 240, 140, 250, 374, -274],
    [-500, 380, 126, 384, 543, -443],
    [-1000, 650, 115, 666, 905, -805],
    [-1800, 1000, 110, 1000, 1442, -1342],
  ])('moneyline home %i, away %i: side 0 at %i (the away bettor sees %i), side 1 at %i (the home bettor sees %i)', (home, away, t0, a0, t1, a1) => {
    const p = priceMoneyline(moneyline(home, away), MARGIN_BPS);
    expect(lineOf(p)).toBe(0);
    expect(sides(p)).toEqual([
      { tick: t0, american: a0 },
      { tick: t1, american: a1 },
    ]);
  });

  it('total 224.5, over −115, under −105: line 2245, the over at 199 and the under at 208', () => {
    const p = priceTotal(total(224.5, -115, -105), MARGIN_BPS);
    expect(lineOf(p)).toBe(2245);
    expect(sides(p)).toEqual([
      { tick: 199, american: 101 },
      { tick: 208, american: -108 },
    ]);
  });

  it('−500/+380: side 0 signs 126, one tick above the exactly fair 125', () => {
    const p = priceMoneyline(moneyline(-500, 380), MARGIN_BPS);
    if (p.kind !== 'priced') throw new Error(`refused: ${p.reason}`);
    const [home] = p.sides;
    expect(home).toMatchObject({ kind: 'tick', tick: 126 });
    expect(home.fair.n * 5n).toBe(home.fair.d * 4n);
  });

  it('−1800/+1000: side 0 signs 110, above the fair 109.6, where the margin alone gives 109', () => {
    const p = priceMoneyline(moneyline(-1800, 1000), MARGIN_BPS);
    expect(sides(p)[0]).toEqual({ tick: 110, american: 1000 });
  });
});

describe('the Clippers at the Suns, game 429, worked by hand', () => {
  it('moneyline Suns −247 at home, Clippers +206: the Suns side at 147, the Clippers side at 332', () => {
    const p = priceMoneyline(moneyline(-247, 206), MARGIN_BPS);
    expect(sides(p)).toEqual([
      { tick: 147, american: 212 },
      { tick: 332, american: -232 },
    ]);
  });

  it('spread Suns −6.5 at −115, Clippers +6.5 at −105: line −65, the Suns side at 199, the Clippers side at 208', () => {
    const p = priceSpread(spread(-6.5, -115, -105), MARGIN_BPS);
    expect(lineOf(p)).toBe(-65);
    expect(sides(p)).toEqual([
      { tick: 199, american: 101 },
      { tick: 208, american: -108 },
    ]);
  });

  it('total 222.5, over −109, under −111: line 2225, the over at 205, the under at 203', () => {
    const p = priceTotal(total(222.5, -109, -111), MARGIN_BPS);
    expect(lineOf(p)).toBe(2225);
    expect(sides(p)).toEqual([
      { tick: 205, american: -105 },
      { tick: 203, american: -103 },
    ]);
  });
});

describe('the line, in tenths, on its own market', () => {
  it('spread −110/−110 at home −3.5: line −35, both sides at 204', () => {
    const p = priceSpread(spread(-3.5, -110, -110), MARGIN_BPS);
    expect(p).toMatchObject({ kind: 'priced', market: 'spread', lineTicks: -35 });
    expect(sides(p)).toEqual([
      { tick: 204, american: -104 },
      { tick: 204, american: -104 },
    ]);
  });

  it('a pick’em spread is line 0 on the spread; the moneyline is line 0 on the moneyline', () => {
    expect(priceSpread(spread(0, -110, -110), MARGIN_BPS)).toMatchObject({ kind: 'priced', market: 'spread', lineTicks: 0 });
    expect(priceMoneyline(moneyline(-110, -110), MARGIN_BPS)).toMatchObject({ kind: 'priced', market: 'moneyline', lineTicks: 0 });
  });

  it('a spread at home +3.5 is line +35', () => {
    expect(lineOf(priceSpread(spread(3.5, -110, -110), MARGIN_BPS))).toBe(35);
  });

  it('a total below zero is refused, with its numbers as served', () => {
    const p = priceTotal(total(-0.5, -110, -110), MARGIN_BPS);
    expect(p).toEqual({ kind: 'refused', market: 'total', reason: 'TOTAL_BELOW_ZERO', served: { line: -0.5, overOddsAmerican: -110, underOddsAmerican: -110 } });
  });

  it('a total of 0 is priced, at line 0', () => {
    expect(lineOf(priceTotal(total(0, -110, -110), MARGIN_BPS))).toBe(0);
  });

  it.each([0.25, 3.05, -4.75, 224.55])('a line of %d is not whole tenths: refused', (line) => {
    expect(refusal(priceSpread(spread(line, -110, -110), MARGIN_BPS))).toBe('LINE_NOT_TENTHS');
    expect(refusal(priceTotal(total(Math.abs(line), -110, -110), MARGIN_BPS))).toBe('LINE_NOT_TENTHS');
  });

  it('the band: ±500.0 points is the edge, and 500.1 lies outside it', () => {
    expect(lineOf(priceSpread(spread(-500, -110, -110), MARGIN_BPS))).toBe(-5000);
    expect(lineOf(priceTotal(total(500, -110, -110), MARGIN_BPS))).toBe(5000);
    expect(refusal(priceSpread(spread(-500.1, -110, -110), MARGIN_BPS))).toBe('LINE_OUT_OF_BAND');
    expect(refusal(priceSpread(spread(500.1, -110, -110), MARGIN_BPS))).toBe('LINE_OUT_OF_BAND');
    expect(refusal(priceTotal(total(500.1, -110, -110), MARGIN_BPS))).toBe('LINE_OUT_OF_BAND');
  });

  it.each([
    [0, 0],
    [0.5, 5],
    [-0.5, -5],
    [224.5, 2245],
    [-12, -120],
  ])('the served line %d is %i tenths', (line, tenths) => {
    expect(lineInTenths(line)).toBe(tenths);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 1e21, 1e-7])('the served line %d is no line', (line) => {
    expect(lineInTenths(line)).toBeNull();
  });
});

describe('what is not quoted', () => {
  it.each([
    [100, 100],
    [-105, 105],
  ])('a book whose implied chances add to 1 or less, %i/%i: refused, not a book', (home, away) => {
    expect(refusal(priceMoneyline(moneyline(home, away), MARGIN_BPS))).toBe('NOT_A_BOOK');
  });

  it('−10000/+5000: the away side’s fair 101/5201 leaves no positive denominator; the home side is priced at 102', () => {
    const p = priceMoneyline(moneyline(-10000, 5000), MARGIN_BPS);
    expect(sides(p)).toEqual([{ tick: 102, american: 5000 }, 'NO_POSITIVE_DENOMINATOR']);
  });

  it('−5000/+4000: the away side’s tick would be 21,010, and is not clamped; the home side is priced at 103', () => {
    const p = priceMoneyline(moneyline(-5000, 4000), MARGIN_BPS);
    expect(sides(p)).toEqual([{ tick: 103, american: 3333 }, 'TICK_OUT_OF_RANGE']);
    expect(p.kind === 'priced' && p.sides[1]).toMatchObject({ kind: 'noQuote', tick: 21_010 });
  });

  it.each([
    [50, -110],
    [-110, 99],
    [-99, -110],
    [-110.5, -110],
    [-110, 150.25],
    [Number.NaN, -110],
    [Number.POSITIVE_INFINITY, -110],
  ])('a price of %d against %d is not an American price: refused, with both as served', (home, away) => {
    expect(priceMoneyline(moneyline(home, away), MARGIN_BPS)).toEqual({
      kind: 'refused',
      market: 'moneyline',
      reason: 'NOT_AN_AMERICAN_PRICE',
      served: { homeOddsAmerican: home, awayOddsAmerican: away },
    });
  });

  it('the +50 typo is never read as a 66.7% chance', () => {
    expect(refusal(priceMoneyline(moneyline(-110, 50), MARGIN_BPS))).toBe('NOT_AN_AMERICAN_PRICE');
    expect(refusal(priceSpread(spread(-3.5, 50, -110), MARGIN_BPS))).toBe('NOT_AN_AMERICAN_PRICE');
    expect(refusal(priceTotal(total(224.5, -110, 50), MARGIN_BPS))).toBe('NOT_AN_AMERICAN_PRICE');
  });

  it('±100 is an American price, read as even money', () => {
    expect(sides(priceMoneyline(moneyline(-100, -110), MARGIN_BPS))[0]).toMatchObject({ tick: expect.any(Number) });
    expect(refusal(priceMoneyline(moneyline(100, -110), MARGIN_BPS))).toBe('priced');
  });

  it('a market the feed has no row for is refused as missing', () => {
    expect(priceSpread(null, MARGIN_BPS)).toEqual({ kind: 'refused', market: 'spread', reason: 'NUMBERS_MISSING', served: {} });
    expect(priceMoneyline(null, MARGIN_BPS)).toEqual({ kind: 'refused', market: 'moneyline', reason: 'NUMBERS_MISSING', served: {} });
    expect(priceTotal(null, MARGIN_BPS)).toEqual({ kind: 'refused', market: 'total', reason: 'NUMBERS_MISSING', served: {} });
  });

  it('one side’s price null, or a null line: that market is refused as missing, with the numbers as served', () => {
    expect(priceMoneyline(moneyline(null, 130), MARGIN_BPS)).toEqual({
      kind: 'refused',
      market: 'moneyline',
      reason: 'NUMBERS_MISSING',
      served: { homeOddsAmerican: null, awayOddsAmerican: 130 },
    });
    expect(refusal(priceSpread(spread(null, -110, -110), MARGIN_BPS))).toBe('NUMBERS_MISSING');
    expect(refusal(priceSpread(spread(-3.5, -110, null), MARGIN_BPS))).toBe('NUMBERS_MISSING');
    expect(refusal(priceTotal(total(null, -110, -110), MARGIN_BPS))).toBe('NUMBERS_MISSING');
    expect(refusal(priceTotal(total(224.5, null, -110), MARGIN_BPS))).toBe('NUMBERS_MISSING');
  });
});

describe('the bettor’s American price, toward the worse price', () => {
  it.each([
    [126, 384],
    [175, 133],
    [200, 100],
    [201, -101],
    [204, -104],
    [110, 1000],
    [101, 10000],
    [10100, -10000],
    [1442, -1342],
  ])('tick %i: %i', (tick, american) => {
    expect(bettorAmerican(tick)).toBe(american);
  });
});
