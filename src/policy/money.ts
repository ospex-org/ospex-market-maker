import { exposure, type LineBook } from './ledger.js';

/**
 * What the positions contract could still pull from the wallet for one line, every counted signature filled in the
 * worst order: the larger over the two sides of r_X + o_X − p_Y^final (zero if negative), less the amount the contract
 * already holds for the account on the line (zero if negative).
 */
export function lineNeed(book: LineBook): bigint {
  const worst = [exposure(book, 0), exposure(book, 1), 0n].reduce((a, b) => (a > b ? a : b));
  return worst > book.held ? worst - book.held : 0n;
}

/** The two money checks' answer for one candidate: signed, or held by the balance or by the allowance. */
export type MoneyAnswer =
  | { kind: 'fits'; need: bigint; counted: bigint }
  | { kind: 'heldByBalance'; need: bigint; reserve: bigint; balance: bigint }
  | { kind: 'heldByAllowance'; counted: bigint; allowance: bigint };

/**
 * The two checks before a signature, at the pass's header, with the candidate already counted in its line's book.
 * The balance, netted: the sum of every line's need, plus the reserve, at most the wallet's balance. The allowance,
 * in full: every counted signature's remainder, on every line and side, at most the allowance left, with nothing
 * subtracted for amounts held or paid back.
 */
export function checkMoney(books: readonly LineBook[], money: { balance: bigint; allowance: bigint; reserve: bigint }): MoneyAnswer {
  const need = books.reduce((sum, b) => sum + lineNeed(b), 0n);
  if (need + money.reserve > money.balance) return { kind: 'heldByBalance', need, reserve: money.reserve, balance: money.balance };
  const counted = books.reduce((sum, b) => sum + b.outstanding[0] + b.outstanding[1], 0n);
  if (counted > money.allowance) return { kind: 'heldByAllowance', counted, allowance: money.allowance };
  return { kind: 'fits', need, counted };
}
