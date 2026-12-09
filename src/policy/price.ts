import type { MoneylineOdds, SpreadOdds, TotalOdds } from '../feed/index.js';
import { MAX_ODDS_TICK, MIN_ODDS_TICK, ODDS_SCALE } from '../pricing/constants.js';
import { isLineWithinSanityBand } from '../pricing/line.js';

/** The base of an American price: a price of a risks |a| to win this much when negative, and this much to win a when positive. */
export const AMERICAN_BASE = 100;

/** The basis points in one whole: a margin of 200 basis points is 2%. */
export const BPS_SCALE = 10_000;

/** A line is signed in tenths of a point: −3.5 is signed as −35. */
export const LINE_SCALE = 10;

/** The tick at which the bettor's price is even money: at or under it the bettor's American price is positive. */
export const EVEN_TICK = 2 * ODDS_SCALE;

/** The three markets of a game, each on its own contract. */
export const MARKETS = ['moneyline', 'spread', 'total'] as const;
export type Market = (typeof MARKETS)[number];

/** Side 0 is the home team or the over; side 1 is the away team or the under. */
export type SideIndex = 0 | 1;

/** A chance kept as a fraction of integers, n over d. */
export interface Fraction {
  n: bigint;
  d: bigint;
}

/**
 * Why a market is not priced at all, recorded with the numbers as the feed served them. `NUMBERS_MISSING`: the feed
 * holds no row for the market, or a price or line it needs is null. `NOT_AN_AMERICAN_PRICE`: a price is not a whole
 * number, or lies strictly between −100 and +100. `NOT_A_BOOK`: the two implied chances add to 1 or less.
 * `LINE_NOT_TENTHS`: the line is not a whole number of tenths. `LINE_OUT_OF_BAND`: the line in tenths lies outside the
 * maker's line band. `TOTAL_BELOW_ZERO`: a total's line is below zero.
 */
export type MarketRefusal = 'NUMBERS_MISSING' | 'NOT_AN_AMERICAN_PRICE' | 'NOT_A_BOOK' | 'LINE_NOT_TENTHS' | 'LINE_OUT_OF_BAND' | 'TOTAL_BELOW_ZERO';

/**
 * Why one side of a priced market gets no quote. `NO_POSITIVE_DENOMINATOR`: the side's fair chance is too small for
 * the margin, (1 + m)·n − m·d is zero or less. `TICK_OUT_OF_RANGE`: the final tick lies outside 101 to 10,100; it is
 * never clamped into range. `NOT_ABOVE_FAIR`: the final tick t fails t·n > 100·d.
 */
export type SideRefusal = 'NO_POSITIVE_DENOMINATOR' | 'TICK_OUT_OF_RANGE' | 'NOT_ABOVE_FAIR';

export type SidePrice =
  | {
      kind: 'tick';
      side: SideIndex;
      /** The maker's tick: a resting quote at this tick risks 100 to win tick − 100. */
      tick: number;
      fair: Fraction;
      /** The American price the bettor who takes this quote gets, rounded toward the worse price; for records only. */
      bettorAmerican: number;
    }
  | { kind: 'noQuote'; side: SideIndex; reason: SideRefusal; fair: Fraction; tick: number | null };

/** The numbers as the feed served them, under the feed's own names. */
export type ServedNumbers = Readonly<Record<string, number | null>>;

export type MarketPrice =
  | { kind: 'priced'; market: Market; lineTicks: number; sides: readonly [SidePrice, SidePrice]; served: ServedNumbers }
  | { kind: 'refused'; market: Market; reason: MarketRefusal; served: ServedNumbers };

/** An American price's implied chance, |a| / (|a| + 100) when negative and 100 / (a + 100) when positive. */
export function impliedChance(american: number): Fraction {
  const a = BigInt(american);
  const base = BigInt(AMERICAN_BASE);
  return a < 0n ? { n: -a, d: -a + base } : { n: base, d: a + base };
}

/** Whether a served price is one the maker reads: a whole number at or beyond ±100. */
export function isAmericanPrice(value: number): boolean {
  return Number.isSafeInteger(value) && Math.abs(value) >= AMERICAN_BASE;
}

/**
 * The maker's tick on a side whose fair chance is n/d, at a margin in basis points m:
 * t0 = ⌊100·10,000·d / ((10,000 + m)·n − m·d)⌋, then t = max(t0, ⌊100·d / n⌋ + 1), the smallest tick strictly above
 * fair where t0 reaches or crosses it. No quote where the denominator is zero or less, or t lies outside 101 to
 * 10,100. Every quote it gives satisfies t·n > 100·d.
 */
export function makerTick(fair: Fraction, marginBps: number, side: SideIndex): SidePrice {
  const margin = BigInt(marginBps);
  const whole = BigInt(BPS_SCALE);
  const scale = BigInt(ODDS_SCALE);
  const denominator = (whole + margin) * fair.n - margin * fair.d;
  if (denominator <= 0n) return { kind: 'noQuote', side, reason: 'NO_POSITIVE_DENOMINATOR', fair, tick: null };
  const fromMargin = (scale * whole * fair.d) / denominator;
  const aboveFair = (scale * fair.d) / fair.n + 1n;
  const t = fromMargin > aboveFair ? fromMargin : aboveFair;
  if (t < BigInt(MIN_ODDS_TICK) || t > BigInt(MAX_ODDS_TICK) || t * fair.n <= scale * fair.d) {
    return { kind: 'noQuote', side, reason: 'TICK_OUT_OF_RANGE', fair, tick: t > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(t) };
  }
  const tick = Number(t);
  return { kind: 'tick', side, tick, fair, bettorAmerican: bettorAmerican(tick) };
}

