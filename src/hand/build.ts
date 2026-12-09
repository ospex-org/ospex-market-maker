import type { SignTransactionArgs } from '@ospex/sdk';
import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem';

import type { BettingSet } from '../chain/index.js';

/** The one call a hold's operation makes: `cancelAll` of the held account, to the matching contract. */
export const CANCEL_ALL_ABI = parseAbi(['function cancelAll(address account)']);

/** The exact input of `cancelAll(account)`. */
export function cancelAllInput(account: Address): Hex {
  return encodeFunctionData({ abi: CANCEL_ALL_ABI, functionName: 'cancelAll', args: [getAddress(account)] });
}

/** What the node gives for one transaction from the account: its next count, its gas, and its fees. */
export interface SendFacts {
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * The one place a `cancelAll` is built: `cancelAll(account)` to the set's matching contract, on the set's chain, with
 * no value, from the account's next count, at the gas and fees the node gave.
 */
export function buildCancelAll(set: Pick<BettingSet, 'chainId' | 'matching'>, account: Address, facts: SendFacts): SignTransactionArgs {
  return {
    type: 'eip1559',
    chainId: set.chainId,
    to: getAddress(set.matching),
    data: cancelAllInput(account),
    value: 0n,
    nonce: facts.nonce,
    gas: facts.gas,
    maxFeePerGas: facts.maxFeePerGas,
    maxPriorityFeePerGas: facts.maxPriorityFeePerGas,
  };
}
