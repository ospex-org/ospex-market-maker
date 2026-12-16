import { getAddress, type Address, type Hex } from 'viem';

import type { BettingSet, ChainNode, RpcAnswer } from '../chain/index.js';
import { quantity } from '../chain/calls.js';
import { cancelAllInput, type SendFacts } from './build.js';
import { readHoldCut, type HandTransport } from './cancel-held.js';

/** The base fee's share of the most a transaction pays per gas, as the client library's default: 12 tenths of the latest block's base fee, with the tip on top. */
const BASE_FEE_TENTHS = 12n;

/** Tenths. */
const TENTHS = 10n;

/** An answer's result where it is one; else what failed, named. */
function resultOf(answer: RpcAnswer | undefined, what: string): { kind: 'result'; result: unknown } | { kind: 'failed'; detail: string } {
  if (answer === undefined) return { kind: 'failed', detail: `${what}: no answer` };
  if (answer.kind === 'error') return { kind: 'failed', detail: `${what}: the node refused it (code ${answer.error.code ?? 'none'}${answer.error.reverted ? ', reverted' : ''})` };
  return answer;
}

/** A whole number from a result, or what failed, named. */
function wholeOf(answer: RpcAnswer | undefined, what: string): bigint | string {
  const r = resultOf(answer, what);
  if (r.kind === 'failed') return r.detail;
  const v = quantity(r.result);
  return v === null ? `${what}: not a quantity` : v;
}

/** The latest block's base fee, or what failed, named. */
function baseFeeOf(answer: RpcAnswer | undefined): bigint | string {
  const r = resultOf(answer, 'eth_getBlockByNumber');
  if (r.kind === 'failed') return r.detail;
  const block = r.result;
  if (typeof block !== 'object' || block === null || !('baseFeePerGas' in block)) return 'eth_getBlockByNumber: the latest block has no base fee';
  const fee = quantity(block.baseFeePerGas);
  return fee === null ? 'eth_getBlockByNumber: the base fee is not a quantity' : fee;
}

/**
 * The hand step's transport on a node: the hold's cut by the read phase's own reads; the account's next count, the
 * call's gas and the fees, in one batch; and one `eth_sendRawTransaction` per broadcast, with no retry. An error the node answers
 * is a refusal; an exchange that does not finish is unknown, since the node may have taken it.
 */
export function chainTransport(node: ChainNode, set: BettingSet, account: Address): HandTransport {
  const from = getAddress(account);
  return {
    readHold: (txHash) => readHoldCut(node, set, from, txHash),
    async sendFacts(who) {
      const answered = await node.batch([
        { method: 'eth_getTransactionCount', params: [getAddress(who), 'pending'] },
        { method: 'eth_estimateGas', params: [{ from: getAddress(who), to: getAddress(set.matching), data: cancelAllInput(who) }] },
        { method: 'eth_maxPriorityFeePerGas', params: [] },
        { method: 'eth_getBlockByNumber', params: ['latest', false] },
      ]);
      if (answered.kind === 'failed') return { kind: 'incomplete', detail: answered.detail };
      const [count, gasAnswer, tipAnswer, blockAnswer] = answered.value;
      const nonce = wholeOf(count, 'eth_getTransactionCount');
      if (typeof nonce === 'string') return { kind: 'incomplete', detail: nonce };
      const gas = wholeOf(gasAnswer, 'eth_estimateGas');
      if (typeof gas === 'string') return { kind: 'incomplete', detail: gas };
      const tip = wholeOf(tipAnswer, 'eth_maxPriorityFeePerGas');
      if (typeof tip === 'string') return { kind: 'incomplete', detail: tip };
      const base = baseFeeOf(blockAnswer);
      if (typeof base === 'string') return { kind: 'incomplete', detail: base };
      if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) return { kind: 'incomplete', detail: `eth_getTransactionCount: ${nonce} is past a safe whole number` };
      const facts: SendFacts = { nonce: Number(nonce), gas, maxPriorityFeePerGas: tip, maxFeePerGas: (base * BASE_FEE_TENTHS) / TENTHS + tip };
      return { kind: 'facts', facts };
    },
    async broadcast(raw: Hex) {
      const answered = await node.one({ method: 'eth_sendRawTransaction', params: [raw] });
      if (answered.kind === 'failed') return { kind: 'unknown', detail: answered.detail };
      const r = resultOf(answered.value, 'eth_sendRawTransaction');
      return r.kind === 'failed' ? { kind: 'refused', detail: r.detail } : { kind: 'accepted' };
    },
  };
}
