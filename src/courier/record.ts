/**
 * An order's record as the courier serves it (its API reference, parts 3 and 3a), read whole: every key this client
 * reads, of its type, and every state, end, turn, verdict and Cross state from the contract's lists. An order's ten
 * fields, and whether they are an order's, are read here; whether they are the order this client posted or asked for
 * is the client's to say.
 */

import type { OspexOrder } from '@ospex/rules';
import { getAddress, type Hex } from 'viem';

import { VERDICTS, type CourierCode } from './codes.js';
import { addr, blockRef, clip, dec, hash, int, need, obj, oneOf, Shape, str } from './read.js';

export const REST_STATES = ['resting', 'stopped', 'expired', 'filled', 'cancelled'] as const;
export const ENDS = ['stopped', 'expired', 'filled', 'cancelled'] as const;
export const BET_STATES = ['queued', 'refused', 'lapsed', 'stopped', 'unknown', 'sent', 'pending', 'confirmed', 'reverted', 'expired unmined', 'replaced', 'not sent'] as const;
export const TURNS = ['waiting', 'checking', 'sending'] as const;
export const CROSS_STATES = ['queued', 'unknown', 'sent', 'pending', 'confirmed', 'reverted', 'expired unmined', 'replaced', 'not sent'] as const;

export type RestState = (typeof REST_STATES)[number];
export type BetState = (typeof BET_STATES)[number];
export type End = (typeof ENDS)[number];

/** What a bet's record adds: its turn while it waits, its verdict, and its Cross's state and transaction. */
export interface BetPart {
  turn: (typeof TURNS)[number] | null;
  verdict: CourierCode | null;
  cross: { state: (typeof CROSS_STATES)[number]; txHash: Hex | null } | null;
}

export interface OrderRecord {
  orderHash: Hex;
  role: 'rest' | 'take';
  state: RestState | BetState;
  recordNumber: number;
  /** When the courier recorded it, as the courier wrote it. */
  receivedAt: string;
  receivedBlock: { number: bigint; hash: Hex };
  /** The chain's time the order was taken at. */
  chainTime: bigint;
  order: OspexOrder;
  signature: Hex;
  marketKey: Hex;
  ended: End | null;
  endedAt: string | null;
  endedBlock: { number: bigint; hash: Hex } | null;
  /** A bet's part; null for a quote. */
  bet: BetPart | null;
}

/** A signature as the courier serves one: 65 bytes. */
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

/** The ten fields as the wire writes them: the uint256 numbers as decimal strings, the others as JSON numbers. */
export function orderToWire(order: OspexOrder): Record<string, string | number> {
  return {
    account: getAddress(order.account),
    gameId: order.gameId.toString(),
    scorer: getAddress(order.scorer),
    lineTicks: order.lineTicks,
    positionType: order.positionType,
    oddsTick: order.oddsTick,
    riskAmount: order.riskAmount.toString(),
    nonce: order.nonce.toString(),
    expiry: order.expiry.toString(),
    minFill: order.minFill.toString(),
  };
}

/** The ten fields read from the wire, each of its type and range. */
export function readOrder(value: unknown, where: string): OspexOrder {
  const o = obj(value, where);
  const positionType = int(o, 'positionType', where, 0, 1);
  return {
    account: addr(o, 'account', where),
    gameId: dec(o, 'gameId', where),
    scorer: addr(o, 'scorer', where),
    lineTicks: int(o, 'lineTicks', where, -2_147_483_648, 2_147_483_647),
    positionType: positionType as 0 | 1,
    oddsTick: int(o, 'oddsTick', where, 0, 65_535),
    riskAmount: dec(o, 'riskAmount', where),
    nonce: dec(o, 'nonce', where),
    expiry: dec(o, 'expiry', where),
    minFill: dec(o, 'minFill', where),
  };
}

/** Whether two orders hold the same ten values. */
export function sameOrder(a: OspexOrder, b: OspexOrder): boolean {
  return (
    getAddress(a.account) === getAddress(b.account) &&
    a.gameId === b.gameId &&
    getAddress(a.scorer) === getAddress(b.scorer) &&
    a.lineTicks === b.lineTicks &&
    a.positionType === b.positionType &&
    a.oddsTick === b.oddsTick &&
    a.riskAmount === b.riskAmount &&
    a.nonce === b.nonce &&
    a.expiry === b.expiry &&
    a.minFill === b.minFill
  );
}

