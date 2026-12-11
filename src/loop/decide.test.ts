import { describe, expect, it } from 'vitest';
import type { Address, Hex } from 'viem';

import type { BettingSet, BlockRef, Cut, LineKey, LineState } from '../chain/index.js';
import type { MarketPrice } from '../policy/price.js';
import type { StoredReservation } from '../state/v3/index.js';
import { asReservation, decide, expiryAt, resignDue, type ChosenGame, type DecideInput } from './decide.js';

const addr = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const SET: BettingSet = {
  entry: 1n,
  status: 'live',
  chainId: 31337,
  core: addr(1),
  markets: addr(2),
  positions: addr(3),
  matching: addr(4),
  moneyline: addr(5),
  spread: addr(6),
  total: addr(7),
  relay: addr(8),
  coin: addr(9),
  coinDecimals: 6,
  games: addr(10),
  timelock: addr(11),
  sender: addr(12),
  commit: hash(13),
  deployBlock: 1n,
  readAt: { number: 1n, hash: hash(14), parentHash: hash(15), timestamp: 1n },
};

/** Game 429's written start, 8:00:00 PM CT on Tue 12/1, and the read at 7:45:59 PM. */
const START = 1796176800n;
const H_TIME = 1796175959n;
const GAME = 429n;
const H: BlockRef = { number: 1000n, hash: hash(1000), parentHash: hash(999), timestamp: H_TIME };

const SPREAD_65: LineKey = { gameId: GAME, scorer: SET.spread, lineTicks: -65 };
const SPREAD_70: LineKey = { gameId: GAME, scorer: SET.spread, lineTicks: -70 };

const zeroLine = (line: LineKey, risk: [bigint, bigint] = [0n, 0n]): LineState => ({
  line,
  marketId: 1n,
  held: 0n,
  positions: [
    { risk: risk[0], profit: 0n, side: 0, claimed: false },
    { risk: risk[1], profit: 0n, side: 1, claimed: false },
  ],
});

const cutWith = (lines: LineState[]): Cut => ({
  H,
  finalTip: H,
  openGames: [{ gameId: GAME, status: 2, start: START, window: 0n, day7Clock: 0n, disputedAt: 0n, league: 'nba', date: START }],
  openTotal: 1n,
  offList: [],
  balance: 10_000_000n,
  allowance: 1_000_000_000n,
  versionAtH: 0n,
  versionAtFinalTip: 0n,
  registered: true,
  lines,
  floors: lines.map((l) => ({ line: l.line, floor: 0n })),
});

/** The spread at −6.5 for home, at −115 home and −105 away: at a 200 bps margin, 199 for home and 208 for away. */
const spreadAt = (lineTicks: number, home: number, away: number): MarketPrice => ({
  kind: 'priced',
  market: 'spread',
  lineTicks,
  sides: [
    { kind: 'tick', side: 0, tick: home, fair: { n: 943n, d: 1846n }, bettorAmerican: 101 },
    { kind: 'tick', side: 1, tick: away, fair: { n: 903n, d: 1846n }, bettorAmerican: -108 },
  ],
  served: { homeLine: lineTicks / 10, homeOddsAmerican: -115, awayOddsAmerican: -105 },
});

const quote = (n: number, line: LineKey, side: 0 | 1, tick: number, state: StoredReservation['state'], expiry: bigint = H_TIME + 600n): StoredReservation => ({
  orderHash: hash(n),
  account: addr(100),
  gameId: line.gameId,
  scorer: line.scorer,
  lineTicks: line.lineTicks,
  positionType: side,
  oddsTick: tick,
  riskAmount: 100_000n,
  nonce: 0n,
  expiry,
  minFill: 0n,
  state,
  courierBlockAfterStop: null,
  handOffTx: null,
  handOffFinal: false,
});

const game = (prices: MarketPrice[], start: bigint = START): ChosenGame => ({ gameId: GAME, start, matchTime: start, prices });

const run = (over: Partial<DecideInput>) => {
  const input: DecideInput = {
    set: SET,
    life: 'ten-minutes',
    passSeconds: 30,
    lineThreshold: 1_000_000n,
    hTime: H_TIME,
    finalTipNumber: H.number,
    cut: cutWith([zeroLine(SPREAD_65)]),
    chosen: [game([spreadAt(-65, 199, 208)])],
    untied: [],
    reservations: [],
    fills: [],
    replacing: new Map(),
    ...over,
  };
  return decide(
    input,
    input.reservations.map((r) => asReservation(r, 0n)),
  );
};

