/**
 * The book, mapped from the courier's wire (its book reader at the pinned courier) to this client's results. Every
 * field is kept: the game, market and side each page is for, checked against what was asked; the block and the final
 * block, by number, hash and time; the game page's bound, `more`, limit and cursor; and each side's quotes, its
 * counters, what ended it and its cursor, which is the last row the scan returned, not the last quote listed. A side
 * the bound ended stays bound-ended: it is never read as a book that ran out.
 */

import { encodeAbiParameters, getAddress, keccak256, type Address, type Hex } from 'viem';

import { addr, addressOf, arr, block, bool, dec, hash, int, need, obj, oneOf, Shape, str, type BlockSeen } from './read.js';

export type Side = 'A' | 'B';

export interface SideCount {
  live: number;
  /** Whether the bound of rows, and not the book, ended the count. */
  boundReached: boolean;
  /** Rows this request marked expired. */
  marked: number;
}

export interface GameMarket {
  scorer: Address;
  lineTicks: number;
  marketKey: Hex;
  live: { A: SideCount; B: SideCount };
}

export interface GamePage {
  gameId: bigint;
  block: BlockSeen;
  final: BlockSeen;
  markets: GameMarket[];
  /** The bound of rows the courier reads for one side. */
  bound: number;
  more: boolean;
  /** Where the next page starts; null where this page ends the list. */
  next: { scorer: Address; lineTicks: number } | null;
  limit: number;
}

export interface BookQuote {
  orderHash: Hex;
  account: Address;
  positionType: 0 | 1;
  oddsTick: number;
  perLot: { bettor: number; maker: number };
  /** The bettor's decimal price, as the courier wrote it. */
  bettorPrice: string;
  remaining: bigint;
  payable: bigint;
  minFill: bigint;
  expiry: bigint;
  recordNumber: number;
}

export interface Cursor {
  oddsTick: number;
  recordNumber: number;
}

export interface SidePage {
  side: Side;
  quotes: BookQuote[];
  scanned: number;
  marked: number;
  live: number;
  endedOnChain: number;
  markedCancelled: number;
  markedFilled: number;
  /** What ended the page: the book, the bound, or nothing yet (more live rows than the page). */
  endedBy: 'book' | 'bound' | null;
  /** The last row the scan returned, where the next page starts; null where the book ended. */
  next: Cursor | null;
  limit: number;
}

export interface AccountSeen {
  balance: bigint;
  allowance: bigint;
  registered: boolean;
}

export interface MarketPage {
  gameId: bigint;
  market: { scorer: Address; lineTicks: number; marketKey: Hex };
  block: BlockSeen;
  final: BlockSeen;
  sides: Partial<Record<Side, SidePage>>;
  /** Each account on the page, checksummed: its balance and allowance to the positions contract, and its registration, at the block. */
  accounts: Map<Address, AccountSeen>;
  bound: number;
}

/** A market's key, as the courier computes it: the hash of the game, the market contract and the line. */
export function marketKeyOf(gameId: bigint, scorer: Address, lineTicks: number): Hex {
  return keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }, { type: 'int32' }], [gameId, getAddress(scorer), lineTicks]));
}

function sideCount(value: unknown, where: string): SideCount {
  const o = obj(value, where);
  return { live: int(o, 'live', where, 0), boundReached: bool(o, 'boundReached', where), marked: int(o, 'marked', where, 0) };
}

