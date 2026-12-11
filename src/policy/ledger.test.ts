import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import type { Fill, LineKey, LineState } from '../chain/index.js';
import {
  addFills,
  distinctByHash,
  exposure,
  filledByHash,
  isLineDone,
  isReleased,
  keepsBound,
  lineBookAt,
  lotFloor,
  markDropped,
  minimumFillFor,
  notFinalProfitOf,
  outstandingByLine,
  refilled,
  remaining,
  sideRoom,
  withCandidate,
  type LineBook,
  type Reservation,
} from './ledger.js';

/** S and D: a dime a side, in units. */
const DIME = 100_000n;

/** A made-up market contract address, one repeated digit. */
const SPREAD: Address = '0x3333333333333333333333333333333333333333';
const MONEYLINE: Address = '0x4444444444444444444444444444444444444444';

const BUCKS_SPREAD: LineKey = { gameId: 104n, scorer: SPREAD, lineTicks: -40 };
const BUCKS_MONEYLINE: LineKey = { gameId: 104n, scorer: MONEYLINE, lineTicks: 0 };

function book(line: LineKey, change: Partial<LineBook>): LineBook {
  return { line, risk: [0n, 0n], profit: [0n, 0n], notFinalProfit: [0n, 0n], outstanding: [0n, 0n], held: 0n, ...change };
}

const hashOf = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/** The account version a reservation is signed at, unless a case says otherwise. */
const SIGNED_VERSION = 7n;

function reservation(n: number, change: Partial<Reservation>): Reservation {
  return {
    orderHash: hashOf(n),
    line: BUCKS_SPREAD,
    side: 0,
    stake: DIME,
    filled: 0n,
    state: 'live',
    expiry: 1_796_176_559n,
    courierBlockAfterStop: null,
    handOffFinal: false,
    version: SIGNED_VERSION,
    ...change,
  };
}

/** Made-up accounts: the maker, and the bettor who takes its quote. */
const MAKER: Address = '0x6666666666666666666666666666666666666666';
const BETTOR: Address = '0x7777777777777777777777777777777777777777';

/** The final tip in the drop examples, and the common cut once the block above it is dropped. */
const FINAL = 1_000n;

/** A cent of the Celtics quote (side 1) at 204: 9,600 of the maker's risk against 9,984 of the bettor's. */
function celticsCent(blockNumber: bigint, blockSalt: number, change: Partial<Fill> = {}): Fill {
  return {
    blockNumber,
    blockHash: hashOf(blockSalt),
    transactionHash: hashOf(0xc0ffee),
    logIndex: 3,
    orderHash: hashOf(2),
    maker: MAKER,
    taker: BETTOR,
    gameId: 104n,
    marketId: 7n,
    scorer: SPREAD,
    lineTicks: -40,
    makerPositionType: 1,
    oddsTick: 204,
    makerRisk: 9_600n,
    takerRisk: 9_984n,
    orderRiskAmount: DIME,
    nonce: 0n,
    expiry: 1_796_176_559n,
    orderMinFill: 0n,
    ...change,
  };
}

/** The line as the cut reads it at H: a position for each side, and the amount held. */
function lineState(risk: readonly [bigint, bigint], profit: readonly [bigint, bigint], held = 0n): LineState {
  return {
    line: BUCKS_SPREAD,
    marketId: 7n,
    held,
    positions: [
      { risk: risk[0], profit: profit[0], side: 0, claimed: false },
      { risk: risk[1], profit: profit[1], side: 1, claimed: false },
    ],
  };
}

