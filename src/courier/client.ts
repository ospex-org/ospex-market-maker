/**
 * The courier, over HTTP: one request a call, with no retry, no redirect and a timeout the caller sets. Each call
 * returns a typed answer, and no answer is better than what was seen. A record is returned as this order's only when
 * its hash, its role and its ten fields are this order's; a stop's results only when there is exactly one for each
 * hash asked, in the order asked, for the account asked. Any HTTP 5xx, a lost or cut-off answer and a timeout are
 * `unresolved`, never "not recorded" or "not stopped". A code, state or value this client does not know is
 * `unexpected`, with the value cleaned and cut short; it is never mapped to a known answer. A request this client
 * would not send (over a bound of the courier's) is `notSent`: nothing left this process.
 *
 * One narrowing of the interface: it allows an object a key this client does not know, and two objects here refuse
 * one. A stop's result and a hand-off hold exactly the courier's keys, since on them a key's absence is itself the
 * answer: a hand-off under another name must never read as "no hand-off". Any other key there is `unexpected`.
 *
 * No answer carries a body or a transport error's own text, and no detail carries the courier's URL: a value the
 * courier sends can echo it, so each part of the URL is taken out of a detail before the answer is returned.
 */

import { orderHash, type OspexOrder } from '@ospex/rules';
import { getAddress, isAddress, type Address, type Hex } from 'viem';

import type { Url } from '../settings/index.js';
import { readGamePage, readMarketPage, type Cursor, type GamePage, type MarketPage, type Side, type SidePage } from './book.js';
import { BET_ONLY, isCode, ORDER_REFUSALS, STOP_HASH_REFUSALS, STOP_REFUSALS, type CourierCode } from './codes.js';
import { addr, arr, blockRef, clip, hash, isHash, need, obj, oneOf, Shape } from './read.js';
import { isStoppedAhead, orderToWire, readRecord, readStoppedAhead, sameOrder, type OrderRecord } from './record.js';
import { readStatus, type CourierStatus } from './status.js';

/** The courier's bounds this client keeps before it sends (its API reference, "The bounds"). */
export const BOUNDS = {
  orderBodyBytes: 8_192,
  stopBodyBytes: 32_768,
  stopHashes: 100,
  stopOriginals: 16,
  gamePage: 100,
  marketPageSide: 50,
} as const;

export interface CourierOptions {
  url: Url;
  /** Each request's timeout, in milliseconds. */
  timeoutMs: number;
  /** The chain's id and the matching contract: the order's domain, for the record's hash. */
  chainId: number;
  matching: Address;
  fetch?: typeof fetch;
}

export type Unresolved = { kind: 'unresolved'; status: number | null; code: CourierCode | null; detail: string };
export type Unexpected = { kind: 'unexpected'; status: number | null; detail: string };
export type NotSent = { kind: 'notSent'; detail: string };
export type Held = { kind: 'held'; status: 429; budget: 'account' | 'courier' | 'address'; retryAfterSeconds: number | null };

export type PostAnswer =
  | { kind: 'admitted'; status: 201; record: OrderRecord }
  | { kind: 'onRecord'; status: 200; record: OrderRecord }
  | { kind: 'refused'; status: 400 | 409 | 413 | 422; code: CourierCode }
  | Held
  | Unresolved
  | { kind: 'notOurs'; status: 200 | 201; record: OrderRecord; detail: string }
  | Unexpected
  | NotSent;

export interface HandOff {
  txHash: Hex;
  state: 'sent' | 'pending' | 'uncertain';
  bet: Hex;
  /** The block that holds the transaction, once a receipt is seen: its number and its hash. */
  block: { number: bigint; hash: Hex } | null;
}

export type StopResult =
  | { hash: Hex; status: 'stopped' | 'already stopped' | 'stopped ahead'; handOff: HandOff | null }
  | { hash: Hex; status: 'refused'; code: CourierCode };

export type StopAnswer =
  | { kind: 'answered'; status: 200; results: StopResult[] }
  | { kind: 'refused'; status: 400 | 413 | 422; code: CourierCode }
  | Held
  | Unresolved
  | Unexpected
  | NotSent;