/** A game's page, checked against the game and the limit asked. */
export function readGamePage(value: unknown, asked: { gameId: bigint; limit: number }): GamePage {
  const where = 'book';
  const o = obj(value, where);
  const gameId = dec(o, 'gameId', where);
  if (gameId !== asked.gameId) throw new Shape(`book.gameId: the page is for game ${gameId}, not ${asked.gameId}`);
  const limit = int(o, 'limit', where, 1);
  if (limit !== asked.limit) throw new Shape(`book.limit: ${limit}, not the ${asked.limit} asked`);
  const markets = arr(o, 'markets', where).map((m, i) => {
    const w = `book.markets[${i}]`;
    const mo = obj(m, w);
    const scorer = addr(mo, 'scorer', w);
    const lineTicks = int(mo, 'lineTicks', w, -1_000_000, 1_000_000);
    const marketKey = hash(mo, 'marketKey', w);
    if (marketKey !== marketKeyOf(gameId, scorer, lineTicks).toLowerCase()) throw new Shape(`${w}.marketKey: not the key of its game, scorer and line`);
    const live = obj(need(mo, 'live', w), `${w}.live`);
    return { scorer, lineTicks, marketKey, live: { A: sideCount(need(live, 'A', `${w}.live`), `${w}.live.A`), B: sideCount(need(live, 'B', `${w}.live`), `${w}.live.B`) } };
  });
  if (markets.length > limit) throw new Shape(`book.markets: ${markets.length} markets on a page of ${limit}`);
  const more = bool(o, 'more', where);
  const nextValue = need(o, 'next', where);
  let next: GamePage['next'] = null;
  if (nextValue !== null) {
    const n = obj(nextValue, 'book.next');
    next = { scorer: addr(n, 'scorer', 'book.next'), lineTicks: int(n, 'lineTicks', 'book.next', -1_000_000, 1_000_000) };
  }
  if (more !== (next !== null)) throw new Shape(`book.next: ${next === null ? 'absent' : 'present'} with more ${more}`);
  return { gameId, block: block(need(o, 'block', where), 'book.block'), final: block(need(o, 'final', where), 'book.final'), markets, bound: int(o, 'bound', where, 0), more, next, limit };
}

function quote(value: unknown, where: string, side: Side): BookQuote {
  const q = obj(value, where);
  const positionType = int(q, 'positionType', where, 0, 1) as 0 | 1;
  // Side A is position 0, side B position 1.
  if (positionType !== (side === 'A' ? 0 : 1)) throw new Shape(`${where}.positionType: ${positionType} on side ${side}`);
  const perLot = obj(need(q, 'perLot', where), `${where}.perLot`);
  return {
    orderHash: hash(q, 'orderHash', where),
    account: addr(q, 'account', where),
    positionType,
    oddsTick: int(q, 'oddsTick', where, 101, 10_100),
    perLot: { bettor: int(perLot, 'bettor', `${where}.perLot`, 0), maker: int(perLot, 'maker', `${where}.perLot`, 0) },
    bettorPrice: str(q, 'bettorPrice', where),
    remaining: dec(q, 'remaining', where),
    payable: dec(q, 'payable', where),
    minFill: dec(q, 'minFill', where),
    expiry: dec(q, 'expiry', where),
    recordNumber: int(q, 'recordNumber', where, 0),
  };
}

function sidePage(value: unknown, where: string, side: Side, limit: number): SidePage {
  const o = obj(value, where);
  const named = oneOf(o, 'side', where, ['A', 'B'] as const);
  if (named !== side) throw new Shape(`${where}.side: ${named} under ${side}`);
  const quotes = arr(o, 'quotes', where).map((q, i) => quote(q, `${where}.quotes[${i}]`, side));
  const pageLimit = int(o, 'limit', where, 1);
  if (pageLimit !== limit) throw new Shape(`${where}.limit: ${pageLimit}, not the ${limit} asked`);
  if (quotes.length > limit) throw new Shape(`${where}.quotes: ${quotes.length} quotes on a page of ${limit}`);
  const endedByValue = need(o, 'endedBy', where);
  const endedBy = endedByValue === null ? null : oneOf(o, 'endedBy', where, ['book', 'bound'] as const);
  const nextValue = need(o, 'next', where);
  let next: Cursor | null = null;
  if (nextValue !== null) {
    const n = obj(nextValue, `${where}.next`);
    next = { oddsTick: int(n, 'oddsTick', `${where}.next`, 0, 65_535), recordNumber: int(n, 'recordNumber', `${where}.next`, 0) };
  }
  // A page the book ended has no cursor; a page with more live rows than it lists has one; and so does a page the
  // bound ended, since its scan returned rows, the last of them the cursor.
  if (endedBy === 'book' && next !== null) throw new Shape(`${where}.next: present where the book ended`);
  if (endedBy === null && next === null) throw new Shape(`${where}.next: absent where the page did not end the side`);
  if (endedBy === 'bound' && next === null) throw new Shape(`${where}.next: absent where the bound ended the side`);
  return {
    side,
    quotes,
    scanned: int(o, 'scanned', where, 0),
    marked: int(o, 'marked', where, 0),
    live: int(o, 'live', where, 0),
    endedOnChain: int(o, 'endedOnChain', where, 0),
    markedCancelled: int(o, 'markedCancelled', where, 0),
    markedFilled: int(o, 'markedFilled', where, 0),
    endedBy,
    next,
    limit,
  };
}