/**
 * The American price of a bettor taking a quote at tick t, toward the worse price: −(t − 100) above 200, and
 * +⌊10,000 / (t − 100)⌋ at 200 or under.
 */
export function bettorAmerican(tick: number): number {
  const win = tick - ODDS_SCALE;
  if (tick > EVEN_TICK) return -((AMERICAN_BASE * win) / ODDS_SCALE);
  return Math.floor((AMERICAN_BASE * ODDS_SCALE) / win);
}

/** A served line in tenths, read from its decimal form: null where it is not a whole number of tenths. */
export function lineInTenths(line: number): number | null {
  if (!Number.isFinite(line)) return null;
  const m = /^(-?)(\d+)(?:\.(\d))?$/.exec(String(line));
  if (m === null) return null;
  const [, sign, units, tenth] = m;
  const tenths = Number(units) * LINE_SCALE + Number(tenth ?? '0');
  if (!Number.isSafeInteger(tenths)) return null;
  return sign === '-' ? -tenths : tenths;
}

/** Side 0's and side 1's prices for one market, from two American prices read by name. */
function priceSides(market: Market, lineTicks: number, side0: number, side1: number, marginBps: number, served: ServedNumbers): MarketPrice {
  if (!isAmericanPrice(side0) || !isAmericanPrice(side1)) return { kind: 'refused', market, reason: 'NOT_AN_AMERICAN_PRICE', served };
  const i0 = impliedChance(side0);
  const i1 = impliedChance(side1);
  const n0 = i0.n * i1.d;
  const n1 = i1.n * i0.d;
  const d = n0 + n1;
  if (d <= i0.d * i1.d) return { kind: 'refused', market, reason: 'NOT_A_BOOK', served };
  return { kind: 'priced', market, lineTicks, sides: [makerTick({ n: n0, d }, marginBps, 0), makerTick({ n: n1, d }, marginBps, 1)], served };
}

/** The moneyline: line 0, side 0 the home team at `homeOddsAmerican`, side 1 the away team at `awayOddsAmerican`. */
export function priceMoneyline(odds: MoneylineOdds | null, marginBps: number): MarketPrice {
  const market = 'moneyline';
  if (odds === null) return { kind: 'refused', market, reason: 'NUMBERS_MISSING', served: {} };
  const served = { homeOddsAmerican: odds.homeOddsAmerican, awayOddsAmerican: odds.awayOddsAmerican };
  if (odds.homeOddsAmerican === null || odds.awayOddsAmerican === null) return { kind: 'refused', market, reason: 'NUMBERS_MISSING', served };
  return priceSides(market, 0, odds.homeOddsAmerican, odds.awayOddsAmerican, marginBps, served);
}

/** The spread: `homeLine` in tenths, the home team's handicap; side 0 the home team, side 1 the away team. */
export function priceSpread(odds: SpreadOdds | null, marginBps: number): MarketPrice {
  const market = 'spread';
  if (odds === null) return { kind: 'refused', market, reason: 'NUMBERS_MISSING', served: {} };
  const served = { homeLine: odds.homeLine, homeOddsAmerican: odds.homeOddsAmerican, awayOddsAmerican: odds.awayOddsAmerican };
  if (odds.homeLine === null || odds.homeOddsAmerican === null || odds.awayOddsAmerican === null) return { kind: 'refused', market, reason: 'NUMBERS_MISSING', served };
  const lineTicks = lineInTenths(odds.homeLine);
  if (lineTicks === null) return { kind: 'refused', market, reason: 'LINE_NOT_TENTHS', served };
  if (!isLineWithinSanityBand(lineTicks)) return { kind: 'refused', market, reason: 'LINE_OUT_OF_BAND', served };
  return priceSides(market, lineTicks, odds.homeOddsAmerican, odds.awayOddsAmerican, marginBps, served);
}

/** The total: `line` in tenths, never below zero; side 0 the over at `overOddsAmerican`, side 1 the under. */
export function priceTotal(odds: TotalOdds | null, marginBps: number): MarketPrice {
  const market = 'total';
  if (odds === null) return { kind: 'refused', market, reason: 'NUMBERS_MISSING', served: {} };
  const served = { line: odds.line, overOddsAmerican: odds.overOddsAmerican, underOddsAmerican: odds.underOddsAmerican };
  if (odds.line === null || odds.overOddsAmerican === null || odds.underOddsAmerican === null) return { kind: 'refused', market, reason: 'NUMBERS_MISSING', served };
  const lineTicks = lineInTenths(odds.line);
  if (lineTicks === null) return { kind: 'refused', market, reason: 'LINE_NOT_TENTHS', served };
  if (lineTicks < 0) return { kind: 'refused', market, reason: 'TOTAL_BELOW_ZERO', served };
  if (!isLineWithinSanityBand(lineTicks)) return { kind: 'refused', market, reason: 'LINE_OUT_OF_BAND', served };
  return priceSides(market, lineTicks, odds.overOddsAmerican, odds.underOddsAmerican, marginBps, served);
}