/** An order sent with a stop, named by its hash, with its own signature: a stop ahead of a post still on its way. */
export interface SignedOrder {
  orderHash: Hex;
  order: OspexOrder;
  signature: Hex;
}

export type RecordAnswer =
  | { kind: 'record'; status: 200; record: OrderRecord }
  | { kind: 'stoppedAhead'; status: 200; stoppedAt: string }
  | { kind: 'unknown'; status: 404 }
  | Held
  | Unresolved
  | Unexpected
  | NotSent;

export type GameBookAnswer = ({ kind: 'page'; status: 200 } & GamePage) | Held | Unresolved | Unexpected | NotSent;
/** A market's page; where one side was asked, `page` is that side's, with its own cursor and counts. */
export type MarketBookAnswer = ({ kind: 'page'; status: 200; page: SidePage | null } & MarketPage) | Held | Unresolved | Unexpected | NotSent;
export type StatusAnswer = ({ kind: 'status'; status: 200 } & CourierStatus) | Held | Unresolved | Unexpected;

type Exchange = { kind: 'answer'; status: number; body: unknown; json: boolean; retryAfter: number | null } | { kind: 'none'; status: number | null; detail: string };

const HAND_OFF_STATES = ['sent', 'pending', 'uncertain'] as const;
const STOP_STATUSES = ['stopped', 'already stopped', 'stopped ahead', 'refused'] as const;

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

function codeOf(body: unknown): unknown {
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).code : undefined;
}

function unexpected(status: number | null, detail: string): Unexpected {
  return { kind: 'unexpected', status, detail };
}

/** A 5xx: unresolved, whatever its words say, with its code where it is one of the contract's. */
function serverFailed(ex: Extract<Exchange, { kind: 'answer' }>): Unresolved {
  const code = ex.json ? codeOf(ex.body) : undefined;
  return { kind: 'unresolved', status: ex.status, code: isCode(code) ? code : null, detail: `the courier answered HTTP ${ex.status}${code === undefined ? '' : ` with code ${clip(code)}`}` };
}

/** A 429: the address's minute, or a budget, with when to try again. */
function heldOf(ex: Extract<Exchange, { kind: 'answer' }>): Held | Unexpected {
  if (!ex.json) return unexpected(429, 'the answer is not JSON');
  const code = codeOf(ex.body);
  if (code !== 'RATE_LIMIT_EXCEEDED') return unexpected(429, `HTTP 429 with code ${clip(code)}`);
  const o = ex.body as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(o, 'budget')) return { kind: 'held', status: 429, budget: 'address', retryAfterSeconds: ex.retryAfter };
  try {
    const budget = oneOf(o, 'budget', 'held', ['account', 'courier'] as const);
    const after = need(o, 'retryAfterSeconds', 'held');
    if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) throw new Shape('held.retryAfterSeconds: not a whole number of seconds');
    return { kind: 'held', status: 429, budget, retryAfterSeconds: after };
  } catch (err) {
    if (err instanceof Shape) return unexpected(429, err.detail);
    throw err;
  }
}

/**
 * Where a key's absence is itself the answer (a stop with no hand-off, a hand-off with no block), the object holds
 * exactly the contract's keys: a key under another name is never read as the absence of the one it replaced.
 */
function onlyKeys(o: Record<string, unknown>, keys: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Shape(`${where}: a key this client does not know, ${clip(k)}`);
}

function readHandOff(value: unknown, where: string): HandOff {
  const o = obj(value, where);
  onlyKeys(o, ['txHash', 'state', 'bet', 'block'], where);
  const state = oneOf(o, 'state', where, HAND_OFF_STATES);
  let block: HandOff['block'] = null;
  // Absent, the block is null; present, it is read whole, and a malformed one is not absence.
  if (Object.prototype.hasOwnProperty.call(o, 'block')) {
    if (state === 'uncertain') throw new Shape(`${where}.block: present on an uncertain hand-off`);
    block = blockRef(o.block, `${where}.block`);
  }
  return { txHash: hash(o, 'txHash', where), state, bet: hash(o, 'bet', where), block };
}

