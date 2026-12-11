import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';

import type { LineKey } from '../chain/index.js';
import { withCandidate, type LineBook } from './ledger.js';
import { checkMoney, lineNeed } from './money.js';

/** A made-up market contract address, one repeated digit. */
const MONEYLINE: Address = '0x4444444444444444444444444444444444444444';
const SPREAD: Address = '0x3333333333333333333333333333333333333333';

const LINE: LineKey = { gameId: 104n, scorer: MONEYLINE, lineTicks: 0 };
const OTHER: LineKey = { gameId: 105n, scorer: SPREAD, lineTicks: -35 };

function book(line: LineKey, change: Partial<LineBook>): LineBook {
  return { line, risk: [0n, 0n], profit: [0n, 0n], notFinalProfit: [0n, 0n], outstanding: [0n, 0n], held: 0n, ...change };
}

/** An amount far above any fixture's need. */
const AMPLE = 1_000_000_000n;

describe('the balance, netted, with the reserve and the candidate counted in', () => {
  it('a dime of Bucks at 204 held, and a Celtics quote of 100,000 at 204, needs nothing: signed with a wallet of zero', () => {
    const b = withCandidate(book(LINE, { risk: [100_000n, 0n], profit: [104_000n, 0n], held: 100_000n }), 1, 100_000n);
    expect(lineNeed(b)).toBe(0n);
    expect(checkMoney([b], { balance: 0n, allowance: AMPLE, reserve: 0n })).toEqual({ kind: 'fits', need: 0n, counted: 100_000n });
  });

  it('the same Celtics quote with nothing held needs the dime of Bucks', () => {
    const b = withCandidate(book(LINE, { risk: [100_000n, 0n], profit: [104_000n, 0n] }), 1, 100_000n);
    expect(lineNeed(b)).toBe(100_000n);
  });

  it('the wallet holds exactly the netted need plus the reserve: signed; one unit less: held by its balance', () => {
    const books = [withCandidate(book(LINE, { outstanding: [100_000n, 100_000n] }), 0, 0n), withCandidate(book(OTHER, { outstanding: [0n, 0n] }), 0, 100_000n)];
    expect(books.map(lineNeed)).toEqual([100_000n, 100_000n]);
    const reserve = 26_000_000n;
    expect(checkMoney(books, { balance: 26_200_000n, allowance: AMPLE, reserve })).toMatchObject({ kind: 'fits', need: 200_000n });
    expect(checkMoney(books, { balance: 26_199_999n, allowance: AMPLE, reserve })).toEqual({ kind: 'heldByBalance', need: 200_000n, reserve, balance: 26_199_999n });
  });

  it('a final profit on the other side nets the need; a profit not yet final does not', () => {
    const final = withCandidate(book(LINE, { risk: [0n, 9_600n], profit: [0n, 9_984n] }), 0, 9_900n);
    expect(lineNeed(final)).toBe(9_600n);
    const notFinal = withCandidate(book(LINE, { risk: [0n, 9_600n], profit: [0n, 9_984n], notFinalProfit: [0n, 9_984n] }), 0, 9_900n);
    expect(lineNeed(notFinal)).toBe(9_900n);
  });
});

describe('the allowance, every counted quote in full', () => {
  it('a dime of Bucks at 157 held, approval left 0: the Celtics quote of 100,000 at 290 is held by its allowance', () => {
    const b = withCandidate(book(LINE, { risk: [100_000n, 0n], profit: [57_000n, 0n], held: 100_000n }), 1, 100_000n);
    expect(lineNeed(b)).toBe(0n);
    expect(checkMoney([b], { balance: AMPLE, allowance: 0n, reserve: 0n })).toEqual({ kind: 'heldByAllowance', counted: 100_000n, allowance: 0n });
  });

  it('signed once the approval left covers the 100,000', () => {
    const b = withCandidate(book(LINE, { risk: [100_000n, 0n], profit: [57_000n, 0n], held: 100_000n }), 1, 100_000n);
    expect(checkMoney([b], { balance: AMPLE, allowance: 100_000n, reserve: 0n })).toMatchObject({ kind: 'fits' });
    expect(checkMoney([b], { balance: AMPLE, allowance: 99_999n, reserve: 0n })).toMatchObject({ kind: 'heldByAllowance' });
  });

  it('every line’s counted remainders, both sides, are summed, old lines included', () => {
    const books = [book(LINE, { outstanding: [100_000n, 100_000n] }), book(OTHER, { outstanding: [100_000n, 0n] })];
    expect(checkMoney(books, { balance: AMPLE, allowance: 299_999n, reserve: 0n })).toEqual({ kind: 'heldByAllowance', counted: 300_000n, allowance: 299_999n });
    expect(checkMoney(books, { balance: AMPLE, allowance: 300_000n, reserve: 0n })).toMatchObject({ kind: 'fits', counted: 300_000n });
  });
});