describe('the room of a side: lotFloor(max(0, min(S, D − r_X + p_Y^final − o_X)))', () => {
  it('Bucks at 157 filled 50,000 against 28,500, Celtics at 290 filled 80,000: the Celtics room is exactly 48,500', () => {
    const b = book(BUCKS_MONEYLINE, { risk: [50_000n, 80_000n], profit: [28_500n, 152_000n] });
    expect(sideRoom(b, 1, DIME, DIME)).toBe(48_500n);
    expect(exposure(withCandidate(b, 1, 48_500n), 1)).toBe(100_000n);
    expect(keepsBound(b, 1, 48_500n, DIME)).toBe(true);
    expect(keepsBound(b, 1, 48_600n, DIME)).toBe(false);
  });

  it('the stake difference, 70,000, would break the bound, a worst loss of 121,500', () => {
    const b = book(BUCKS_MONEYLINE, { risk: [50_000n, 80_000n], profit: [28_500n, 152_000n] });
    expect(exposure(withCandidate(b, 1, 70_000n), 1)).toBe(121_500n);
    expect(keepsBound(b, 1, 70_000n, DIME)).toBe(false);
  });

  it('eleven cents at 204 use the Bucks side up; the Celtics quote stays at 100,000', () => {
    const b = book(BUCKS_SPREAD, { risk: [100_000n, 0n], profit: [104_000n, 0n], outstanding: [0n, 100_000n] });
    expect(sideRoom(b, 0, DIME, DIME)).toBe(0n);
    expect(exposure(b, 1)).toBe(-4_000n);
    expect(keepsBound(b, 1, 0n, DIME)).toBe(true);
  });

  it('one cent against the Celtics quote at 204 frees 9,984 once final, posted as 9,900; nothing while it is not final', () => {
    const notFinal = book(BUCKS_SPREAD, { risk: [100_000n, 9_600n], profit: [104_000n, 9_984n], notFinalProfit: [0n, 9_984n], outstanding: [0n, 90_400n] });
    expect(sideRoom(notFinal, 0, DIME, DIME)).toBe(0n);
    const final = book(BUCKS_SPREAD, { risk: [100_000n, 9_600n], profit: [104_000n, 9_984n], outstanding: [0n, 90_400n] });
    expect(sideRoom(final, 0, DIME, DIME)).toBe(9_900n);
  });

  it('the Clippers at the Suns, game 429: the Suns side used up at 199, one cent of the Clippers quote at 208 gives 9,936, posted as 9,900', () => {
    const b = book(BUCKS_SPREAD, { risk: [100_000n, 9_200n], profit: [99_000n, 9_936n], outstanding: [0n, 90_800n] });
    expect(sideRoom(b, 0, DIME, DIME)).toBe(9_900n);
    expect(exposure(b, 1)).toBe(1_000n);
  });

  it('a handed-off remainder still counted keeps the replacement at zero', () => {
    const b = book(BUCKS_SPREAD, { outstanding: [100_000n, 0n] });
    expect(sideRoom(b, 0, DIME, DIME)).toBe(0n);
    const partly = book(BUCKS_SPREAD, { risk: [30_000n, 0n], outstanding: [70_000n, 0n] });
    expect(sideRoom(partly, 0, DIME, DIME)).toBe(0n);
    expect(sideRoom(book(BUCKS_SPREAD, { risk: [30_000n, 0n] }), 0, DIME, DIME)).toBe(70_000n);
  });

  it('the room never passes S, and never goes below zero', () => {
    expect(sideRoom(book(BUCKS_SPREAD, { profit: [0n, 500_000n] }), 0, DIME, 1_000_000n)).toBe(DIME);
    expect(sideRoom(book(BUCKS_SPREAD, { risk: [150_000n, 0n] }), 0, DIME, DIME)).toBe(0n);
  });
});

describe('lots, the minimum fill and the line threshold', () => {
  it.each([
    [9_984n, 9_900n],
    [100n, 100n],
    [99n, 0n],
    [0n, 0n],
    [-500n, 0n],
  ])('lotFloor(%i) is %i', (units, lots) => {
    expect(lotFloor(units)).toBe(lots);
  });

  it('the minimum fill is the setting, or the stake where the stake is smaller', () => {
    expect(minimumFillFor(5_000n, 4_000n)).toBe(4_000n);
    expect(minimumFillFor(5_000n, 9_900n)).toBe(5_000n);
    expect(minimumFillFor(0n, 9_900n)).toBe(0n);
  });

  it('a line is done once both sides’ filled stakes reach 1,000,000', () => {
    expect(isLineDone(book(BUCKS_SPREAD, { risk: [600_000n, 400_000n] }), 1_000_000n)).toBe(true);
    expect(isLineDone(book(BUCKS_SPREAD, { risk: [600_000n, 399_999n] }), 1_000_000n)).toBe(false);
  });
});

