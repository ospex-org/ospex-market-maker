import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import type { LineKey } from '../chain/index.js';
import {
  budgetOf,
  capMessage,
  coinText,
  consumedSinceTrip,
  droppedAboveFinal,
  evaluateCap,
  freezeTrip,
  frozenRoom,
  isAdmittedAtCap,
  matchedTotal,
  type CapFill,
  type CapTrip,
} from './cap.js';
import { sideRoom, type FillSeen, type LineBook, type Reservation } from './ledger.js';
import type { SideIndex } from './price.js';

/** S and D: a dime a side, in units. */
const DIME = 100_000n;
/** The coin's decimals. */
const DECIMALS = 6;

/** Made-up market contract addresses, one repeated digit each. */
const MONEYLINE: Address = '0x4444444444444444444444444444444444444444';
const SPREAD: Address = '0x3333333333333333333333333333333333333333';
const TOTAL: Address = '0x5555555555555555555555555555555555555555';

const LINE: LineKey = { gameId: 104n, scorer: SPREAD, lineTicks: -35 };
const MOVED: LineKey = { gameId: 104n, scorer: SPREAD, lineTicks: -40 };
const hashOf = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const TRIP_BLOCK = { number: 5_000n, hash: hashOf(5_000) };

function reservation(n: number, line: LineKey, side: SideIndex, change: Partial<Reservation> = {}): Reservation {
  return { orderHash: hashOf(n), line, side, stake: DIME, filled: 0n, state: 'live', expiry: 1_796_176_559n, courierBlockAfterStop: null, handOffFinal: false, version: 0n, ...change };
}

function book(line: LineKey, change: Partial<LineBook>): LineBook {
  return { line, risk: [0n, 0n], profit: [0n, 0n], notFinalProfit: [0n, 0n], outstanding: [0n, 0n], held: 0n, ...change };
}

function fill(line: LineKey, side: SideIndex, makerRisk: bigint, blockNumber: bigint): CapFill {
  return { line, side, makerRisk, blockNumber };
}

/** A trip with both sides at 204: A filled whole, B's 100,000 still out, a test cap of 50,000. */
function tripBothAt204(): CapTrip {
  const atTrip = [reservation(1, LINE, 0, { filled: DIME }), reservation(2, LINE, 1)];
  const answer = evaluateCap(DIME, 50_000n, null, () => freezeTrip(50_000n, DIME, TRIP_BLOCK, atTrip));
  if (answer.kind !== 'trips') throw new Error(`not tripped: ${answer.kind}`);
  return answer.trip;
}

/** The first game id of the thirteen-game night. */
const FIRST_GAME = 200;

/** Thirteen games, three markets and two sides each: 78 quotes of a dime, on the current lines. */
function thirteenGames(): Reservation[] {
  const out: Reservation[] = [];
  let n = 100;
  for (let game = 0; game < 13; game += 1) {
    for (const scorer of [MONEYLINE, SPREAD, TOTAL]) {
      for (const side of [0, 1] as const) out.push(reservation(n++, { gameId: BigInt(FIRST_GAME + game), scorer, lineTicks: 0 }, side));
    }
  }
  return out;
}

