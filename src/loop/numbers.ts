import type { Hex } from 'viem';

import type { CourierCode, HandOff, StopResult } from '../courier/index.js';
import type { Stamps } from '../feed/index.js';
import type { Market, MarketPrice, MarketRefusal, ServedNumbers } from '../policy/price.js';
import type { NumberGone } from './decide.js';
import { MS_PER_SECOND } from './limits.js';

/** Micro-seconds in a second and in a milli-second: the feed's instants are in micro-seconds. */
export const MICROS = 1_000_000n;
const MICROS_PER_MS = MICROS / BigInt(MS_PER_SECOND);

/** A market's last priced numbers: its game and the feed's key for it, the feed's times with them, and when the maker read them. */
export interface PriceSeen {
  gameId: bigint;
  key: string;
  price: Extract<MarketPrice, { kind: 'priced' }>;
  at: Stamps;
  readAtMs: number;
}

/**
 * A market with no number to quote from: its game, why, since when by the maker's clock, and the last number it could be
 * quoted from, or null where this process read none.
 */
export interface Gone {
  gameId: bigint;
  why: NumberGone;
  sinceMs: number;
  was: PriceSeen | null;
}

/** What the feed served in a number's place: why it gives no price, the feed's own words for that or null, and its times. */
export interface Unpriced {
  refusal: MarketRefusal;
  boardReason: string | null;
  served: ServedNumbers;
  at: Stamps | null;
}

/** A number taken from its market: the last one, its age then, why, and what the feed served in its place, null where it is only too old. */
export interface Withdrawal {
  was: PriceSeen;
  why: NumberGone;
  ageSeconds: number;
  now: Unpriced | null;
}

/** The key a market's numbers are kept under: its game and the market. */
export function marketIdOf(gameId: bigint, market: Market): string {
  return `${gameId}:${market}`;
}

/** A number's age in whole seconds at a time of the box's clock: since the board fetched it, and 0 where that is ahead of the clock. */
export function ageSecondsOf(seen: PriceSeen, nowMs: number): number {
  const micros = BigInt(nowMs) * MICROS_PER_MS - seen.at.pollCapturedAt.epochMicros;
  return micros > 0n ? Number(micros / MICROS) : 0;
}

/** The feed's three times as it served them, for an event. */
export function stampsText(at: Stamps): Record<keyof Stamps, string> {
  return { upstreamLastUpdated: at.upstreamLastUpdated.served, pollCapturedAt: at.pollCapturedAt.served, changedAt: at.changedAt.served };
}

/** A kept number for an event: as served, with the feed's times and when the maker read it. */
export function numberText(seen: PriceSeen): Record<string, unknown> {
  return { served: seen.price.served, stamps: stampsText(seen.at), readAt: new Date(seen.readAtMs).toISOString() };
}

/**
 * What the pull of a quote came to, by the courier's answer to its stop: `stopped`; `filled`, its whole stake filled
 * before it; `handedOff`, a fill already handed to the chain, which may still land; `refused`, with the code where this
 * pass heard one; or `notReached`, no answer to it, or none yet to the quote's own post: asked again at the next pass.
 */
export type PullOutcome =
  | { outcome: 'stopped' | 'filled' | 'notReached' }
  | { outcome: 'handedOff'; handOff: HandOff }
  | { outcome: 'refused'; code: CourierCode | null };

/** What one hash's answered stop came to. */
export function outcomeOf(result: StopResult): PullOutcome {
  if (result.status === 'refused') return { outcome: 'refused', code: result.code };
  return result.handOff === null ? { outcome: 'stopped' } : { outcome: 'handedOff', handOff: result.handOff };
}

/** What bounds a quote that its stop did not end, in words for the operator. */
export function notPulledDetail(hash: Hex, expiry: bigint): string {
  const ends = new Date(Number(expiry) * MS_PER_SECOND).toISOString();
  return `quote ${hash} can still fill until its own expiry, ${ends}. Nothing here cancels it on the chain: that is a step by hand, from the account.`;
}
