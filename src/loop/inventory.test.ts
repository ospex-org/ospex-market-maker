import { getAddress, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import type { BookQuote, Cursor, GameBookAnswer, GameMarket, MarketBookAnswer, Side, SidePage } from '../courier/index.js';
import { readInventory, type BookPort } from './inventory.js';

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const hashOf = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const ACCOUNT = addr(0xa1);
const OTHER = addr(0xa2);
const SPREAD = addr(6);
const TOTAL = addr(7);

const seen = (n: number) => ({ number: BigInt(n), hash: hashOf(n), time: 1_796_175_959n });
const count = { live: 0, boundReached: false, marked: 0 };
const marketOf = (scorer: Address, lineTicks: number): GameMarket => ({ scorer, lineTicks, marketKey: hashOf(lineTicks + 1000), live: { A: count, B: count } });

function quote(n: number, account: Address): BookQuote {
  return { orderHash: hashOf(n), account, positionType: 0, oddsTick: 199, perLot: { bettor: 100, maker: 99 }, bettorPrice: '1.99', remaining: 100_000n, payable: 99_000n, minFill: 0n, expiry: 1_796_176_559n + BigInt(n), recordNumber: n };
}

/** One side's page: its quotes, then what ended it and the cursor where the next starts. */
function sidePage(side: Side, quotes: BookQuote[], endedBy: SidePage['endedBy'], next: Cursor | null): SidePage {
  return { side, quotes, scanned: quotes.length, marked: 0, live: quotes.length, endedOnChain: 0, markedCancelled: 0, markedFilled: 0, endedBy, next, limit: 50 };
}

/** A book: each game's market list pages, and each market side's pages by the cursor asked, with every call kept. */
class Book implements BookPort {
  readonly calls: string[] = [];
  games = new Map<bigint, Array<{ markets: GameMarket[]; next: { scorer: Address; lineTicks: number } | null }>>();
  sides = new Map<string, SidePage[]>();
  block = 1001;
  refuse: string | null = null;

  async bookGame(gameId: bigint, after: { scorer: Address; lineTicks: number } | null = null): Promise<GameBookAnswer> {
    const key = `game ${gameId} after ${after === null ? '-' : `${after.scorer}:${after.lineTicks}`}`;
    this.calls.push(key);
    if (this.refuse === key) return { kind: 'unresolved', status: 503, code: null, detail: 'made up' };
    const pages = this.games.get(gameId) ?? [{ markets: [], next: null }];
    const at = after === null ? 0 : pages.findIndex((_p, i) => i > 0 && pages[i - 1]?.next?.lineTicks === after.lineTicks);
    const page = pages[at] ?? { markets: [], next: null };
    return { kind: 'page', status: 200, gameId, block: seen(this.block), final: seen(this.block - 5), markets: page.markets, bound: 100, more: page.next !== null, next: page.next, limit: 50 };
  }

  async bookMarket(gameId: bigint, scorer: Address, lineTicks: number, side: Side | null, after: Cursor | null = null): Promise<MarketBookAnswer> {
    const key = `market ${gameId} ${lineTicks} ${side ?? '-'} after ${after === null ? '-' : `${after.oddsTick}:${after.recordNumber}`}`;
    this.calls.push(key);
    if (this.refuse === key) return { kind: 'unresolved', status: 503, code: null, detail: 'made up' };
    const pages = this.sides.get(`${gameId}:${lineTicks}:${side ?? '-'}`) ?? [sidePage(side ?? 'A', [], 'book', null)];
    const at = after === null ? 0 : pages.findIndex((_p, i) => i > 0 && pages[i - 1]?.next?.recordNumber === after.recordNumber);
    const page = pages[at] ?? sidePage(side ?? 'A', [], 'book', null);
    this.block += 1;
    return {
      kind: 'page',
      status: 200,
      gameId,
      market: { scorer, lineTicks, marketKey: hashOf(lineTicks + 1000) },
      block: seen(this.block),
      final: seen(this.block - 5),
      sides: { [page.side]: page },
      accounts: new Map(),
      bound: 100,
      page,
    };
  }
}

describe('the start\'s inventory', () => {
  it('reads every game\'s market list and both sides of each market to their end, a bound followed like any page, and keeps the account\'s quotes alone', async () => {
    const book = new Book();
    book.games.set(429n, [
      { markets: [marketOf(SPREAD, -65)], next: { scorer: SPREAD, lineTicks: -65 } },
      { markets: [marketOf(TOTAL, 2205)], next: null },
    ]);
    book.sides.set('429:-65:A', [sidePage('A', [quote(1, ACCOUNT), quote(2, OTHER)], 'bound', { oddsTick: 199, recordNumber: 2 }), sidePage('A', [quote(3, ACCOUNT)], 'book', null)]);
    book.sides.set('429:-65:B', [sidePage('B', [quote(4, OTHER)], null, { oddsTick: 208, recordNumber: 4 }), sidePage('B', [quote(5, ACCOUNT)], 'book', null)]);
    book.sides.set('429:2205:B', [sidePage('B', [quote(6, ACCOUNT)], 'book', null)]);
    const answer = await readInventory(book, [429n, 430n], ACCOUNT);
    expect(answer).toMatchObject({ kind: 'complete', pages: 9 });
    if (answer.kind !== 'complete') return;
    expect(answer.quotes.map((q) => q.hash)).toEqual([hashOf(1), hashOf(3), hashOf(5), hashOf(6)]);
    expect(answer.quotes[3]).toEqual({ hash: hashOf(6), gameId: 429n, scorer: TOTAL, lineTicks: 2205, expiry: 1_796_176_565n });
    expect(answer.block).toBe(1007n);
    expect(book.calls).toEqual([
      'game 429 after -',
      'market 429 -65 A after -',
      'market 429 -65 A after 199:2',
      'market 429 -65 B after -',
      'market 429 -65 B after 208:4',
      `game 429 after ${SPREAD}:-65`,
      'market 429 2205 A after -',
      'market 429 2205 B after -',
      'game 430 after -',
    ]);
  });

  it('is incomplete where a side\'s page cannot be read, and names it', async () => {
    const book = new Book();
    book.games.set(429n, [{ markets: [marketOf(SPREAD, -65)], next: null }]);
    book.refuse = 'market 429 -65 B after -';
    const answer = await readInventory(book, [429n], ACCOUNT);
    expect(answer).toMatchObject({ kind: 'incomplete', detail: `game 429, ${SPREAD} at -65, side B: unresolved` });
  });

  it('is incomplete where a game\'s market list cannot be read', async () => {
    const book = new Book();
    book.refuse = 'game 430 after -';
    expect(await readInventory(book, [429n, 430n], ACCOUNT)).toMatchObject({ kind: 'incomplete', detail: "game 430's market list: unresolved" });
  });

  it('is incomplete where a side\'s cursor does not move, rather than reading forever', async () => {
    const book = new Book();
    book.games.set(429n, [{ markets: [marketOf(SPREAD, -65)], next: null }]);
    const stuck = { oddsTick: 199, recordNumber: 2 };
    book.sides.set('429:-65:A', [sidePage('A', [quote(1, ACCOUNT)], 'bound', stuck), sidePage('A', [], 'bound', stuck)]);
    expect(await readInventory(book, [429n], ACCOUNT)).toMatchObject({ kind: 'incomplete', detail: `game 429, ${SPREAD} at -65, side A: the cursor did not move from 199:2` });
  });

  it('reads nothing, and is complete, for no games', async () => {
    const book = new Book();
    expect(await readInventory(book, [], ACCOUNT)).toEqual({ kind: 'complete', quotes: [], pages: 0, block: 0n });
    expect(book.calls).toEqual([]);
  });
});
