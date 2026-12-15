import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

import type { Fill } from '../../chain/index.js';
import { addFills, fillIdentity, markDropped, type FillSeen, type ReservationState } from '../../policy/ledger.js';
import { writeWholeFile } from '../../records/durable.js';
import { readMonth, utcDay, type EventPort, type EventWriter } from '../../records/index.js';
import { quoteFairs, type QuoteFair } from '../../records/quote.js';

/** The state file's name in the state folder. */
export const STATE_FILE = 'maker-state.json';

/** The state file's format, written first in it. */
export const STATE_FORMAT = 'ospex-mm-v3-state-1';

/** The kinds a stored field can be: each is written as JSON one way and read back only that way. */
export type FieldKind = 'big' | 'bigOrNull' | 'int' | 'hex' | 'hexOrNull' | 'address' | 'text' | 'textOrNull' | 'bool';
type ValueOf<K extends FieldKind> = K extends 'big'
  ? bigint
  : K extends 'bigOrNull'
    ? bigint | null
    : K extends 'int'
      ? number
      : K extends 'hex'
        ? Hex
        : K extends 'hexOrNull'
          ? Hex | null
          : K extends 'address'
          ? Address
          : K extends 'text'
            ? string
            : K extends 'textOrNull'
              ? string | null
              : boolean;
export type Spec = Record<string, FieldKind>;
export type Shape<S extends Spec> = { [P in keyof S]: ValueOf<S[P]> };

/** A whole number written as a decimal string: digits only, no sign but a leading minus, no leading zero. */
const DECIMAL = /^(0|-?[1-9]\d*)$/;

/** A fill's fields as the state keeps them. */
const FILL_SPEC = {
  blockNumber: 'big',
  blockHash: 'hex',
  transactionHash: 'hex',
  logIndex: 'int',
  orderHash: 'hex',
  maker: 'address',
  taker: 'address',
  gameId: 'big',
  marketId: 'big',
  scorer: 'address',
  lineTicks: 'int',
  makerPositionType: 'int',
  oddsTick: 'int',
  makerRisk: 'big',
  takerRisk: 'big',
  orderRiskAmount: 'big',
  nonce: 'big',
  expiry: 'big',
  orderMinFill: 'big',
} as const satisfies Spec;

/** A signature the maker made: its ten signed fields, its hash, and what the maker knows of its state. */
const RESERVATION_SPEC = {
  orderHash: 'hex',
  account: 'address',
  gameId: 'big',
  scorer: 'address',
  lineTicks: 'int',
  positionType: 'int',
  oddsTick: 'int',
  riskAmount: 'big',
  nonce: 'big',
  expiry: 'big',
  minFill: 'big',
  state: 'text',
  courierBlockAfterStop: 'bigOrNull',
  handOffTx: 'hexOrNull',
  handOffFinal: 'bool',
} as const satisfies Spec;

/** The fills cursor: the first block not yet read, and the UTC day it last moved on, where the log is read back from. */
const CURSOR_SPEC = { next: 'big', day: 'text' } as const satisfies Spec;

/** The last final block seen: F's number and hash. */
const FINAL_SPEC = { number: 'big', hash: 'hex' } as const satisfies Spec;

/** The hold after lost records: its id, and what was last read of its operation, which the maker never writes. */
const HOLD_SPEC = { id: 'text', lastRead: 'textOrNull' } as const satisfies Spec;

/** A game whose fills' settlement is written: its id. */
const SETTLED_SPEC = { gameId: 'big' } as const satisfies Spec;

/** The cap's kept trip, its budget keys apart. */
const TRIP_SPEC = { threshold: 'big', matchedAtTrip: 'big', residualAtTrip: 'big', tripBlockNumber: 'big', tripBlockHash: 'hex' } as const satisfies Spec;

/** One budget key's frozen residual. */
const ALLOTMENT_SPEC = { key: 'text', amount: 'big' } as const satisfies Spec;

export type StoredReservation = Shape<typeof RESERVATION_SPEC> & { state: ReservationState };
export type StoredTrip = Shape<typeof TRIP_SPEC> & { allotments: Array<Shape<typeof ALLOTMENT_SPEC>> };

/** The maker's durable state: whole in one file, written to a temporary file, flushed, then renamed. */
export interface MakerState {
  account: Address;
  reservations: StoredReservation[];
  fills: FillSeen[];
  cursor: Shape<typeof CURSOR_SPEC>;
  finalSeen: Shape<typeof FINAL_SPEC> | null;
  hold: Shape<typeof HOLD_SPEC> | null;
  capTrip: StoredTrip | null;
  /** The ended games whose `gameEnded` line is written, each once. */
  settled: Array<Shape<typeof SETTLED_SPEC>>;
}