describe('the expiry', () => {
  it('is H plus ten minutes when that comes before the start: 7:55:59 PM for the read at 7:45:59', () => {
    expect(expiryAt('ten-minutes', H_TIME, START, START)).toBe(1796176559n);
  });
  it('is the start when H plus ten minutes would pass it: the move at 7:51:00 lives to 8:00:00', () => {
    expect(expiryAt('ten-minutes', 1796176260n, START, START)).toBe(START);
  });
  it('is the feed earliest start where that comes first, and H plus five minutes in the five-minute mode', () => {
    expect(expiryAt('ten-minutes', H_TIME, START, START - 600n)).toBe(START - 600n);
    expect(expiryAt('ten-minutes', 1796173200n, START, START - 600n)).toBe(1796173800n);
    expect(expiryAt('five-minutes', H_TIME, START, START)).toBe(1796176259n);
    expect(expiryAt('start', H_TIME, START, START)).toBe(START);
  });
  it('gives no signature where the feed earliest start is at or before H, and one a second after', () => {
    expect(expiryAt('ten-minutes', H_TIME, START, H_TIME)).toBeNull();
    expect(expiryAt('ten-minutes', H_TIME, START, H_TIME + 1n)).toBe(H_TIME + 1n);
  });
});

describe('the re-sign', () => {
  const life = H_TIME + 600n;
  it('is due at the first pass within one pass of the expiry: 7:55:30 for 7:55:59, not 7:55:00', () => {
    expect(resignDue('ten-minutes', life, 1796176530n, 30, START, START)).toBe(true);
    expect(resignDue('ten-minutes', life, 1796176500n, 30, START, START)).toBe(false);
  });
  it('is never due for a quote that ends at the start, nor in the start-only mode', () => {
    expect(resignDue('ten-minutes', START, START - 10n, 30, START, START)).toBe(false);
    expect(resignDue('start', life, 1796176530n, 30, START, START)).toBe(false);
  });
});