describe('reservations: counted until released, each once by its hash', () => {
  const view = { headerNumber: 1_000n, finalTipTime: 1_796_176_000n, finalVersion: SIGNED_VERSION };

  it('a live, posting, stopping or unresolved quote is never released before its expiry', () => {
    for (const state of ['live', 'posting', 'stopping', 'unresolved'] as const) {
      expect(isReleased(reservation(1, { state }), view)).toBe(false);
    }
  });

  it('any state is released once a final block’s time reaches its expiry; one second before, not', () => {
    for (const state of ['live', 'posting', 'stopping', 'unresolved', 'stopped', 'handedOff'] as const) {
      expect(isReleased(reservation(1, { state, expiry: view.finalTipTime }), view)).toBe(true);
      expect(isReleased(reservation(1, { state, expiry: view.finalTipTime + 1n }), view)).toBe(false);
    }
  });

  it('a stop answered with no hand-off: released only by a header at or past a courier block seen after the answer', () => {
    expect(isReleased(reservation(1, { state: 'stopped', courierBlockAfterStop: null }), view)).toBe(false);
    expect(isReleased(reservation(1, { state: 'stopped', courierBlockAfterStop: 1_001n }), view)).toBe(false);
    expect(isReleased(reservation(1, { state: 'stopped', courierBlockAfterStop: 1_000n }), view)).toBe(true);
  });

  it('a stop answered with a hand-off: a header past the stop never releases it; only the Cross shown final does', () => {
    expect(isReleased(reservation(1, { state: 'handedOff', courierBlockAfterStop: 10n }), view)).toBe(false);
    expect(isReleased(reservation(1, { state: 'handedOff', handOffFinal: true }), view)).toBe(true);
  });

  it('any state is released once the version at the final tip is above the signed one; at it, or below it on a final tip read lower, not', () => {
    for (const state of ['live', 'posting', 'stopping', 'unresolved', 'stopped', 'handedOff'] as const) {
      expect(isReleased(reservation(1, { state }), { ...view, finalVersion: SIGNED_VERSION + 1n })).toBe(true);
      expect(isReleased(reservation(1, { state }), view)).toBe(false);
      expect(isReleased(reservation(1, { state }), { ...view, finalVersion: SIGNED_VERSION - 1n })).toBe(false);
    }
  });

  it('what is left of a stake is the stake less its canonical fills, never below zero', () => {
    expect(remaining(reservation(1, { filled: 9_600n }))).toBe(90_400n);
    expect(remaining(reservation(1, { filled: DIME }))).toBe(0n);
    expect(remaining(reservation(1, { filled: DIME + 1n }))).toBe(0n);
  });

  it('each line’s counted remainder, per side, each hash once', () => {
    const rs = [
      reservation(1, { filled: 9_600n }),
      reservation(1, { filled: 9_600n }),
      reservation(2, { side: 1, state: 'handedOff' }),
      reservation(3, { line: BUCKS_MONEYLINE, state: 'unresolved' }),
    ];
    const out = outstandingByLine(rs);
    expect(out.get(`104:${SPREAD}:-40`)).toEqual([90_400n, 100_000n]);
    expect(out.get(`104:${MONEYLINE}:0`)).toEqual([100_000n, 0n]);
  });

  it('a hash written in another case is the same signature, counted once; another hash is counted apart', () => {
    const lower: Hex = `0x${'0'.repeat(62)}ab`;
    const upper: Hex = `0x${'0'.repeat(62)}AB`;
    const rs = [reservation(0, { orderHash: lower }), reservation(0, { orderHash: upper }), reservation(7, {})];
    expect(distinctByHash(rs).map((r) => r.orderHash)).toEqual([lower, hashOf(7)]);
    expect(outstandingByLine(rs).get(`104:${SPREAD}:-40`)).toEqual([200_000n, 0n]);
  });
});