const RESERVATION_STATES: ReadonlySet<string> = new Set(['posting', 'live', 'stopping', 'unresolved', 'stopped', 'handedOff']);

function isReservationState(value: string): value is ReservationState {
  return RESERVATION_STATES.has(value);
}

/** An object written as JSON by its spec: its spec's keys only, bigints as decimal strings. */
export function encodeShape<S extends Spec>(spec: S, value: Shape<S>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(spec)) {
    const v: unknown = value[name];
    out[name] = typeof v === 'bigint' ? v.toString() : v;
  }
  return out;
}

/** A field read back: the value, or why it is not of its kind. */
function decodeField(kind: FieldKind, raw: unknown): { ok: true; value: unknown } | { ok: false; why: string } {
  const fail = (why: string): { ok: false; why: string } => ({ ok: false, why });
  if (kind === 'bigOrNull' && raw === null) return { ok: true, value: null };
  if (kind === 'textOrNull' && raw === null) return { ok: true, value: null };
  if (kind === 'hexOrNull' && raw === null) return { ok: true, value: null };
  if (kind === 'big' || kind === 'bigOrNull') return typeof raw === 'string' && DECIMAL.test(raw) ? { ok: true, value: BigInt(raw) } : fail('not a decimal string');
  if (kind === 'int') return typeof raw === 'number' && Number.isSafeInteger(raw) ? { ok: true, value: raw } : fail('not a whole number');
  if (kind === 'hex' || kind === 'hexOrNull') return typeof raw === 'string' && isHex(raw, { strict: true }) ? { ok: true, value: raw } : fail('not hex');
  if (kind === 'address') return typeof raw === 'string' && isAddress(raw, { strict: false }) ? { ok: true, value: getAddress(raw) } : fail('not an address');
  if (kind === 'bool') return typeof raw === 'boolean' ? { ok: true, value: raw } : fail('not true or false');
  return typeof raw === 'string' ? { ok: true, value: raw } : fail('not text');
}

/** An object read back by its spec: exactly its keys, in any order, each of its kind; or the first thing that is wrong. */
export function decodeShape<S extends Spec>(spec: S, raw: unknown, path: string): Shape<S> | string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return `${path} is not an object`;
  const keys = Object.keys(raw);
  for (const k of keys) if (!(k in spec)) return `${path} has an unknown key "${k}"`;
  const out: Record<string, unknown> = {};
  for (const [name, kind] of Object.entries(spec)) {
    if (!keys.includes(name)) return `${path} lacks "${name}"`;
    const field = decodeField(kind, (raw as Record<string, unknown>)[name]);
    if (!field.ok) return `${path}.${name} is ${field.why}`;
    out[name] = field.value;
  }
  return out as Shape<S>;
}

/** A list read back, each item by one decoder; or the first thing that is wrong. */
function decodeList<T>(raw: unknown, path: string, item: (value: unknown, at: string) => T | string): T[] | string {
  if (!Array.isArray(raw)) return `${path} is not a list`;
  const out: T[] = [];
  for (const [i, value] of raw.entries()) {
    const decoded = item(value, `${path}[${i}]`);
    if (typeof decoded === 'string') return decoded;
    out.push(decoded);
  }
  return out;
}

/** The state as JSON text: the format first, then each part by its spec. */
export function encodeState(state: MakerState): string {
  return JSON.stringify({
    format: STATE_FORMAT,
    account: state.account,
    reservations: state.reservations.map((r) => encodeShape(RESERVATION_SPEC, r)),
    fills: state.fills.map((s) => ({ fill: encodeShape(FILL_SPEC, s.fill), canonical: s.canonical })),
    cursor: encodeShape(CURSOR_SPEC, state.cursor),
    finalSeen: state.finalSeen === null ? null : encodeShape(FINAL_SPEC, state.finalSeen),
    hold: state.hold === null ? null : encodeShape(HOLD_SPEC, state.hold),
    capTrip: state.capTrip === null ? null : { ...encodeShape(TRIP_SPEC, state.capTrip), allotments: state.capTrip.allotments.map((a) => encodeShape(ALLOTMENT_SPEC, a)) },
    settled: state.settled.map((s) => encodeShape(SETTLED_SPEC, s)),
  });
}

/** The top-level keys of a state file, each once. */
const STATE_KEYS = ['format', 'account', 'reservations', 'fills', 'cursor', 'finalSeen', 'hold', 'capTrip', 'settled'];

/** A part that may be null: null, or the part read by its decoder. */
function nullOr<T>(raw: unknown, decode: (value: unknown) => T | string): T | null | string {
  return raw === null ? null : decode(raw);
}