describe('the decision', () => {
  it('wants both sides of a new market at their ticks, with no stop, and the same pass with both live wants nothing', () => {
    const first = run({});
    expect(first.stops).toEqual([]);
    expect(first.wants.map((w) => [w.side, w.tick, w.kind, w.expiry])).toEqual([
      [0, 199, 'new', 1796176559n],
      [1, 208, 'new', 1796176559n],
    ]);
    const second = run({ reservations: [quote(1, SPREAD_65, 0, 199, 'live'), quote(2, SPREAD_65, 1, 208, 'live')] });
    expect(second).toEqual({ stops: [], wants: [], done: [], deferred: [] });
  });

  it('stops both quotes of a market when one side moves, and wants both again as a move', () => {
    const d = run({ reservations: [quote(1, SPREAD_65, 0, 199, 'live'), quote(2, SPREAD_65, 1, 208, 'live')], chosen: [game([spreadAt(-65, 200, 207)])] });
    expect(d.stops).toEqual([
      { hash: hash(1), reason: 'move' },
      { hash: hash(2), reason: 'move' },
    ]);
    expect(d.wants.map((w) => [w.side, w.tick, w.kind])).toEqual([
      [0, 200, 'move'],
      [1, 207, 'move'],
    ]);
  });

  it('stops a moved live quote while the other side has a stop unanswered, and wants nothing new on the market', () => {
    const d = run({ reservations: [quote(1, SPREAD_65, 0, 199, 'stopping'), quote(2, SPREAD_65, 1, 208, 'live')], chosen: [game([spreadAt(-65, 200, 207)])] });
    expect(d.stops).toEqual([{ hash: hash(2), reason: 'move' }]);
    expect(d.wants).toEqual([]);
  });

  it('stops the old line on a new spread number and wants the new line, both sides at 204', () => {
    const d = run({
      cut: cutWith([zeroLine(SPREAD_65), zeroLine(SPREAD_70)]),
      reservations: [quote(1, SPREAD_65, 0, 199, 'live'), quote(2, SPREAD_65, 1, 208, 'live')],
      chosen: [game([spreadAt(-70, 204, 204)])],
    });
    expect(d.stops).toEqual([
      { hash: hash(1), reason: 'oldLine' },
      { hash: hash(2), reason: 'oldLine' },
    ]);
    expect(d.wants.map((w) => [w.line.lineTicks, w.side, w.tick, w.kind])).toEqual([
      [-70, 0, 204, 'move'],
      [-70, 1, 204, 'move'],
    ]);
  });

  it('wants nothing on a market while a post or a stop on any of its lines has no known answer, and wants it once known', () => {
    for (const state of ['posting', 'unresolved', 'stopping'] as const) {
      for (const line of [SPREAD_65, SPREAD_70]) {
        const d = run({ cut: cutWith([zeroLine(SPREAD_65), zeroLine(SPREAD_70)]), reservations: [quote(1, line, 0, 199, state)] });
        expect(d.wants).toEqual([]);
      }
    }
    const known = run({ reservations: [quote(1, SPREAD_65, 0, 199, 'stopped')], replacing: new Map([[`${GAME}:${SET.spread}:0`, 'move']]) });
    expect(known.wants.map((w) => [w.side, w.kind])).toEqual([
      [0, 'move'],
      [1, 'new'],
    ]);
  });

  it('stops a line done at 1 USDC matched, both sides together, and wants nothing on it; one unit under, it quotes', () => {
    const done = run({ cut: cutWith([zeroLine(SPREAD_65, [600_000n, 400_000n])]), reservations: [quote(1, SPREAD_65, 0, 199, 'live')] });
    expect(done.stops).toEqual([{ hash: hash(1), reason: 'lineDone' }]);
    expect(done.wants).toEqual([]);
    expect(done.done).toEqual([SPREAD_65]);
    const under = run({ cut: cutWith([zeroLine(SPREAD_65, [600_000n, 399_999n])]) });
    expect(under.wants.length).toBe(2);
  });

  it('stops every live quote of a game no longer tied, and only live ones', () => {
    const d = run({ chosen: [], untied: [GAME], reservations: [quote(1, SPREAD_65, 0, 199, 'live'), quote(2, SPREAD_65, 1, 208, 'stopped')] });
    expect(d.stops).toEqual([{ hash: hash(1), reason: 'game' }]);
  });

  it('defers a line the cut does not hold, and never wants it from a guess', () => {
    const d = run({ cut: cutWith([]) });
    expect(d.wants).toEqual([]);
    expect(d.deferred).toEqual([SPREAD_65]);
  });

  it('stops a quote whose re-sign is due and wants it again; posts a move first, then re-signs, then new quotes, each by soonest start', () => {
    const resign = run({ hTime: 1796176530n, reservations: [quote(1, SPREAD_65, 0, 199, 'live', 1796176559n), quote(2, SPREAD_65, 1, 208, 'live', 1796176559n)] });
    expect(resign.stops).toEqual([
      { hash: hash(1), reason: 'resign' },
      { hash: hash(2), reason: 'resign' },
    ]);
    expect(resign.wants.map((w) => [w.side, w.kind, w.expiry])).toEqual([
      [0, 'resign', START],
      [1, 'resign', START],
    ]);
    const later: ChosenGame = { gameId: 430n, start: START + 3_600n, matchTime: START + 3_600n, prices: [spreadAt(-65, 199, 208)] };
    const latest: ChosenGame = { gameId: 431n, start: START + 7_200n, matchTime: START + 7_200n, prices: [spreadAt(-65, 199, 208)] };
    const line430: LineKey = { ...SPREAD_65, gameId: 430n };
    const line431: LineKey = { ...SPREAD_65, gameId: 431n };
    const mixed = run({
      cut: cutWith([zeroLine(SPREAD_65), zeroLine(line430), zeroLine(line431)]),
      chosen: [latest, later, game([spreadAt(-65, 199, 208)])],
      replacing: new Map([
        [`430:${SET.spread}:0`, 'resign'],
        [`431:${SET.spread}:1`, 'move'],
      ]),
    });
    expect(mixed.wants.map((w) => [w.line.gameId, w.side, w.kind])).toEqual([
      [431n, 1, 'move'],
      [430n, 0, 'resign'],
      [429n, 0, 'new'],
      [429n, 1, 'new'],
      [430n, 1, 'new'],
      [431n, 0, 'new'],
    ]);
  });
});