describe('the fills seen: a block the chain drops is marked, never erased', () => {
  const atH = lineState([DIME, 9_600n], [104_000n, 9_984n]);
  const celticsQuote = [reservation(2, { side: 1 })];

  it('a cent of the Celtics in a block above the final tip pays nothing into the Bucks room; once that block is final, 9,900', () => {
    const seen = addFills([], [celticsCent(FINAL + 1n, 0xb1)]);
    const notFinal = lineBookAt(atH, seen, FINAL, refilled(celticsQuote, seen));
    expect(notFinal.notFinalProfit).toEqual([0n, 9_984n]);
    expect(notFinal.outstanding).toEqual([0n, 90_400n]);
    expect(sideRoom(notFinal, 0, DIME, DIME)).toBe(0n);
    const final = lineBookAt(atH, seen, FINAL + 1n, refilled(celticsQuote, seen));
    expect(sideRoom(final, 0, DIME, DIME)).toBe(9_900n);
  });

  it('the block dropped: its fill is kept, marked noncanonical; r and p come from the new cut, and the Celtics quote is whole again', () => {
    const seen = markDropped(addFills([], [celticsCent(FINAL + 1n, 0xb1)]), FINAL, () => false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.canonical).toBe(false);
    const after = lineBookAt(lineState([DIME, 0n], [104_000n, 0n]), seen, FINAL, refilled(celticsQuote, seen));
    expect(after.notFinalProfit).toEqual([0n, 0n]);
    expect(after.outstanding).toEqual([0n, DIME]);
    expect(sideRoom(after, 0, DIME, DIME)).toBe(0n);
  });

  it('a read that returns the same fill again adds nothing: one fill, counted once', () => {
    const once = addFills([], [celticsCent(FINAL + 1n, 0xb1)]);
    const twice = addFills(once, [celticsCent(FINAL + 1n, 0xb1)]);
    expect(twice).toHaveLength(1);
    expect(filledByHash(twice).get(hashOf(2))).toBe(9_600n);
  });

  it('the same transaction included again in another block: the dropped one stays noncanonical, the new one counts, once', () => {
    const dropped = markDropped(addFills([], [celticsCent(FINAL + 1n, 0xb1)]), FINAL, () => false);
    const again = addFills(dropped, [celticsCent(FINAL + 2n, 0xb2, { logIndex: 0 })]);
    expect(again.map((s) => s.canonical)).toEqual([false, true]);
    expect(filledByHash(again).get(hashOf(2))).toBe(9_600n);
  });

  it('a dropped block the chain takes back: its fill, read again by its identity, is canonical again', () => {
    const dropped = markDropped(addFills([], [celticsCent(FINAL + 1n, 0xb1)]), FINAL, () => false);
    const back = addFills(dropped, [celticsCent(FINAL + 1n, 0xb1)]);
    expect(back).toEqual([{ fill: celticsCent(FINAL + 1n, 0xb1), canonical: true }]);
  });

  it('only a fill above the common cut, in a block the chain no longer holds, is marked', () => {
    const seen = addFills([], [celticsCent(FINAL, 0xa0), celticsCent(FINAL + 1n, 0xb1, { logIndex: 4 }), celticsCent(FINAL + 1n, 0xb1, { logIndex: 5 })]);
    const dropsOne = (n: bigint, h: Hex): boolean => !(n === FINAL + 1n && h === hashOf(0xb1));
    expect(markDropped(seen, FINAL, dropsOne).map((s) => s.canonical)).toEqual([true, false, false]);
    expect(markDropped(seen, FINAL, () => true).map((s) => s.canonical)).toEqual([true, true, true]);
    expect(markDropped(seen, FINAL + 1n, () => false).map((s) => s.canonical)).toEqual([true, true, true]);
  });

  it('profit above the final tip: a fill at the tip is final, one a block above is not; another line, the other side or a dropped fill adds nothing', () => {
    const seen = addFills([], [
      celticsCent(FINAL, 0xa0),
      celticsCent(FINAL + 1n, 0xb1),
      celticsCent(FINAL + 1n, 0xb1, { logIndex: 4, lineTicks: -35 }),
      celticsCent(FINAL + 1n, 0xb1, { logIndex: 5, makerPositionType: 0 }),
    ]);
    expect(notFinalProfitOf(seen, BUCKS_SPREAD, 1, FINAL)).toBe(9_984n);
    expect(notFinalProfitOf(seen, BUCKS_SPREAD, 0, FINAL)).toBe(9_984n);
    expect(notFinalProfitOf(markDropped(seen, FINAL, () => false), BUCKS_SPREAD, 1, FINAL)).toBe(0n);
  });

  it('a signature’s filled stake is rebuilt from its canonical fills alone', () => {
    const seen = markDropped(addFills([], [celticsCent(FINAL, 0xa0), celticsCent(FINAL + 1n, 0xb1, { logIndex: 4 })]), FINAL, () => false);
    expect(refilled(celticsQuote, seen).map((r) => r.filled)).toEqual([9_600n]);
    expect(refilled([reservation(9, {})], seen).map((r) => r.filled)).toEqual([0n]);
  });
});
