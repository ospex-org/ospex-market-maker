import { getAddress, type Address, type Hex } from 'viem';

import type { CourierClient, Cursor, Side } from '../courier/index.js';

/** The courier as the inventory reads it: a game's market list and a market's side pages. */
export type BookPort = Pick<CourierClient, 'bookGame' | 'bookMarket'>;

/** Both sides of a market, each read to its end. */
const SIDES: readonly Side[] = ['A', 'B'];

/** One of the account's quotes the book lists: its hash, its market and its expiry. */
export interface ListedQuote {
  hash: Hex;
  gameId: bigint;
  scorer: Address;
  lineTicks: number;
  expiry: bigint;
}

/** The inventory: every quote of the account the book lists in the games read, and the newest courier block seen. */
export type InventoryAnswer = { kind: 'complete'; quotes: ListedQuote[]; pages: number; block: bigint } | { kind: 'incomplete'; detail: string; pages: number; block: bigint };

/**
 * The account's quotes in the courier's book, for every game given: each game's market list paged to its end, then
 * each market's two side pages to their end, a page that the bound ended followed from its cursor like any other. A
 * page that cannot be read, or a cursor that does not move, leaves the inventory incomplete.
 */
export async function readInventory(courier: BookPort, games: readonly bigint[], account: Address): Promise<InventoryAnswer> {
  const own = getAddress(account);
  const quotes = new Map<string, ListedQuote>();
  let pages = 0;
  let block = 0n;
  const seen = (n: bigint): void => {
    if (n > block) block = n;
  };
  const incomplete = (detail: string): InventoryAnswer => ({ kind: 'incomplete', detail, pages, block });
  for (const gameId of games) {
    let after: { scorer: Address; lineTicks: number } | null = null;
    for (;;) {
      const page = await courier.bookGame(gameId, after);
      pages += 1;
      if (page.kind !== 'page') return incomplete(`game ${gameId}'s market list: ${page.kind}`);
      seen(page.block.number);
      for (const market of page.markets) {
        for (const side of SIDES) {
          let cursor: Cursor | null = null;
          for (;;) {
            const answer = await courier.bookMarket(gameId, market.scorer, market.lineTicks, side, cursor);
            pages += 1;
            if (answer.kind !== 'page') return incomplete(`game ${gameId}, ${market.scorer} at ${market.lineTicks}, side ${side}: ${answer.kind}`);
            seen(answer.block.number);
            const sidePage = answer.page;
            if (sidePage === null) return incomplete(`game ${gameId}, ${market.scorer} at ${market.lineTicks}: no page for side ${side}`);
            for (const q of sidePage.quotes) {
              if (getAddress(q.account) !== own) continue;
              quotes.set(q.orderHash.toLowerCase(), { hash: q.orderHash, gameId, scorer: market.scorer, lineTicks: market.lineTicks, expiry: q.expiry });
            }
            if (sidePage.endedBy === 'book') break;
            const next = sidePage.next;
            if (next === null) return incomplete(`game ${gameId}, ${market.scorer} at ${market.lineTicks}, side ${side}: no cursor where the side did not end`);
            if (cursor !== null && next.oddsTick === cursor.oddsTick && next.recordNumber === cursor.recordNumber) {
              return incomplete(`game ${gameId}, ${market.scorer} at ${market.lineTicks}, side ${side}: the cursor did not move from ${cursor.oddsTick}:${cursor.recordNumber}`);
            }
            cursor = next;
          }
        }
      }
      const next = page.next;
      if (next === null) break;
      if (after !== null && getAddress(next.scorer) === getAddress(after.scorer) && next.lineTicks === after.lineTicks) {
        return incomplete(`game ${gameId}'s market list: the cursor did not move from ${after.scorer} at ${after.lineTicks}`);
      }
      after = next;
    }
  }
  return { kind: 'complete', quotes: [...quotes.values()], pages, block };
}
