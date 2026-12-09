/** One hex digit, as a pattern class. The patterns below are built from it so none appears as a run in this file. */
const HEX_CLASS = '[0-9a-fA-F]';

/** A 65-byte signature's hex digits: any run this long or longer is taken as one. */
const SIGNATURE_HEX_DIGITS = 130;

/** A run of hex digits as long as a signature or longer, anywhere in a string. */
const LONG_HEX_RUN = new RegExp(`${HEX_CLASS}{${SIGNATURE_HEX_DIGITS},}`, 'g');

/** A JSON-shaped `signature` key with any 0x hex value; the key and its colon are kept as $1. */
const SIGNATURE_JSON_VALUE = new RegExp(`("signature"\\s*:\\s*)"0x${HEX_CLASS}*"`, 'g');

/** A JSON-shaped `signedPayload` key; the key and its colon are kept as $1. */
const SIGNED_PAYLOAD_JSON_KEY = new RegExp(`("signedPayload"\\s*:)`, 'g');

/**
 * A string with signing material replaced: a signature-length hex run first, then a JSON-shaped `signature` value and
 * a JSON-shaped `signedPayload` key.
 */
export function redactSigningText(text: string): string {
  return text
    .replace(LONG_HEX_RUN, '[REDACTED:ecdsa-signature]')
    .replace(SIGNATURE_JSON_VALUE, '$1"[REDACTED]"')
    .replace(SIGNED_PAYLOAD_JSON_KEY, '$1/* REDACTED-FIELD */');
}

/** A copy of a value with every string in it, at any depth, passed through {@link redactSigningText}. */
export function redactValues(value: unknown): unknown {
  if (typeof value === 'string') return redactSigningText(value);
  if (Array.isArray(value)) return value.map(redactValues);
  if (value !== null && typeof value === 'object') return redactObject(value);
  return value;
}

/** A copy of an object with every string in its values, at any depth, passed through {@link redactSigningText}. */
export function redactObject(value: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = redactValues(v);
  return out;
}

/** Whether a value is a plain object: made by a literal or by JSON, not an array, a class instance, a Map or a Date. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/** A value's kind in words, for an error: null, an array, a primitive's type, or its constructor's name. */
export function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value !== 'object') return `a ${typeof value}`;
  const prototype: unknown = Object.getPrototypeOf(value);
  const name = isConstructed(prototype) ? prototype.constructor.name : '';
  return name !== '' ? `a ${name}` : 'an unusual object';
}

/** Whether a prototype names its constructor. */
function isConstructed(prototype: unknown): prototype is { constructor: { name: string } } {
  if (prototype === null || typeof prototype !== 'object' || !('constructor' in prototype)) return false;
  const made: unknown = prototype.constructor;
  return typeof made === 'function' && typeof made.name === 'string';
}

/**
 * Refuses, at any depth, a key from the denied set: the writer's fields that would carry signing material. Called for
 * a payload's top-level key and value, then for every key nested in the value.
 */
export function assertNoDeniedKeys(key: string, value: unknown, path: string, denied: ReadonlySet<string>, label: string): void {
  if (denied.has(key)) throw new Error(`${label}: ${path} is a signing-material field: "${key}" is never written`);
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      if (v !== null && typeof v === 'object') for (const [k, nested] of Object.entries(v)) assertNoDeniedKeys(k, nested, `${path}[${i}].${k}`, denied, label);
    });
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, nested] of Object.entries(value)) assertNoDeniedKeys(k, nested, `${path}.${k}`, denied, label);
  }
}

/**
 * Refuses anything JSON.stringify would drop, change or cannot hold exactly: a bigint, undefined, a function, a symbol,
 * a number that is not finite, an integer beyond Number.MAX_SAFE_INTEGER, and any object that is not plain. Numbers
 * that can pass that limit are written as decimal strings.
 */
export function assertWireSafe(value: unknown, path: string, label: string): void {
  if (typeof value === 'bigint') throw new Error(`${label}: ${path} is a bigint (${value}n): write it as a decimal string`);
  if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) {
    const what = value === undefined ? 'undefined' : `a ${typeof value}`;
    throw new Error(`${label}: ${path} is ${what}, which is not JSON-representable`);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label}: ${path} is ${value}, not a finite number`);
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error(`${label}: ${path} is ${value}, beyond Number.MAX_SAFE_INTEGER: write it as a decimal string`);
    return;
  }
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertWireSafe(v, `${path}[${i}]`, label));
    return;
  }
  if (!isPlainObject(value)) throw new Error(`${label}: ${path} is ${describeValue(value)}, not a plain object: flatten it first`);
  for (const [k, v] of Object.entries(value)) assertWireSafe(v, `${path}.${k}`, label);
}
