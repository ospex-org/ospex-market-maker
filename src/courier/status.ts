/**
 * The courier's status, as far as this client reads it: the betting set it serves, every address, and its published
 * list of reporters. The rest of the status (its lanes, its node, its counts) is let be. Whether the courier's set is
 * the set this program read from the signpost is said field by field, for the caller to decide on.
 */

import { getAddress, type Address, type Hex } from 'viem';

import type { BettingSet } from '../chain/index.js';
import { addr, addressOf, arr, blockRef, dec, int, need, obj, Shape } from './read.js';

export interface CourierSet {
  chainId: number;
  signpost: Address;
  entryId: bigint;
  commit: Hex;
  core: Address;
  markets: Address;
  positions: Address;
  matching: Address;
  moneyline: Address;
  spread: Address;
  total: Address;
  relay: Address;
  coin: Address;
  coinDecimals: number;
  games: Address;
  timelock: Address;
  readAt: { number: bigint; hash: Hex };
}

export interface CourierStatus {
  set: CourierSet;
  reporters: Address[];
}

/** The source commit the signpost's entry names: 20 bytes, as the signpost holds it. */
function commitOf(o: Record<string, unknown>, where: string): Hex {
  const v = need(o, 'commit', where);
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Shape(`${where}.commit: not 20 bytes`);
  return v.toLowerCase() as Hex;
}

const ADDRESSES = ['signpost', 'core', 'markets', 'positions', 'matching', 'moneyline', 'spread', 'total', 'relay', 'coin', 'games', 'timelock'] as const;

export function readStatus(value: unknown): CourierStatus {
  const o = obj(value, 'status');
  const s = obj(need(o, 'set', 'status'), 'status.set');
  const w = 'status.set';
  const chainId = dec(s, 'chainId', w);
  if (chainId > BigInt(Number.MAX_SAFE_INTEGER)) throw new Shape('status.set.chainId: too large');
  const addresses = Object.fromEntries(ADDRESSES.map((k) => [k, addr(s, k, w)])) as Record<(typeof ADDRESSES)[number], Address>;
  const published = obj(need(o, 'published', 'status'), 'status.published');
  const reporters = arr(published, 'reporters', 'status.published').map((r, i) => addressOf(r, `status.published.reporters[${i}]`));
  return {
    set: {
      chainId: Number(chainId),
      entryId: dec(s, 'entryId', w),
      commit: commitOf(s, w),
      coinDecimals: int(s, 'coinDecimals', w, 0, 255),
      readAt: blockRef(need(s, 'readAt', w), 'status.set.readAt'),
      ...addresses,
    },
    reporters,
  };
}

/**
 * The fields where the courier's set and this program's differ, by name: the chain, the entry, the commit and every
 * contract, and the signpost the program read it from. Empty where they agree.
 */
export function setDifferences(courier: CourierSet, ours: BettingSet, signpost: Address): string[] {
  const out: string[] = [];
  if (courier.chainId !== ours.chainId) out.push('chainId');
  if (courier.entryId !== ours.entry) out.push('entryId');
  if (courier.commit.toLowerCase() !== ours.commit.toLowerCase()) out.push('commit');
  if (courier.coinDecimals !== ours.coinDecimals) out.push('coinDecimals');
  if (courier.signpost !== getAddress(signpost)) out.push('signpost');
  for (const k of ['core', 'markets', 'positions', 'matching', 'moneyline', 'spread', 'total', 'relay', 'coin', 'games', 'timelock'] as const) {
    if (courier[k] !== ours[k]) out.push(k);
  }
  return out;
}
