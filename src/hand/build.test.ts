import { getAddress, keccak256, toBytes, type Address } from 'viem';
import { describe, expect, it } from 'vitest';

import type { BettingSet } from '../chain/index.js';
import { buildCancelAll, cancelAllInput } from './build.js';

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const ACCOUNT = addr(0xa1);
const MATCHING = addr(4);
const SET = { chainId: 137, matching: MATCHING } as const satisfies Pick<BettingSet, 'chainId' | 'matching'>;

describe('the one cancelAll', () => {
  it('is cancelAll(account) to the matching contract, on the set chain, with no value, at the facts given', () => {
    const facts = { nonce: 9, gas: 61_000n, maxFeePerGas: 3n, maxPriorityFeePerGas: 1n };
    expect(buildCancelAll(SET, ACCOUNT, facts)).toEqual({ type: 'eip1559', chainId: 137, to: MATCHING, data: cancelAllInput(ACCOUNT), value: 0n, ...facts });
  });

  it('its input is the selector of cancelAll(address) and the account, padded', () => {
    const selector = keccak256(toBytes('cancelAll(address)')).slice(0, 10);
    expect(cancelAllInput(ACCOUNT)).toBe(`${selector}${ACCOUNT.slice(2).toLowerCase().padStart(64, '0')}`);
  });
});
