/**
 * The node: JSON-RPC over HTTP, one request or one batch a call, and nothing
 * more. No retry, no redirect, no fallback. The caller sets the timeout and the
 * largest batch; this module invents neither. Every failure is a short detail
 * that names what failed and never the node's URL: an error thrown by `fetch`
 * is dropped whole, since its message can carry the URL. So is the message of
 * an error the node answers with: a node can write anything there, its own URL
 * included. Of that error the answer keeps its code, its hex data, and whether
 * it is a contract's refusal.
 */

import type { Hex } from 'viem';
import type { Url } from '../settings/index.js';

export interface RpcRequest {
  method: string;
  params: readonly unknown[];
}

export interface RpcError {
  code: number | null;
  /** Whether the error is a contract's refusal: JSON-RPC code 3, or a message that begins "execution reverted". */
  reverted: boolean;
  /** The revert data where the node gives it as hex; else null. */
  data: Hex | null;
}

/** One request's answer: its result, or the node's error for it. */
export type RpcAnswer = { kind: 'result'; result: unknown } | { kind: 'error'; error: RpcError };

/** What an exchange gave: the answers, or why there are none. */
export type Exchange<T> = { kind: 'answered'; value: T } | { kind: 'failed'; detail: string };

export interface NodeOptions {
  url: Url;
  /** Each HTTP request's timeout, in milliseconds. */
  timeoutMs: number;
  /** The most requests one HTTP request carries; a longer batch is sent in parts. */
  batchSize: number;
  fetch?: typeof fetch;
}

const HEX_DATA = /^0x([0-9a-fA-F]{2})*$/;

function record(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function errorOf(v: unknown): RpcError {
  const e = record(v);
  const code = e !== null && typeof e.code === 'number' && Number.isInteger(e.code) ? e.code : null;
  // The message decides one thing, read here, and goes no further.
  const reverted = code === 3 || (e !== null && typeof e.message === 'string' && e.message.startsWith('execution reverted'));
  const data = e !== null && typeof e.data === 'string' && HEX_DATA.test(e.data) ? (e.data.toLowerCase() as Hex) : null;
  return { code, reverted, data };
}

/** One answer object: its id, and its result or error. Null when it is not a JSON-RPC answer. */
function answerOf(v: unknown): { id: unknown; answer: RpcAnswer } | null {
  const a = record(v);
  if (a === null || a.jsonrpc !== '2.0' || !('id' in a)) return null;
  if (a.error !== undefined && a.error !== null) return { id: a.id, answer: { kind: 'error', error: errorOf(a.error) } };
  if (!('result' in a)) return null;
  return { id: a.id, answer: { kind: 'result', result: a.result } };
}

export class ChainNode {
  readonly #url: Url;
  readonly #timeoutMs: number;
  readonly #batchSize: number;
  readonly #fetch: typeof fetch;
  #nextId = 1;

  constructor(options: NodeOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) throw new Error('chain: timeoutMs must be a whole number above zero');
    if (!Number.isSafeInteger(options.batchSize) || options.batchSize <= 0) throw new Error('chain: batchSize must be a whole number above zero');
    this.#url = options.url;
    this.#timeoutMs = options.timeoutMs;
    this.#batchSize = options.batchSize;
    this.#fetch = options.fetch ?? fetch;
  }

  /** One HTTP POST of `body`: its parsed JSON, or why not. */
  async #post(body: string): Promise<Exchange<unknown>> {
    let res: Response;
    try {
      res = await this.#fetch(this.#url.reveal(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (err) {
      // The error can name the URL: only its kind is kept.
      const name = err instanceof Error ? err.name : '';
      return { kind: 'failed', detail: name === 'TimeoutError' || name === 'AbortError' ? 'the node did not answer in time' : 'no answer from the node' };
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      return { kind: 'failed', detail: 'the node\'s answer was cut off' };
    }
    if (res.status !== 200) return { kind: 'failed', detail: `the node answered HTTP ${res.status}` };
    try {
      return { kind: 'answered', value: JSON.parse(text) as unknown };
    } catch {
      return { kind: 'failed', detail: 'the node\'s answer is not JSON' };
    }
  }

  /** One request, sent alone. */
  async one(request: RpcRequest): Promise<Exchange<RpcAnswer>> {
    const id = this.#nextId++;
    const sent = await this.#post(JSON.stringify({ jsonrpc: '2.0', id, method: request.method, params: request.params }));
    if (sent.kind === 'failed') return sent;
    const a = answerOf(sent.value);
    if (a === null) return { kind: 'failed', detail: `${request.method}: the answer is not a JSON-RPC answer` };
    if (a.id !== id) return { kind: 'failed', detail: `${request.method}: the answer is for another request` };
    return { kind: 'answered', value: a.answer };
  }

  /**
   * Requests that do not depend on each other, in batches. The answers come back in the order asked, matched by id:
   * a batch answered with an id missing, twice, or not asked is failed whole, never a shorter list.
   */
  async batch(requests: readonly RpcRequest[]): Promise<Exchange<RpcAnswer[]>> {
    const out: RpcAnswer[] = [];
    for (let start = 0; start < requests.length; start += this.#batchSize) {
      const part = requests.slice(start, start + this.#batchSize);
      const ids = part.map(() => this.#nextId++);
      const sent = await this.#post(JSON.stringify(part.map((r, i) => ({ jsonrpc: '2.0', id: ids[i], method: r.method, params: r.params }))));
      if (sent.kind === 'failed') return sent;
      if (!Array.isArray(sent.value)) return { kind: 'failed', detail: 'the node answered a batch with one object' };
      const byId = new Map<unknown, RpcAnswer>();
      for (const item of sent.value) {
        const a = answerOf(item);
        if (a === null) return { kind: 'failed', detail: 'a batch answer is not a JSON-RPC answer' };
        if (!ids.includes(a.id as number)) return { kind: 'failed', detail: 'a batch answer is for a request not asked' };
        if (byId.has(a.id)) return { kind: 'failed', detail: 'a batch answer came twice for one request' };
        byId.set(a.id, a.answer);
      }
      for (let i = 0; i < part.length; i++) {
        const a = byId.get(ids[i]);
        if (a === undefined) return { kind: 'failed', detail: `the batch has no answer for ${(part[i] as RpcRequest).method}` };
        out.push(a);
      }
    }
    return { kind: 'answered', value: out };
  }
}