function nullable<T>(o: Record<string, unknown>, key: string, where: string, read: (v: unknown, w: string) => T): T | null {
  const v = need(o, key, where);
  return v === null ? null : read(v, `${where}.${key}`);
}

function betPart(o: Record<string, unknown>, state: BetState): BetPart {
  const where = 'record';
  // The turn: present while the bet is queued, and only then.
  const hasTurn = Object.prototype.hasOwnProperty.call(o, 'turn');
  if (hasTurn !== (state === 'queued')) throw new Shape(`record.turn: ${hasTurn ? 'present on a bet not queued' : 'absent on a queued bet'}`);
  const turn = hasTurn ? oneOf(o, 'turn', where, TURNS) : null;
  let verdict: CourierCode | null = null;
  if (Object.prototype.hasOwnProperty.call(o, 'verdict')) {
    const v = obj(o.verdict, 'record.verdict');
    const code = need(v, 'code', 'record.verdict');
    if (typeof code !== 'string' || !VERDICTS.has(code as CourierCode)) throw new Shape(`record.verdict.code: a value this client does not know, ${clip(code)}`);
    verdict = code as CourierCode;
  }
  // A bet's record always holds its Cross, or null where none is ready.
  const crossValue = need(o, 'cross', where);
  let cross: BetPart['cross'] = null;
  if (crossValue !== null) {
    const c = obj(crossValue, 'record.cross');
    const tx = Object.prototype.hasOwnProperty.call(c, 'txHash') ? hash(c, 'txHash', 'record.cross') : null;
    cross = { state: oneOf(c, 'state', 'record.cross', CROSS_STATES), txHash: tx };
  }
  return { turn, verdict, cross };
}

/** A record read whole, or the detail of what in it this client cannot read. */
export function readRecord(value: unknown): OrderRecord {
  const where = 'record';
  const o = obj(value, where);
  const role = oneOf(o, 'role', where, ['rest', 'take'] as const);
  const ended = (() => {
    const v = need(o, 'ended', where);
    return v === null ? null : oneOf(o, 'ended', where, ENDS);
  })();
  let state: RestState | BetState;
  if (role === 'rest') {
    state = oneOf(o, 'state', where, REST_STATES);
    // A quote's state is its first end, or resting while it has none.
    if (state !== (ended ?? 'resting')) throw new Shape(`record.state: ${clip(state)} with ended ${clip(ended)}`);
  } else {
    state = oneOf(o, 'state', where, BET_STATES);
  }
  const signature = str(o, 'signature', where);
  if (!SIGNATURE.test(signature)) throw new Shape('record.signature: not 65 bytes');
  const endedAt = need(o, 'endedAt', where);
  if (endedAt !== null && typeof endedAt !== 'string') throw new Shape('record.endedAt: not a string or null');
  return {
    orderHash: hash(o, 'orderHash', where),
    role,
    state,
    recordNumber: int(o, 'recordNumber', where, 0),
    receivedAt: str(o, 'receivedAt', where),
    receivedBlock: blockRef(need(o, 'receivedBlock', where), 'record.receivedBlock'),
    chainTime: dec(o, 'chainTime', where),
    order: readOrder(need(o, 'order', where), 'record.order'),
    signature: signature.toLowerCase() as Hex,
    marketKey: hash(o, 'marketKey', where),
    ended,
    endedAt,
    endedBlock: nullable(o, 'endedBlock', where, blockRef),
    bet: role === 'take' ? betPart(o, state as BetState) : null,
  };
}

/** The record of a hash stopped ahead of its order: the stop, and when, and nothing of the order. */
export interface StoppedAhead {
  orderHash: Hex;
  stoppedAt: string;
}

export function isStoppedAhead(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as Record<string, unknown>).state === 'stopped ahead';
}

export function readStoppedAhead(value: unknown): StoppedAhead {
  const o = obj(value, 'record');
  return { orderHash: hash(o, 'orderHash', 'record'), stoppedAt: str(o, 'stoppedAt', 'record') };
}