describe('the cap’s frozen accounting: what the trip froze is never refilled', () => {
  it('the trip: M_trip 100,000 and B’s residual 100,000, a bound of 200,000, the threshold apart', () => {
    const trip = tripBothAt204();
    expect(trip.matchedAtTrip).toBe(100_000n);
    expect(trip.residualAtTrip).toBe(100_000n);
    expect(trip.threshold).toBe(50_000n);
    expect(trip.matchedAtTrip + trip.residualAtTrip).toBe(200_000n);
  });

  it('after one cent of B fills 9,600 against 9,984, final: A’s directional room is 9,900, and the cap gives A zero', () => {
    const trip = tripBothAt204();
    const after = [reservation(2, LINE, 1, { filled: 9_600n })];
    const consumed = consumedSinceTrip(trip, [fill(LINE, 1, 9_600n, TRIP_BLOCK.number + 3n)]);
    const lineBook = book(LINE, { risk: [DIME, 9_600n], profit: [104_000n, 9_984n], outstanding: [0n, 90_400n] });
    expect(sideRoom(lineBook, 0, DIME, DIME)).toBe(9_900n);
    expect(isAdmittedAtCap(trip, LINE, 0)).toBe(false);
    expect(frozenRoom(trip, budgetOf(LINE, 0), consumed, after)).toBe(0n);
  });

  it('B keeps its surviving room: nothing more while its 90,400 is out, and 90,400 once its stop is truly released', () => {
    const trip = tripBothAt204();
    const consumed = consumedSinceTrip(trip, [fill(LINE, 1, 9_600n, TRIP_BLOCK.number + 3n)]);
    expect(frozenRoom(trip, budgetOf(LINE, 1), consumed, [reservation(2, LINE, 1, { filled: 9_600n })])).toBe(0n);
    expect(frozenRoom(trip, budgetOf(LINE, 1), consumed, [])).toBe(90_400n);
  });

  it('a clean restart with the kept trip, and a renewal: A still gets zero, B still at most 90,400', () => {
    const kept = tripBothAt204();
    const again = evaluateCap(109_600n, 50_000n, kept, () => {
      throw new Error('a kept trip is never frozen again');
    });
    expect(again).toEqual({ kind: 'held', trip: kept, matched: 109_600n });
    const consumed = consumedSinceTrip(kept, [fill(LINE, 1, 9_600n, TRIP_BLOCK.number + 3n)]);
    const renewal = [reservation(3, LINE, 1, { stake: 90_400n })];
    expect(frozenRoom(kept, budgetOf(LINE, 0), consumed, renewal)).toBe(0n);
    expect(frozenRoom(kept, budgetOf(LINE, 1), consumed, renewal)).toBe(0n);
    const renewalFilled = consumedSinceTrip(kept, [fill(LINE, 1, 9_600n, TRIP_BLOCK.number + 3n), fill(LINE, 1, 400n, TRIP_BLOCK.number + 9n)]);
    expect(frozenRoom(kept, budgetOf(LINE, 1), renewalFilled, [reservation(3, LINE, 1, { stake: 90_400n, filled: 400n })])).toBe(0n);
    expect(frozenRoom(kept, budgetOf(LINE, 1), renewalFilled, [])).toBe(90_000n);
  });

  it('fills before the trip’s block are in M_trip, and never consume the residual again', () => {
    const trip = tripBothAt204();
    const consumed = consumedSinceTrip(trip, [fill(LINE, 0, DIME, TRIP_BLOCK.number), fill(LINE, 1, 9_600n, TRIP_BLOCK.number + 1n)]);
    expect(consumed.get(`104:${SPREAD}:0`)).toBeUndefined();
    expect(consumed.get(`104:${SPREAD}:1`)).toBe(9_600n);
  });

  it('an unresolved hand-off kept across a moved line: the new line gets nothing until it is released, then only what is left', () => {
    const atTrip = [reservation(4, LINE, 0, { state: 'handedOff' })];
    const trip = freezeTrip(50_000n, 60_000n, TRIP_BLOCK, atTrip);
    expect(isAdmittedAtCap(trip, MOVED, 0)).toBe(true);
    expect(frozenRoom(trip, budgetOf(MOVED, 0), new Map(), atTrip)).toBe(0n);
    expect(frozenRoom(trip, budgetOf(MOVED, 0), new Map(), [])).toBe(100_000n);
    const consumed = consumedSinceTrip(trip, [fill(LINE, 0, 30_000n, TRIP_BLOCK.number + 2n)]);
    expect(frozenRoom(trip, budgetOf(MOVED, 0), consumed, [])).toBe(70_000n);
  });

  it('a new game or a new market after the trip gets nothing', () => {
    const trip = tripBothAt204();
    const newGame: LineKey = { gameId: 105n, scorer: SPREAD, lineTicks: -35 };
    const newMarket: LineKey = { gameId: 104n, scorer: TOTAL, lineTicks: 2245 };
    for (const line of [newGame, newMarket]) {
      expect(isAdmittedAtCap(trip, line, 0)).toBe(false);
      expect(frozenRoom(trip, budgetOf(line, 0), new Map(), [])).toBe(0n);
    }
  });
});