/** One market's page, checked against the game, market, side and limit asked: a side asked alone is the only side. */
export function readMarketPage(value: unknown, asked: { gameId: bigint; scorer: Address; lineTicks: number; side: Side | null; limit: number }): MarketPage {
  const where = 'book';
  const o = obj(value, where);
  const gameId = dec(o, 'gameId', where);
  if (gameId !== asked.gameId) throw new Shape(`book.gameId: the page is for game ${gameId}, not ${asked.gameId}`);
  const m = obj(need(o, 'market', where), 'book.market');
  const scorer = addr(m, 'scorer', 'book.market');
  const lineTicks = int(m, 'lineTicks', 'book.market', -1_000_000, 1_000_000);
  if (scorer !== getAddress(asked.scorer) || lineTicks !== asked.lineTicks) throw new Shape('book.market: the page is for another market');
  const marketKey = hash(m, 'marketKey', 'book.market');
  if (marketKey !== marketKeyOf(gameId, scorer, lineTicks).toLowerCase()) throw new Shape('book.market.marketKey: not the key of its game, scorer and line');
  const sidesValue = obj(need(o, 'sides', where), 'book.sides');
  const wanted: Side[] = asked.side === null ? ['A', 'B'] : [asked.side];
  for (const key of ['A', 'B'] as const) {
    const present = Object.prototype.hasOwnProperty.call(sidesValue, key);
    if (present !== wanted.includes(key)) throw new Shape(`book.sides.${key}: ${present ? 'present, not asked' : 'absent, asked'}`);
  }
  const sides: Partial<Record<Side, SidePage>> = {};
  for (const side of wanted) sides[side] = sidePage(sidesValue[side], `book.sides.${side}`, side, asked.limit);
  const accountsValue = obj(need(o, 'accounts', where), 'book.accounts');
  const accounts = new Map<Address, AccountSeen>();
  for (const [key, a] of Object.entries(accountsValue)) {
    const w = 'book.accounts[]';
    const account = addressOf(key, w);
    const ao = obj(a, w);
    if (accounts.has(account)) throw new Shape('book.accounts: one account twice');
    accounts.set(account, { balance: dec(ao, 'balance', w), allowance: dec(ao, 'allowance', w), registered: bool(ao, 'registered', w) });
  }
  const bound = int(o, 'bound', where, 0);
  // A scan that reached the bound did not reach the book's end: the courier says the bound ended such a side, or
  // that the page did, and never the book.
  for (const side of wanted) {
    const p = sides[side] as SidePage;
    if (p.endedBy === 'book' && p.scanned >= bound) throw new Shape(`book.sides.${side}.endedBy: the book, where ${p.scanned} rows were scanned of a bound of ${bound}`);
  }
  return { gameId, market: { scorer, lineTicks, marketKey }, block: block(need(o, 'block', where), 'book.block'), final: block(need(o, 'final', where), 'book.final'), sides, accounts, bound };
}
