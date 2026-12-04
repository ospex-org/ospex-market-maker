/**
 * The reading of the courier's JSON: each value this client uses is required, by name, of its type; a key it does not
 * use is let be. A value of the wrong type, or one outside the contract's list, stops the read with a short detail
 * that names where it was and, for a value outside a list, the value itself, cleaned and cut short. No detail carries
 * a body or an address of the courier's.
 */

import { getAddress, isAddress, type Address, type Hex } from 'viem';

export class Shape extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const UINT256_MAX = 2n ** 256n - 1n;

/** A value from the courier, cleaned for a detail: letters, digits and a few marks, at most 40 characters. */
export function clip(value: unknown): string {
  if (typeof value !== 'string') return value === null ? 'null' : typeof value;
  const clean = value.replace(/[^A-Za-z0-9 _.:-]/g, '?');
  return JSON.stringify(clean.length > 40 ? `${clean.slice(0, 40)}…` : clean);
}

export function isHash(value: unknown): value is Hex {
  return typeof value === 'string' && HASH.test(value);
}

export function obj(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Shape(`${where}: not an object`);
  return value as Record<string, unknown>;
}

export function need(o: Record<string, unknown>, key: string, where: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(o, key)) throw new Shape(`${where}: no ${key}`);
  return o[key];
}

export function str(o: Record<string, unknown>, key: string, where: string): string {
  const v = need(o, key, where);
  if (typeof v !== 'string') throw new Shape(`${where}.${key}: not a string`);
  return v;
}

export function hash(o: Record<string, unknown>, key: string, where: string): Hex {
  const v = need(o, key, where);
  if (!isHash(v)) throw new Shape(`${where}.${key}: not a 32-byte hash`);
  return v.toLowerCase() as Hex;
}

/** A decimal string of a whole number within 256 bits, read without loss. */
export function dec(o: Record<string, unknown>, key: string, where: string): bigint {
  const v = need(o, key, where);
  if (typeof v !== 'string' || !DECIMAL.test(v)) throw new Shape(`${where}.${key}: not a decimal string`);
  const n = BigInt(v);
  if (n > UINT256_MAX) throw new Shape(`${where}.${key}: above 256 bits`);
  return n;
}

export function int(o: Record<string, unknown>, key: string, where: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number {
  const v = need(o, key, where);
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw new Shape(`${where}.${key}: not a whole number from ${min} to ${max}`);
  return v;
}

export function bool(o: Record<string, unknown>, key: string, where: string): boolean {
  const v = need(o, key, where);
  if (typeof v !== 'boolean') throw new Shape(`${where}.${key}: not true or false`);
  return v;
}

export function addressOf(value: unknown, where: string): Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) throw new Shape(`${where}: not an address`);
  return getAddress(value);
}

export function addr(o: Record<string, unknown>, key: string, where: string): Address {
  return addressOf(need(o, key, where), `${where}.${key}`);
}

export function arr(o: Record<string, unknown>, key: string, where: string): unknown[] {
  const v = need(o, key, where);
  if (!Array.isArray(v)) throw new Shape(`${where}.${key}: not a list`);
  return v;
}

/** One of a fixed list: anything else names its value, cleaned. */
export function oneOf<T extends string>(o: Record<string, unknown>, key: string, where: string, values: readonly T[]): T {
  const v = need(o, key, where);
  if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) throw new Shape(`${where}.${key}: a value this client does not know, ${clip(v)}`);
  return v as T;
}

/** A block named by number, hash and time, as the courier writes one. */
export interface BlockSeen {
  number: bigint;
  hash: Hex;
  time: bigint;
}

export function block(value: unknown, where: string): BlockSeen {
  const o = obj(value, where);
  return { number: dec(o, 'number', where), hash: hash(o, 'hash', where), time: dec(o, 'time', where) };
}

/** A block named by number and hash alone. */
export function blockRef(value: unknown, where: string): { number: bigint; hash: Hex } {
  const o = obj(value, where);
  return { number: dec(o, 'number', where), hash: hash(o, 'hash', where) };
}