describe('the cap’s trip, hold and release', () => {
  it('below the threshold, nothing is frozen; at it, the trip is frozen at this cut', () => {
    let frozen = 0;
    const freeze = (): CapTrip => {
      frozen += 1;
      return freezeTrip(50_000_000n, 50_000_000n, TRIP_BLOCK, []);
    };
    expect(evaluateCap(49_999_999n, 50_000_000n, null, freeze)).toEqual({ kind: 'clear', matched: 49_999_999n });
    expect(frozen).toBe(0);
    expect(evaluateCap(50_000_000n, 50_000_000n, null, freeze)).toMatchObject({ kind: 'trips' });
    expect(frozen).toBe(1);
  });

  it('the cap raised in the config and the maker restarted: the kept trip releases', () => {
    const kept = freezeTrip(50_000n, 100_000n, TRIP_BLOCK, []);
    expect(evaluateCap(100_000n, 200_000n, kept, () => kept)).toEqual({ kind: 'releases', trip: kept, matched: 100_000n });
  });

  it('the matched total is the filled stakes of both sides on games not ended', () => {
    const books = [book(LINE, { risk: [DIME, 9_600n] }), book({ gameId: 99n, scorer: MONEYLINE, lineTicks: 0 }, { risk: [DIME, DIME] })];
    expect(matchedTotal(books, (g) => g === 99n)).toBe(109_600n);
    expect(matchedTotal(books, () => false)).toBe(309_600n);
  });
});

/** Made-up accounts: the maker, and the bettor who takes its quote. */
const MAKER: Address = '0x6666666666666666666666666666666666666666';
const BETTOR: Address = '0x7777777777777777777777777777777777777777';
/** The final tip in the dropped-fill cases. */
const FINAL_TIP = 1_000n;
/** The block above the final tip that the chain dropped, and the block above it that holds a transaction again. */
const DROPPED_BLOCK = { number: FINAL_TIP + 1n, hash: hashOf(0xd1) };
const AGAIN_BLOCK = { number: FINAL_TIP + 2n, hash: hashOf(0xa2) };
/** Two made-up transactions, and the quote they fill. */
const TX_1 = hashOf(0x7101);
const TX_2 = hashOf(0x7102);
const QUOTE = hashOf(1);
/** The quote's odds tick; a lot of the maker's stake, and the bettor's stake against one lot at that tick. */
const QUOTE_TICK = 204;
const LOT = 100n;
const BETTOR_LOT = 104n;
/** The maker's stake in a cent bet at that tick: what the dropped fill took. */
const A_CENT = 9_600n;
/** The made-up market id and expiry the recorded fills carry. */
const MARKET_ID = 7n;
const FILL_EXPIRY = 1_796_176_559n;

/** A fill of QUOTE on LINE's first side, as the maker records it: canonical, or in a block the chain dropped. */
function fillSeen(canonical: boolean, block: { number: bigint; hash: Hex }, transactionHash: Hex, logIndex: number, makerRisk: bigint): FillSeen {
  return {
    canonical,
    fill: {
      blockNumber: block.number,
      blockHash: block.hash,
      transactionHash,
      logIndex,
      orderHash: QUOTE,
      maker: MAKER,
      taker: BETTOR,
      gameId: LINE.gameId,
      marketId: MARKET_ID,
      scorer: LINE.scorer,
      lineTicks: LINE.lineTicks,
      makerPositionType: 0,
      oddsTick: QUOTE_TICK,
      makerRisk,
      takerRisk: (makerRisk / LOT) * BETTOR_LOT,
      orderRiskAmount: DIME,
      nonce: 0n,
      expiry: FILL_EXPIRY,
      orderMinFill: 0n,
    },
  };
}

