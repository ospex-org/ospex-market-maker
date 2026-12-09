import { getAddress, type Address } from 'viem';

import type { BettingSet, LineKey } from '../chain/index.js';
import type { GameOdds } from '../feed/index.js';
import { lineId } from '../policy/ledger.js';
import { MARKETS, priceMoneyline, priceSpread, priceTotal, type Market, type MarketPrice } from '../policy/price.js';

/** The market contract that scores a market: the set's moneyline, spread or total contract. */
export function scorerOf(set: BettingSet, market: Market): Address {
  if (market === 'moneyline') return set.moneyline;
  if (market === 'spread') return set.spread;
  return set.total;
}

/** The market a scorer scores, or null for an address that is none of the set's three. */
export function marketOf(set: BettingSet, scorer: Address): Market | null {
  const s = getAddress(scorer);
  return MARKETS.find((m) => getAddress(scorerOf(set, m)) === s) ?? null;
}

/** A game's three markets priced from its odds, in the order moneyline, spread, total. */
export function priceGame(odds: GameOdds, marginBps: number): MarketPrice[] {
  return [priceMoneyline(odds.moneyline, marginBps), priceSpread(odds.spread, marginBps), priceTotal(odds.total, marginBps)];
}

/** The line a priced market is quoted on: the game, its market contract, and its line in tenths. */
export function lineOfPrice(set: BettingSet, gameId: bigint, price: Extract<MarketPrice, { kind: 'priced' }>): LineKey {
  return { gameId, scorer: getAddress(scorerOf(set, price.market)), lineTicks: price.lineTicks };
}

/** Lines with each one once, by game, market contract and line, in their first order. */
export function distinctLines(lines: readonly LineKey[]): LineKey[] {
  const seen = new Set<string>();
  return lines.filter((l) => {
    const id = lineId(l);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
