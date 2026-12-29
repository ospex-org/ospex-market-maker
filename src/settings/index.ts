/**
 * The v3 maker's settings: one YAML file, every key known, defaults for the
 * policy numbers, and the places (the node, the courier, the reference feed,
 * the signpost, the account, the keystore) given by the operator.
 *
 * The pattern is the v2 loader's (`src/config/`): every unknown key at every
 * level is refused, and a few values may come from the environment. The schema
 * is new. Amounts are the coin's smallest unit (six decimals): written in the
 * file as USDC, a decimal string with at most six places, or a whole number.
 *
 * A URL can hold a key, so the three URLs are kept in `Url`, which prints as
 * `[url hidden]` through `String()`, `JSON.stringify` and `util.inspect`, and
 * no error from this loader ever quotes a value the operator wrote.
 */

import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { getAddress, isAddress, type Address } from 'viem';

import { cleaned, CUT_MARK } from '../detail/index.js';

type EnvLike = Record<string, string | undefined>;

const HIDDEN = '[url hidden]';

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function decoded(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** A URL that never prints itself. `reveal()` is the one way to its text. */
export class Url {
  readonly #text: string;
  constructor(text: string) {
    this.#text = text;
  }

  /**
   * `text` with each part of this URL taken out: the whole, its host (with its port, if any) and its hostname, its user
   * and password, each segment of its path, and each name and value of its query and its fragment; each as written
   * and decoded, in any case, and each as a detail shows a value. A detail cuts a long value short and marks the cut
   * with "…": any start of a part just before that mark is taken out too, so a part cut in two shows neither half.
   * The port alone is a number, not a secret, and is taken out only with its host.
   */
  hide(text: string): string {
    const forms = this.#forms();
    if (forms.length === 0) return text;
    // One pass, leftmost first: a start of a part just before the cut's mark, else a whole part, longest first.
    const starts = [...new Set(forms.flatMap((f) => Array.from({ length: f.length - 1 }, (_, i) => f.slice(0, f.length - 1 - i))))].sort((a, b) => b.length - a.length);
    const cut = starts.length === 0 ? [] : [`(?:${starts.map(escaped).join('|')})(?=${CUT_MARK})`];
    return text.replace(new RegExp([...cut, ...forms.map(escaped)].join('|'), 'gi'), HIDDEN);
  }

  /** The URL's parts, as written, decoded and as a detail shows them, longest first. */
  #forms(): string[] {
    let u: URL;
    try {
      u = new URL(this.#text);
    } catch {
      return this.#text === '' ? [] : [this.#text, cleaned(this.#text)];
    }
    const parts = [
      this.#text,
      u.host,
      u.hostname,
      u.username,
      u.password,
      ...u.pathname.split('/'),
      ...u.search.replace(/^\?/, '').split(/[&=]/),
      ...[...u.searchParams].flat(),
      u.hash.replace(/^#/, ''),
    ];
    const forms = new Set<string>();
    for (const p of parts) for (const v of [p, decoded(p)]) for (const f of [v, cleaned(v)]) if (f !== '') forms.add(f);
    return [...forms].sort((a, b) => b.length - a.length);
  }

  reveal(): string {
    return this.#text;
  }
  toString(): string {
    return HIDDEN;
  }
  toJSON(): string {
    return HIDDEN;
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return HIDDEN;
  }
}

/** How long a quote's signature lives: ten minutes, five, or until the game's start with no renewal. */
export const LIVES = ['ten-minutes', 'five-minutes', 'start'] as const;
export type Life = (typeof LIVES)[number];

/** The set's addresses an operator may also write in the settings; each must equal the signpost's. */
export const SET_ADDRESS_NAMES = [
  'core',
  'markets',
  'positions',
  'matching',
  'moneyline',
  'spread',
  'total',
  'relay',
  'coin',
  'games',
] as const;
export type SetAddressName = (typeof SET_ADDRESS_NAMES)[number];

export interface SignpostSettings {
  address: Address;
  /** The entry the betting set is read from. */
  entry: bigint;
  /** Whether an entry still marked building is accepted. */
  acceptBuilding: boolean;
  /** Addresses also written here: each must equal the one the signpost's entry gives. */
  addresses: Partial<Record<SetAddressName, Address>>;
}

export interface Settings {
  /** Seconds between ordinary passes. */
  passSeconds: number;
  /** S: the size a side, in the coin's units. */
  size: bigint;
  /** D: the directional limit, in the coin's units. */
  directionalLimit: bigint;
  /** A line is done once this much is matched on it, in the coin's units. */
  lineThreshold: bigint;
  /** The one cap, in the coin's units. */
  cap: bigint;
  life: Life;
  /** The margin, in basis points (200 is 2%). */
  marginBps: number;
  /** The minimum fill floor, in the coin's units. */
  minimumFill: bigint;
  /** What the wallet keeps for its other uses, in the coin's units. */
  reserve: bigint;
  /** The oldest number quoted from, in seconds since the board fetched it: past it a market's quotes are stopped; null is off. */
  stalenessCeilingSeconds: number | null;
  /** The report command, a program and its arguments; null is off. */
  reportCommand: readonly string[] | null;
  /** Approval left below this is reported, in the coin's units. */
  approvalReportThreshold: bigint;
  /** The chain the node must be on. */
  chainId: number;
  signpost: SignpostSettings;
  nodeUrl: Url;
  courierUrl: Url;
  feedUrl: Url;
  account: Address;
  keystorePath: string;
  /** The state folder: the maker's state, its lock, its events and the hold's operation journal. */
  stateDir: string;
}

/** The public example's signpost on Polygon. */
export const POLYGON_SIGNPOST: Address = '0x6A487d62aA9D803cF465F3d8fcF363d6cEb1602A';

const ROOT_KEYS = [
  'passSeconds',
  'size',
  'directionalLimit',
  'lineThreshold',
  'cap',
  'life',
  'marginBps',
  'minimumFill',
  'reserve',
  'stalenessCeilingSeconds',
  'reportCommand',
  'approvalReportThreshold',
  'chainId',
  'signpost',
  'nodeUrl',
  'courierUrl',
  'feedUrl',
  'account',
  'keystorePath',
  'stateDir',
] as const;
const SIGNPOST_KEYS = ['address', 'entry', 'acceptBuilding', 'addresses'] as const;

/** The environment's names, each standing in for one key of the file. */
export const ENV_NAMES = {
  nodeUrl: 'OSPEX_RPC_URL',
  courierUrl: 'OSPEX_COURIER_URL',
  feedUrl: 'OSPEX_API_URL',
  keystorePath: 'OSPEX_KEYSTORE_PATH',
} as const;

export class SettingsRefused extends Error {
  constructor(
    readonly key: string,
    readonly why: string,
  ) {
    super(`settings: \`${key}\` ${why}`);
    this.name = 'SettingsRefused';
  }
}

function fail(key: string, why: string): never {
  throw new SettingsRefused(key, why);
}

/** What a value is, never what it says. */
function kind(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'a list';
  if (typeof v === 'string') return `a string of ${v.length} characters`;
  if (typeof v === 'number') return Number.isInteger(v) ? 'a whole number' : 'a number with a fraction';
  if (typeof v === 'object') return 'a mapping';
  return `a ${typeof v}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function knownKeys(obj: Record<string, unknown>, where: string, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(where === '' ? key : `${where}.${key}`, 'is not a known setting');
  }
}

function def<T>(value: unknown, fallback: T, read: (v: unknown) => T): T {
  return value === undefined ? fallback : read(value);
}

function required<T>(value: unknown, key: string, read: (v: unknown) => T): T {
  if (value === undefined) fail(key, 'is required');
  return read(value);
}

function bool(v: unknown, key: string): boolean {
  if (typeof v !== 'boolean') fail(key, `must be true or false, not ${kind(v)}`);
  return v;
}

function wholeNumber(v: unknown, key: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) fail(key, `must be a whole number, not ${kind(v)}`);
  if (v < min || v > max) fail(key, `must be from ${min} to ${max}, not ${v}`);
  return v;
}

const USDC_TEXT = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/;

/** USDC as written, to the coin's units: "0.1" is 100000. No float ever carries an amount. */
function amount(v: unknown, key: string, positive: boolean): bigint {
  let units: bigint;
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) fail(key, `must be USDC as a string such as "0.1", or a whole number, not ${kind(v)}`);
    units = BigInt(v) * 1_000_000n;
  } else if (typeof v === 'string') {
    if (!USDC_TEXT.test(v)) fail(key, 'must be USDC with at most six places, such as "0.1"');
    const [whole, fraction = ''] = v.split('.') as [string, string?];
    units = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  } else {
    fail(key, `must be USDC as a string such as "0.1", not ${kind(v)}`);
  }
  if (positive && units === 0n) fail(key, 'must be above zero');
  return units;
}

function address(v: unknown, key: string): Address {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) fail(key, 'must be an address: 0x and 40 hex characters');
  if (/[a-f]/.test(v.slice(2)) && /[A-F]/.test(v.slice(2)) && !isAddress(v, { strict: true })) fail(key, 'is in mixed case with a checksum that does not match');
  return getAddress(v);
}

function url(v: unknown, key: string): Url {
  if (typeof v !== 'string' || v.trim() === '') fail(key, `must be a URL, not ${kind(v)}`);
  let parsed: URL;
  try {
    parsed = new URL(v);
  } catch {
    fail(key, 'is not a URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') fail(key, 'must be an http or https URL');
  return new Url(v);
}

function nonEmpty(v: unknown, key: string): string {
  if (typeof v !== 'string' || v.trim() === '') fail(key, `must be a non-empty string, not ${kind(v)}`);
  return v;
}

function life(v: unknown, key: string): Life {
  if (typeof v !== 'string' || !(LIVES as readonly string[]).includes(v)) fail(key, `must be one of ${LIVES.join(', ')}`);
  return v as Life;
}

function command(v: unknown, key: string): readonly string[] | null {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length === 0) fail(key, `must be null (off) or a list: the program, then its arguments; not ${kind(v)}`);
  return Object.freeze(v.map((part, i) => nonEmpty(part, `${key}[${i}]`)));
}

function ceiling(v: unknown, key: string): number | null {
  if (v === null) return null;
  return wholeNumber(v, key, 1, 86_400);
}

function entry(v: unknown, key: string): bigint {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) fail(key, `must be a whole number from 0, not ${kind(v)}`);
  return BigInt(v);
}

function addresses(v: unknown, key: string): Partial<Record<SetAddressName, Address>> {
  if (!isPlainObject(v)) fail(key, `must be a mapping, not ${kind(v)}`);
  knownKeys(v, key, SET_ADDRESS_NAMES);
  const out: Partial<Record<SetAddressName, Address>> = {};
  for (const name of SET_ADDRESS_NAMES) {
    if (v[name] !== undefined) out[name] = address(v[name], `${key}.${name}`);
  }
  return out;
}

/** Validates a parsed settings document. `env` may give the URLs and the keystore's path. */
export function parseSettings(raw: unknown, env: EnvLike = {}): Settings {
  if (!isPlainObject(raw)) fail('(the file)', `must be a mapping, not ${kind(raw)}`);
  knownKeys(raw, '', ROOT_KEYS);
  const root: Record<string, unknown> = { ...raw };
  for (const [key, name] of Object.entries(ENV_NAMES)) {
    const value = env[name];
    if (value !== undefined && value !== '') root[key] = value;
  }

  const sp = required(root.signpost, 'signpost', (v) => {
    if (!isPlainObject(v)) fail('signpost', `must be a mapping, not ${kind(v)}`);
    return v;
  });
  knownKeys(sp, 'signpost', SIGNPOST_KEYS);
  const signpost: SignpostSettings = {
    address: def(sp.address, POLYGON_SIGNPOST, (v) => address(v, 'signpost.address')),
    entry: required(sp.entry, 'signpost.entry', (v) => entry(v, 'signpost.entry')),
    acceptBuilding: def(sp.acceptBuilding, false, (v) => bool(v, 'signpost.acceptBuilding')),
    addresses: def(sp.addresses, {}, (v) => addresses(v, 'signpost.addresses')),
  };

  return {
    passSeconds: def(root.passSeconds, 30, (v) => wholeNumber(v, 'passSeconds', 1, 3_600)),
    size: def(root.size, 100_000n, (v) => amount(v, 'size', true)),
    directionalLimit: def(root.directionalLimit, 100_000n, (v) => amount(v, 'directionalLimit', true)),
    lineThreshold: def(root.lineThreshold, 1_000_000n, (v) => amount(v, 'lineThreshold', true)),
    cap: def(root.cap, 50_000_000n, (v) => amount(v, 'cap', true)),
    life: def<Life>(root.life, 'ten-minutes', (v) => life(v, 'life')),
    marginBps: def(root.marginBps, 200, (v) => wholeNumber(v, 'marginBps', 0, 9_999)),
    minimumFill: def(root.minimumFill, 0n, (v) => amount(v, 'minimumFill', false)),
    reserve: def(root.reserve, 0n, (v) => amount(v, 'reserve', false)),
    stalenessCeilingSeconds: def<number | null>(root.stalenessCeilingSeconds, null, (v) => ceiling(v, 'stalenessCeilingSeconds')),
    reportCommand: def<readonly string[] | null>(root.reportCommand, null, (v) => command(v, 'reportCommand')),
    approvalReportThreshold: def(root.approvalReportThreshold, 200_000_000n, (v) => amount(v, 'approvalReportThreshold', false)),
    chainId: def(root.chainId, 137, (v) => wholeNumber(v, 'chainId', 1, Number.MAX_SAFE_INTEGER)),
    signpost,
    nodeUrl: required(root.nodeUrl, 'nodeUrl', (v) => url(v, 'nodeUrl')),
    courierUrl: required(root.courierUrl, 'courierUrl', (v) => url(v, 'courierUrl')),
    feedUrl: required(root.feedUrl, 'feedUrl', (v) => url(v, 'feedUrl')),
    account: required(root.account, 'account', (v) => address(v, 'account')),
    keystorePath: required(root.keystorePath, 'keystorePath', (v) => nonEmpty(v, 'keystorePath')),
    stateDir: required(root.stateDir, 'stateDir', (v) => nonEmpty(v, 'stateDir')),
  };
}

/** Reads and validates the settings file. The error names the key at fault, never a value. */
export function loadSettings(path: string, env: EnvLike = process.env): Settings {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    throw new SettingsRefused('(the file)', `could not be read (${typeof code === 'string' ? code : 'unreadable'})`);
  }
  let raw: unknown;
  try {
    raw = yaml.load(text, { schema: yaml.CORE_SCHEMA });
  } catch {
    throw new SettingsRefused('(the file)', 'is not valid YAML');
  }
  return parseSettings(raw, env);
}