export class CourierClient {
  readonly #url: Url;
  readonly #timeoutMs: number;
  readonly #chainId: number;
  readonly #matching: Address;
  readonly #fetch: typeof fetch;

  constructor(options: CourierOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) throw new Error('courier: timeoutMs must be a whole number above zero');
    if (!Number.isSafeInteger(options.chainId) || options.chainId <= 0) throw new Error('courier: chainId must be a whole number above zero');
    if (!isAddress(options.matching, { strict: false })) throw new Error('courier: matching must be an address');
    this.#url = options.url;
    this.#timeoutMs = options.timeoutMs;
    this.#chainId = options.chainId;
    this.#matching = getAddress(options.matching);
    this.#fetch = options.fetch ?? fetch;
  }

  /** One request, and its answer read as far as JSON; or why there is none. The error of `fetch` is dropped whole. */
  async #exchange(method: 'GET' | 'POST', path: string, body?: string): Promise<Exchange> {
    const base = this.#url.reveal().replace(/\/+$/, '');
    let res: Response;
    try {
      res = await this.#fetch(`${base}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body }),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      return { kind: 'none', status: null, detail: name === 'TimeoutError' || name === 'AbortError' ? 'the courier did not answer in time' : 'no answer from the courier' };
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      return { kind: 'none', status: res.status, detail: `the courier's answer (HTTP ${res.status}) was cut off` };
    }
    const header = res.headers.get('retry-after');
    const retryAfter = header !== null && /^[0-9]{1,9}$/.test(header) ? Number(header) : null;
    try {
      return { kind: 'answer', status: res.status, body: JSON.parse(text) as unknown, json: true, retryAfter };
    } catch {
      return { kind: 'answer', status: res.status, body: null, json: false, retryAfter };
    }
  }

  /** The rules' hash of an order under this courier's domain, or null for fields the rules refuse. */
  #hashOf(order: OspexOrder): Hex | null {
    try {
      return orderHash(order, this.#chainId, this.#matching).toLowerCase() as Hex;
    } catch {
      return null;
    }
  }

  /**
   * One post of a quote. The record of a 201 or a 200 is held to the order posted: its hash, by the rules, its role,
   * and its ten fields; one that is not this order's is `notOurs`.
   */
  async post(role: 'rest', order: OspexOrder, signature: Hex): Promise<PostAnswer> {
    return this.#hidden(await this.#post(role, order, signature));
  }

  async #post(role: 'rest', order: OspexOrder, signature: Hex): Promise<PostAnswer> {
    const body = JSON.stringify({ role, order: orderToWire(order), signature });
    if (bytes(body) > BOUNDS.orderBodyBytes) return { kind: 'notSent', detail: `the body is ${bytes(body)} bytes, over the courier's ${BOUNDS.orderBodyBytes}` };
    const ex = await this.#exchange('POST', '/v1/orders', body);
    if (ex.kind === 'none') return { kind: 'unresolved', status: ex.status, code: null, detail: ex.detail };
    const s = ex.status;
    if (s >= 500) {
      const code = ex.json ? codeOf(ex.body) : undefined;
      if (isCode(code) && BET_ONLY.has(code)) return unexpected(s, `a bet's code on a quote, ${code}`);
      return serverFailed(ex);
    }
    if (s === 200 || s === 201) {
      if (!ex.json) return { kind: 'unresolved', status: s, code: null, detail: `the courier's answer (HTTP ${s}) is not JSON` };
      return this.#recordOfPost(s, ex.body, order);
    }
    if (s === 429) return heldOf(ex);
    if (!ex.json) return unexpected(s, `HTTP ${s}, and the answer is not JSON`);
    const code = codeOf(ex.body);
    if (s === 400 || s === 409 || s === 413 || s === 422) {
      if (isCode(code) && BET_ONLY.has(code)) return unexpected(s, `a bet's code on a quote, ${code}`);
      if (isCode(code) && ORDER_REFUSALS.get(code) === s) return { kind: 'refused', status: s, code };
    }
    return unexpected(s, `HTTP ${s} with code ${clip(code)}`);
  }

  #recordOfPost(s: 200 | 201, body: unknown, order: OspexOrder): PostAnswer {
    let record: OrderRecord;
    try {
      record = readRecord(body);
    } catch (err) {
      if (err instanceof Shape) return unexpected(s, err.detail);
      throw err;
    }
    const ours = this.#hashOf(order);
    if (ours === null) return unexpected(s, 'the order posted is not one the rules hash, and the courier recorded it');
    if (record.orderHash !== ours) return { kind: 'notOurs', status: s, record, detail: 'the record is for another hash' };
    if (record.role !== 'rest') return { kind: 'notOurs', status: s, record, detail: `the record's role is ${record.role}` };
    if (!sameOrder(record.order, order)) return { kind: 'notOurs', status: s, record, detail: "the record's ten fields are not the order posted" };
    if (s === 201) return record.state === 'resting' ? { kind: 'admitted', status: 201, record } : unexpected(201, `a new record in state ${clip(record.state)}`);
    return { kind: 'onRecord', status: 200, record };
  }

  /**
   * One stop: the account, the hashes in the order signed, the signature, and any originals. Over a bound of the
   * courier's (more than 100 hashes, none, one named twice, more than 16 originals, an original naming no hash of the
   * message or one another names, a body over 32,768 bytes) it is not sent.
   */
  async stop(account: Address, hashes: readonly Hex[], signature: Hex, originals: readonly SignedOrder[] = []): Promise<StopAnswer> {
    return this.#hidden(await this.#stop(account, hashes, signature, originals));
  }

  async #stop(account: Address, hashes: readonly Hex[], signature: Hex, originals: readonly SignedOrder[]): Promise<StopAnswer> {
    if (hashes.length < 1 || hashes.length > BOUNDS.stopHashes) return { kind: 'notSent', detail: `${hashes.length} hashes; a stop names 1 to ${BOUNDS.stopHashes}` };
    const asked = hashes.map((h) => (isHash(h) ? h.toLowerCase() : null));
    if (asked.some((h) => h === null)) return { kind: 'notSent', detail: 'a hash is not 0x and 64 hex characters' };
    if (new Set(asked).size !== asked.length) return { kind: 'notSent', detail: 'a hash is named twice' };
    if (originals.length > BOUNDS.stopOriginals) return { kind: 'notSent', detail: `${originals.length} originals; a stop carries ${BOUNDS.stopOriginals} at most` };
    const named = originals.map((o) => o.orderHash.toLowerCase());
    if (named.some((h) => !asked.includes(h)) || new Set(named).size !== named.length) return { kind: 'notSent', detail: 'an original names no hash of the message, or one another names' };
    const body = JSON.stringify({
      account: getAddress(account),
      orderHashes: hashes,
      signature,
      ...(originals.length === 0 ? {} : { originals: originals.map((o) => ({ orderHash: o.orderHash, order: orderToWire(o.order), signature: o.signature })) }),
    });
    if (bytes(body) > BOUNDS.stopBodyBytes) return { kind: 'notSent', detail: `the body is ${bytes(body)} bytes, over the courier's ${BOUNDS.stopBodyBytes}` };
    const ex = await this.#exchange('POST', '/v1/stops', body);
    if (ex.kind === 'none') return { kind: 'unresolved', status: ex.status, code: null, detail: ex.detail };
    const s = ex.status;
    if (s >= 500) return serverFailed(ex);
    if (s === 429) return heldOf(ex);
    if (!ex.json) return s === 200 ? { kind: 'unresolved', status: 200, code: null, detail: "the courier's answer (HTTP 200) is not JSON" } : unexpected(s, `HTTP ${s}, and the answer is not JSON`);
    if (s === 200) return this.#stopResults(ex.body, getAddress(account), asked as Hex[]);
    const code = codeOf(ex.body);
    if ((s === 400 || s === 413 || s === 422) && isCode(code) && STOP_REFUSALS.get(code) === s) return { kind: 'refused', status: s, code };
    return unexpected(s, `HTTP ${s} with code ${clip(code)}`);
  }

  #stopResults(body: unknown, account: Address, asked: Hex[]): StopAnswer {
    try {
      const o = obj(body, 'stop');
      // Whose results, and for which hashes: anything but exactly one for each hash asked, in its order, is unresolved.
      if (addr(o, 'account', 'stop') !== account) return { kind: 'unresolved', status: 200, code: null, detail: 'the answer is for another account' };
      const raw = arr(o, 'results', 'stop');
      if (raw.length !== asked.length) return { kind: 'unresolved', status: 200, code: null, detail: `${raw.length} results for ${asked.length} hashes` };
      const rows = raw.map((r, i) => obj(r, `stop.results[${i}]`));
      for (let i = 0; i < rows.length; i++) {
        if (hash(rows[i] as Record<string, unknown>, 'orderHash', `stop.results[${i}]`) !== asked[i]) return { kind: 'unresolved', status: 200, code: null, detail: `result ${i} is not for the hash asked there` };
      }
      const results = rows.map((r, i): StopResult => {
        const where = `stop.results[${i}]`;
        const h = asked[i] as Hex;
        const status = oneOf(r, 'status', where, STOP_STATUSES);
        if (status === 'refused') {
          const code = need(r, 'code', where);
          if (!isCode(code) || !STOP_HASH_REFUSALS.has(code)) throw new Shape(`${where}.code: a value this client does not know here, ${clip(code)}`);
          return { hash: h, status, code };
        }
        onlyKeys(r, ['orderHash', 'status', 'handOff'], where);
        return { hash: h, status, handOff: Object.prototype.hasOwnProperty.call(r, 'handOff') ? readHandOff(r.handOff, `${where}.handOff`) : null };
      });
      return { kind: 'answered', status: 200, results };
    } catch (err) {
      if (err instanceof Shape) return unexpected(200, err.detail);
      throw err;
    }
  }

  /**
   * The record of one order, held to the hash asked; its ten fields must hash to it. A hash stopped ahead of its order
   * is `stoppedAhead`; the courier's 404 `UNKNOWN_ORDER` is `unknown`, which resolves nothing about another courier.
   */
  async record(orderHashAsked: Hex): Promise<RecordAnswer> {
    return this.#hidden(await this.#record(orderHashAsked));
  }

  async #record(orderHashAsked: Hex): Promise<RecordAnswer> {
    if (!isHash(orderHashAsked)) return { kind: 'notSent', detail: 'not 0x and 64 hex characters' };
    const asked = orderHashAsked.toLowerCase() as Hex;
    const ex = await this.#exchange('GET', `/v1/orders/${asked}`);
    if (ex.kind === 'none') return { kind: 'unresolved', status: ex.status, code: null, detail: ex.detail };
    const s = ex.status;
    if (s >= 500) return serverFailed(ex);
    if (s === 429) return heldOf(ex);
    if (!ex.json) return s === 200 ? { kind: 'unresolved', status: 200, code: null, detail: "the courier's answer (HTTP 200) is not JSON" } : unexpected(s, `HTTP ${s}, and the answer is not JSON`);
    if (s === 404) return codeOf(ex.body) === 'UNKNOWN_ORDER' ? { kind: 'unknown', status: 404 } : unexpected(404, `HTTP 404 with code ${clip(codeOf(ex.body))}`);
    if (s !== 200) return unexpected(s, `HTTP ${s} with code ${clip(codeOf(ex.body))}`);
    try {
      if (isStoppedAhead(ex.body)) {
        const ahead = readStoppedAhead(ex.body);
        return ahead.orderHash === asked ? { kind: 'stoppedAhead', status: 200, stoppedAt: ahead.stoppedAt } : unexpected(200, 'the answer is for another hash');
      }
      const record = readRecord(ex.body);
      if (record.orderHash !== asked) return unexpected(200, 'the record is for another hash');
      const theirs = this.#hashOf(record.order);
      if (theirs === null) return unexpected(200, "the record's ten fields are not an order the rules hash");
      if (theirs !== asked) return unexpected(200, "the record's ten fields do not hash to its hash");
      return { kind: 'record', status: 200, record };
    } catch (err) {
      if (err instanceof Shape) return unexpected(200, err.detail);
      throw err;
    }
  }

  /** A game's page of markets that hold a live quote, from after the market given. */
  async bookGame(gameId: bigint, after: { scorer: Address; lineTicks: number } | null = null, limit: number = BOUNDS.gamePage): Promise<GameBookAnswer> {
    return this.#hidden(await this.#bookGame(gameId, after, limit));
  }

  async #bookGame(gameId: bigint, after: { scorer: Address; lineTicks: number } | null, limit: number): Promise<GameBookAnswer> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > BOUNDS.gamePage) return { kind: 'notSent', detail: `limit ${limit}; a game's page is 1 to ${BOUNDS.gamePage}` };
    const query = new URLSearchParams({ gameId: gameId.toString() });
    if (after !== null) query.set('after', `${getAddress(after.scorer)}:${after.lineTicks}`);
    query.set('limit', String(limit));
    const ex = await this.#exchange('GET', `/v1/book?${query.toString()}`);
    return this.#read(ex, (body) => ({ kind: 'page', status: 200, ...readGamePage(body, { gameId, limit }) }));
  }

  /** One market's quotes, a page a side: both sides, or the side asked, from after its cursor. */
  async bookMarket(gameId: bigint, scorer: Address, lineTicks: number, side: Side | null, after: Cursor | null = null, limit: number = BOUNDS.marketPageSide): Promise<MarketBookAnswer> {
    return this.#hidden(await this.#bookMarket(gameId, scorer, lineTicks, side, after, limit));
  }

  async #bookMarket(gameId: bigint, scorer: Address, lineTicks: number, side: Side | null, after: Cursor | null, limit: number): Promise<MarketBookAnswer> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > BOUNDS.marketPageSide) return { kind: 'notSent', detail: `limit ${limit}; a market's page is 1 to ${BOUNDS.marketPageSide} a side` };
    if (after !== null && side === null) return { kind: 'notSent', detail: 'a cursor goes with one side' };
    const query = new URLSearchParams({ gameId: gameId.toString(), scorer: getAddress(scorer), lineTicks: String(lineTicks) });
    if (side !== null) query.set('side', side);
    if (after !== null) query.set('after', `${after.oddsTick}:${after.recordNumber}`);
    query.set('limit', String(limit));
    const ex = await this.#exchange('GET', `/v1/book?${query.toString()}`);
    return this.#read(ex, (body) => {
      const page = readMarketPage(body, { gameId, scorer, lineTicks, side, limit });
      return { kind: 'page', status: 200, ...page, page: side === null ? null : (page.sides[side] ?? null) };
    });
  }

  /** The courier's set and its published reporters. */
  async status(): Promise<StatusAnswer> {
    return this.#hidden(await this.#status());
  }

  async #status(): Promise<StatusAnswer> {
    const ex = await this.#exchange('GET', '/v1/status');
    return this.#read(ex, (body) => ({ kind: 'status', status: 200, ...readStatus(body) }));
  }

  /** An answer whose detail has this courier's URL taken out: a value the courier sent can echo it. */
  #hidden<T extends object>(answer: T): T {
    return 'detail' in answer && typeof answer.detail === 'string' ? { ...answer, detail: this.#url.hide(answer.detail) } : answer;
  }

  /** A read's answer: a 200 read whole by `read`, or what else came. */
  #read<T>(ex: Exchange, read: (body: unknown) => T): T | Held | Unresolved | Unexpected {
    if (ex.kind === 'none') return { kind: 'unresolved', status: ex.status, code: null, detail: ex.detail };
    if (ex.status >= 500) return serverFailed(ex);
    if (ex.status === 429) return heldOf(ex);
    if (!ex.json) return ex.status === 200 ? { kind: 'unresolved', status: 200, code: null, detail: "the courier's answer (HTTP 200) is not JSON" } : unexpected(ex.status, `HTTP ${ex.status}, and the answer is not JSON`);
    if (ex.status !== 200) return unexpected(ex.status, `HTTP ${ex.status} with code ${clip(codeOf(ex.body))}`);
    try {
      return read(ex.body);
    } catch (err) {
      if (err instanceof Shape) return unexpected(200, err.detail);
      throw err;
    }
  }
}