/** The state read back from JSON text: every key known and present, in any order, each of its kind; or what is wrong. */
export function decodeState(text: string): MakerState | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'the state file is not JSON';
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return 'the state file is not an object';
  const top = raw as Record<string, unknown>;
  for (const k of Object.keys(top)) if (!STATE_KEYS.includes(k)) return `the state file has an unknown key "${k}"`;
  for (const k of STATE_KEYS) if (!(k in top)) return `the state file lacks "${k}"`;
  if (top.format !== STATE_FORMAT) return `the state file's format is ${JSON.stringify(top.format)}, not ${STATE_FORMAT}`;
  const account = decodeField('address', top.account);
  if (!account.ok || typeof account.value !== 'string') return 'account is not an address';
  const reservations = decodeList(top.reservations, 'reservations', (v, at) => {
    const r = decodeShape(RESERVATION_SPEC, v, at);
    if (typeof r === 'string') return r;
    return isReservationState(r.state) ? { ...r, state: r.state } : `${at}.state is not a reservation state: ${JSON.stringify(r.state)}`;
  });
  if (typeof reservations === 'string') return reservations;
  const fills = decodeList(top.fills, 'fills', (v, at) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return `${at} is not an object`;
    const keys = Object.keys(v).sort().join(',');
    if (keys !== 'canonical,fill') return `${at} has the keys ${keys}, not canonical,fill`;
    const pair = v as { fill: unknown; canonical: unknown };
    const fill = decodeShape(FILL_SPEC, pair.fill, `${at}.fill`);
    if (typeof fill === 'string') return fill;
    return typeof pair.canonical === 'boolean' ? { fill, canonical: pair.canonical } : `${at}.canonical is not true or false`;
  });
  if (typeof fills === 'string') return fills;
  const cursor = decodeShape(CURSOR_SPEC, top.cursor, 'cursor');
  if (typeof cursor === 'string') return cursor;
  const finalSeen = nullOr(top.finalSeen, (v) => decodeShape(FINAL_SPEC, v, 'finalSeen'));
  if (typeof finalSeen === 'string') return finalSeen;
  const hold = nullOr(top.hold, (v) => decodeShape(HOLD_SPEC, v, 'hold'));
  if (typeof hold === 'string') return hold;
  const capTrip = nullOr(top.capTrip, (v) => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'capTrip is not an object';
    const { allotments, ...rest } = v as Record<string, unknown>;
    const trip = decodeShape(TRIP_SPEC, rest, 'capTrip');
    if (typeof trip === 'string') return trip;
    const list = decodeList(allotments, 'capTrip.allotments', (a, at) => decodeShape(ALLOTMENT_SPEC, a, at));
    return typeof list === 'string' ? list : { ...trip, allotments: list };
  });
  if (typeof capTrip === 'string') return capTrip;
  const settled = decodeList(top.settled, 'settled', (v, at) => decodeShape(SETTLED_SPEC, v, at));
  if (typeof settled === 'string') return settled;
  return { account: getAddress(account.value), reservations, fills, cursor, finalSeen, hold, capTrip, settled };
}

/** The state in a folder: none yet, the state, or a file that cannot be read as one, with why. */
export type LoadedState = { kind: 'none' } | { kind: 'state'; state: MakerState } | { kind: 'unreadable'; detail: string };

export function loadState(folder: string): LoadedState {
  const path = join(folder, STATE_FILE);
  if (!existsSync(path)) return { kind: 'none' };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { kind: 'unreadable', detail: `${path} could not be read: ${String(error)}` };
  }
  const state = decodeState(text);
  return typeof state === 'string' ? { kind: 'unreadable', detail: `${path}: ${state}` } : { kind: 'state', state };
}

/** Writes the state whole: to a temporary file, flushed, then renamed over the last one. */
export function saveState(folder: string, state: MakerState): void {
  writeWholeFile(join(folder, STATE_FILE), encodeState(state));
}

/** A fill's line in the event log: its identity, its quote's hash, its line and side, both stakes and its tick. */
export function fillEvent(fill: Fill): Record<string, unknown> {
  return {
    identity: fillIdentity(fill),
    transactionHash: fill.transactionHash,
    logIndex: fill.logIndex,
    blockNumber: fill.blockNumber.toString(),
    blockHash: fill.blockHash,
    orderHash: fill.orderHash,
    gameId: fill.gameId.toString(),
    scorer: fill.scorer,
    lineTicks: fill.lineTicks,
    positionType: fill.makerPositionType,
    oddsTick: fill.oddsTick,
    makerRisk: fill.makerRisk.toString(),
    takerRisk: fill.takerRisk.toString(),
    canonical: true,
  };
}

