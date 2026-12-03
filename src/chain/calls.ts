/**
 * The pieces every read is built from: a block named by its hash, a view call
 * at that hash and its decoding, a header and its checks. A call's answer is a
 * value, the contract's refusal with its data, or a failure that names the
 * function and never the node.
 */

import { decodeFunctionResult, encodeFunctionData, type Abi, type Address, type Hex } from 'viem';
import type { ChainNode, RpcAnswer, RpcRequest } from './node.js';

/** A block as the reads name it: its number, its hash, its parent's hash and its time. */
export interface BlockRef {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
}

export type Decoded<T> = { kind: 'value'; value: T } | { kind: 'reverted'; data: Hex } | { kind: 'failed'; detail: string };

export interface Call<T> {
  /** What is asked, for a failure's detail: the function or the method. */
  what: string;
  request: RpcRequest;
  decode(answer: RpcAnswer): Decoded<T>;
}

const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const DATA = /^0x([0-9a-fA-F]{2})*$/;

export function quantity(v: unknown): bigint | null {
  return typeof v === 'string' && QUANTITY.test(v) ? BigInt(v) : null;
}

export function hash32(v: unknown): Hex | null {
  return typeof v === 'string' && HASH.test(v) ? (v.toLowerCase() as Hex) : null;
}

export function hexData(v: unknown): Hex | null {
  return typeof v === 'string' && DATA.test(v) ? (v.toLowerCase() as Hex) : null;
}

/** A header from eth_getBlockBy*: null where any of its four fields is missing or malformed. */
export function parseHeader(v: unknown): BlockRef | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const b = v as Record<string, unknown>;
  const number = quantity(b.number);
  const hash = hash32(b.hash);
  const parentHash = hash32(b.parentHash);
  const timestamp = quantity(b.timestamp);
  if (number === null || hash === null || parentHash === null || timestamp === null) return null;
  return { number, hash, parentHash, timestamp };
}

/** The block parameter of a read at a block: its hash, required on the node's canonical chain (EIP-1898). */
export function atHash(block: { hash: Hex }): { blockHash: Hex; requireCanonical: true } {
  return { blockHash: block.hash, requireCanonical: true };
}

/** Whether a node's error is a contract's refusal: JSON-RPC code 3, or the "execution reverted" message. */
function isRevert(error: { code: number | null; message: string }): boolean {
  return error.code === 3 || error.message.startsWith('execution reverted');
}

/** A view function at a block named by its hash. `what` names it in a failure's detail: the function, unless given. */
export function viewAt<T>(abi: Abi, to: Address, functionName: string, args: readonly unknown[], at: { hash: Hex }, what: string = functionName): Call<T> {
  const data = encodeFunctionData({ abi, functionName, args } as never);
  return {
    what,
    request: { method: 'eth_call', params: [{ to, data }, atHash(at)] },
    decode(answer) {
      if (answer.kind === 'error') {
        if (isRevert(answer.error)) return { kind: 'reverted', data: answer.error.data ?? '0x' };
        return { kind: 'failed', detail: `${what}: the node refused the call${answer.error.code === null ? '' : ` (code ${answer.error.code})`}` };
      }
      const out = hexData(answer.result);
      if (out === null) return { kind: 'failed', detail: `${what}: the answer is not hex data` };
      try {
        return { kind: 'value', value: decodeFunctionResult({ abi, functionName, data: out } as never) as T };
      } catch {
        return { kind: 'failed', detail: `${what}: the answer does not decode` };
      }
    },
  };
}

/** eth_getCode at a block named by its hash. */
export function codeAt(account: Address, at: { hash: Hex }): Call<Hex> {
  return {
    what: 'eth_getCode',
    request: { method: 'eth_getCode', params: [account, atHash(at)] },
    decode(answer) {
      if (answer.kind === 'error') return { kind: 'failed', detail: `eth_getCode: the node refused${answer.error.code === null ? '' : ` (code ${answer.error.code})`}` };
      const code = hexData(answer.result);
      return code === null ? { kind: 'failed', detail: 'eth_getCode: the answer is not hex data' } : { kind: 'value', value: code };
    },
  };
}

/** A header by its hash. The header returned must carry the hash asked for. */
export function headerByHash(hash: Hex): Call<BlockRef | null> {
  return {
    what: 'eth_getBlockByHash',
    request: { method: 'eth_getBlockByHash', params: [hash, false] },
    decode(answer) {
      if (answer.kind === 'error') return { kind: 'failed', detail: `eth_getBlockByHash: the node refused${answer.error.code === null ? '' : ` (code ${answer.error.code})`}` };
      if (answer.result === null) return { kind: 'value', value: null };
      const header = parseHeader(answer.result);
      if (header === null) return { kind: 'failed', detail: 'eth_getBlockByHash: the header is malformed' };
      if (header.hash !== hash.toLowerCase()) return { kind: 'failed', detail: `eth_getBlockByHash: asked for ${hash.toLowerCase()} and answered ${header.hash}` };
      return { kind: 'value', value: header };
    },
  };
}

/** A header by number or tag. Null where the node has none. */
export function headerByNumber(tag: bigint | 'latest' | 'finalized'): Call<BlockRef | null> {
  const param = typeof tag === 'bigint' ? `0x${tag.toString(16)}` : tag;
  return {
    what: `eth_getBlockByNumber(${String(tag)})`,
    request: { method: 'eth_getBlockByNumber', params: [param, false] },
    decode(answer) {
      if (answer.kind === 'error') return { kind: 'failed', detail: `eth_getBlockByNumber(${String(tag)}): the node refused${answer.error.code === null ? '' : ` (code ${answer.error.code})`}` };
      if (answer.result === null) return { kind: 'value', value: null };
      const header = parseHeader(answer.result);
      if (header === null) return { kind: 'failed', detail: `eth_getBlockByNumber(${String(tag)}): the header is malformed` };
      if (typeof tag === 'bigint' && header.number !== tag) return { kind: 'failed', detail: `eth_getBlockByNumber(${tag}): answered block ${header.number}` };
      return { kind: 'value', value: header };
    },
  };
}

export type Run<T> = { kind: 'ran'; value: T } | { kind: 'failed'; detail: string };

/** Sends calls as one batch and decodes each. The whole fails where the exchange fails. */
export async function run(node: ChainNode, calls: readonly Call<unknown>[]): Promise<Run<Decoded<unknown>[]>> {
  if (calls.length === 0) return { kind: 'ran', value: [] };
  const answered = await node.batch(calls.map((c) => c.request));
  if (answered.kind === 'failed') return answered;
  return { kind: 'ran', value: calls.map((c, i) => c.decode(answered.value[i] as RpcAnswer)) };
}

/** Every call's value, or the first that is not one, named. */
export async function values(node: ChainNode, calls: readonly Call<unknown>[]): Promise<Run<unknown[]>> {
  const r = await run(node, calls);
  if (r.kind === 'failed') return r;
  const out: unknown[] = [];
  for (const [i, d] of r.value.entries()) {
    if (d.kind === 'failed') return { kind: 'failed', detail: d.detail };
    if (d.kind === 'reverted') return { kind: 'failed', detail: `${(calls[i] as Call<unknown>).what}: reverted (${d.data.slice(0, 10)})` };
    out.push(d.value);
  }
  return { kind: 'ran', value: out };
}