describe('the stake the cap holds for fills dropped above the final tip: only what the positions do not count', () => {
  it('two fills of the quote in one transaction dropped, 6,000 and 3,600, and that transaction held again with one fill of 6,000: 3,600 is held', () => {
    const seen = [fillSeen(false, DROPPED_BLOCK, TX_1, 0, 6_000n), fillSeen(false, DROPPED_BLOCK, TX_1, 1, 3_600n), fillSeen(true, AGAIN_BLOCK, TX_1, 0, 6_000n)];
    expect(droppedAboveFinal(seen, FINAL_TIP, () => false)).toBe(3_600n);
  });

  it.each([
    ['below it, 1,000', 8_600n, 1_000n],
    ['equal to it, 9,600', 0n, A_CENT],
    ['above it, 12,000', 0n, 12_000n],
  ])('a dropped fill of 9,600 whose transaction is held again with a fill %s: %i is held', (_label, held, again) => {
    const seen = [fillSeen(false, DROPPED_BLOCK, TX_1, 0, A_CENT), fillSeen(true, AGAIN_BLOCK, TX_1, 0, again)];
    expect(droppedAboveFinal(seen, FINAL_TIP, () => false)).toBe(held);
  });

  it('two transactions of one quote, each dropped and held again: one 9,600 then 1,000, the other 1,000 then 9,600: the first’s 8,600 is held, the second’s surplus covering none of it', () => {
    const seen = [
      fillSeen(false, DROPPED_BLOCK, TX_1, 0, A_CENT),
      fillSeen(false, DROPPED_BLOCK, TX_2, 1, 1_000n),
      fillSeen(true, AGAIN_BLOCK, TX_1, 0, 1_000n),
      fillSeen(true, AGAIN_BLOCK, TX_2, 1, A_CENT),
    ];
    expect(droppedAboveFinal(seen, FINAL_TIP, () => false)).toBe(8_600n);
  });
});

describe('the cap’s message, with the residual read at the trip', () => {
  it('78 current quotes: a residual of 7.80', () => {
    const trip = freezeTrip(50_000_000n, 50_040_000n, TRIP_BLOCK, thirteenGames());
    expect(trip.residualAtTrip).toBe(7_800_000n);
    expect(capMessage(trip, DECIMALS)).toBe(
      'The maker has stopped adding quotes: 50.04 USDC of its money is matched in games not yet over, and its limit is 50.00. ' +
        'Its quotes already up stay up and can still be taken, at their current prices, for at most 7.80 USDC more. ' +
        'To raise the limit, set `cap` higher in the config and restart it.',
    );
  });

  it('the same book with an unresolved 0.10 hand-off on an old line: a residual of 7.90, in the message', () => {
    const withHandOff = [...thirteenGames(), reservation(900, { gameId: BigInt(FIRST_GAME), scorer: SPREAD, lineTicks: -35 }, 0, { state: 'handedOff' })];
    const trip = freezeTrip(50_000_000n, 50_040_000n, TRIP_BLOCK, withHandOff);
    expect(trip.residualAtTrip).toBe(7_900_000n);
    expect(capMessage(trip, DECIMALS)).toContain('for at most 7.90 USDC more.');
  });

  it.each([
    [50_040_000n, '50.04'],
    [50_000_000n, '50.00'],
    [7_800_000n, '7.80'],
    [99_900n, '0.0999'],
    [1n, '0.000001'],
    [0n, '0.00'],
  ])('%i units are written %s, exactly', (units, text) => {
    expect(coinText(units, DECIMALS)).toBe(text);
  });
});