/** The identities of the fills the log holds, from a UTC day through the month of another, both included. */
export function loggedFillIdentities(folder: string, fromDay: string, toDay: string): Set<string> {
  const months = new Set<string>();
  for (let m = fromDay.slice(0, MONTH_LENGTH); m <= toDay.slice(0, MONTH_LENGTH); m = nextMonth(m)) months.add(m);
  const out = new Set<string>();
  for (const month of months) {
    for (const line of readMonth(folder, month).lines) {
      if (line.kind === 'event' && line.event.kind === 'fill' && line.day >= fromDay && typeof line.event.identity === 'string') out.add(line.event.identity);
    }
  }
  return out;
}

/** The length of a month's name, YYYY-MM. */
const MONTH_LENGTH = 7;

/** The months of a year. */
const MONTHS_IN_YEAR = 12;

/** The month after a month, YYYY-MM. */
function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const year = y ?? 0;
  const next = (m ?? 0) + 1;
  return next > MONTHS_IN_YEAR ? `${year + 1}-01` : `${year}-${String(next).padStart(2, '0')}`;
}

/** What the fill steps need: the event log, the identities it holds, the clock for the cursor's day, and the save. */
export interface FillDeps {
  writer: EventPort;
  logged: Set<string>;
  now: () => Date;
  save: (state: MakerState) => void;
}

/**
 * A read's fills recorded, then the cursor moved. Each fill whose identity the log does not hold is written to it first,
 * flushed; only then is the state, with the fills and the new cursor, written whole. A stop between the two leaves the
 * old cursor: the next read returns the same fills, the log already holds them, and no second line is written.
 */
export function recordFills(state: MakerState, read: readonly Fill[], next: bigint, deps: FillDeps): MakerState {
  for (const fill of read) {
    const id = fillIdentity(fill);
    if (deps.logged.has(id)) continue;
    deps.writer.write('fill', fillEvent(fill));
    deps.logged.add(id);
  }
  const after: MakerState = { ...state, fills: addFills(state.fills, read), cursor: { next, day: utcDay(deps.now()) } };
  deps.save(after);
  return after;
}

/**
 * The chain dropped blocks above a common cut: every fill there in a block the chain no longer holds is marked
 * noncanonical and kept, a `fillMarked` line written for each before the state is saved, and the cursor set back to the
 * block after the common cut.
 */
export function recordDropped(state: MakerState, commonCut: bigint, holds: (blockNumber: bigint, blockHash: Hex) => boolean, deps: FillDeps): MakerState {
  const marked = markDropped(state.fills, commonCut, holds);
  for (const [i, s] of marked.entries()) {
    if (state.fills[i]?.canonical === true && !s.canonical) deps.writer.write('fillMarked', { identity: fillIdentity(s.fill), canonical: false, commonCut: commonCut.toString() });
  }
  const next = state.cursor.next > commonCut + 1n ? commonCut + 1n : state.cursor.next;
  const after: MakerState = { ...state, fills: marked, cursor: { next, day: state.cursor.day } };
  deps.save(after);
  return after;
}

/** A quote's event made durable, and only then its post sent: a write that fails sends nothing. */
export async function recordThenPost<T>(writer: EventWriter, quote: Record<string, unknown>, post: () => Promise<T>): Promise<T> {
  writer.write('quoteSigned', quote);
  return post();
}

/**
 * The log as the fill steps write a read's fills to it: each `fill` line given its quote's fair chance from the log,
 * `quoteFair`, and what the pass first observed for the fill, `firstObserved`; every other line written as it is. The
 * log is read for the quotes once, at the first fill line, for every fill of the read, from the UTC day of `at` back.
 * A read that fails throws before that line is written, and nothing here catches.
 */
export function fillLineWriter(writer: EventWriter, read: readonly Fill[], firstObserved: (fill: Fill) => unknown, at: Date): EventPort {
  const byIdentity = new Map(read.map((f) => [fillIdentity(f), f]));
  let fairOf: ((hash: string) => QuoteFair) | undefined;
  return {
    write(kind, payload = {}) {
      if (kind !== 'fill') {
        writer.write(kind, payload);
        return;
      }
      const fill = byIdentity.get(String(payload.identity));
      if (fill === undefined) throw new Error(`fill line: identity ${String(payload.identity)} is not a fill of the read`);
      fairOf ??= quoteFairs(writer.folder, read.map((f) => f.orderHash), at);
      writer.write(kind, { ...payload, quoteFair: fairOf(fill.orderHash), firstObserved: firstObserved(fill) });
    },
  };
}
