import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { appendDurably, writeWholeFile } from './durable.js';
import { assertNoDeniedKeys, assertWireSafe, describeValue, isPlainObject, redactObject } from './wire.js';

/**
 * The kinds of the v3 event log, and no other. `started` names the commit, the config digest, the signpost's addresses
 * and the version, and after an unclean stop the dead holder or that the box restarted. `startStops` are the stops sent
 * at a start. `recordsLost`, `holdOperationRead`, `holdOperationEnded` and `resumed` follow a hold after lost records.
 * `gameTied`, `gameUntied` and `gameRefused` carry both sides' raw strings. `quoteSigned` is written before its post.
 * `postAnswer`, `stopAnswer` and `immediatePass` are the courier's answers and the block that began a pass. `moved` and
 * `feedChanged` carry old and new numbers with their timestamps. `priceRefused` is a market, or a side of one, not
 * quoted at the numbers served. `numberWithdrawn` is a market left with no number to quote from, because the feed shows
 * none (`noNumber`) or the last one is past the operator's ceiling (`stale`): its league, market and game first, the
 * reason, the last number, and what each quote's stop came to; `numberBack` is its number's return. `quoteNotPulled` is a
 * quote of such a market that its stop did not end, with what bounds it. `quoteHeldBack` is a quote whose post has no
 * known answer and which the maker does not post again, with why: its market gets no new quote before `quoteHeldBackOver`,
 * which says how that ended (`postedAgain`, `answered`, or `released` from the ledger) and how long it took. A process that
 * ends in between writes no end, and the next one no line for that quote. `fill`, `fillMarked`, `fillFinal` and `skip` are
 * the chain's fills, a dropped block's mark, finality and a skipped leg. `lineDone`, `capHeld` and `capReleased` are the
 * line threshold and the cap. `held` and `notWorking` open and close an episode. `gameEnded` carries each fill's
 * settlement. `approvalLow`, `startRefused` and `reported` are the low approval, a start refused by a live lock holder,
 * and the report command's exit status.
 */
export const EVENT_KINDS = [
  'started',
  'startStops',
  'recordsLost',
  'holdOperationRead',
  'holdOperationEnded',
  'resumed',
  'gameTied',
  'gameUntied',
  'gameRefused',
  'quoteSigned',
  'postAnswer',
  'stopAnswer',
  'immediatePass',
  'moved',
  'feedChanged',
  'priceRefused',
  'numberWithdrawn',
  'numberBack',
  'quoteNotPulled',
  'quoteHeldBack',
  'quoteHeldBackOver',
  'fill',
  'fillMarked',
  'fillFinal',
  'skip',
  'lineDone',
  'capHeld',
  'capReleased',
  'held',
  'notWorking',
  'gameEnded',
  'approvalLow',
  'startRefused',
  'reported',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

const KNOWN_KINDS: ReadonlySet<string> = new Set(EVENT_KINDS);

/** The writer's name in its errors. */
const LABEL = 'records';

/** The keys the writer owns on every line. */
const RESERVED_KEYS = ['at', 'kind'] as const;

/** Keys never written at any depth: a signature and its wrapper. The nonce is public, and is written as a decimal string. */
const DENIED_KEYS: ReadonlySet<string> = new Set(['signature', 'signedPayload']);

/** The length of a UTC day's name, YYYY-MM-DD. */
const DAY_LENGTH = 10;

/** A day file's name: `events-YYYY-MM-DD.ndjson`, its form once compressed adding `.gz`. */
const DAY_FILE = /^events-(\d{4}-\d{2}-\d{2})\.ndjson(\.gz)?$/;

/** The UTC day of an instant, YYYY-MM-DD. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, DAY_LENGTH);
}

/** The file a UTC day's events are written to. */
export function dayFileName(day: string): string {
  return `events-${day}.ndjson`;
}

/** Whether a value is one of the log's kinds. */
export function isEventKind(kind: unknown): kind is EventKind {
  return typeof kind === 'string' && KNOWN_KINDS.has(kind);
}

/**
 * The v3 event log in the state folder: one JSON line per event, of a known kind only, in one file a UTC day. Each
 * line is on disk before `write` returns, so an event is durable before the post or the cursor move that follows it.
 * Signing material is refused by key and redacted in strings; numbers that can pass Number.MAX_SAFE_INTEGER are
 * written as decimal strings, the nonce among them.
 */
export class EventWriter {
  readonly folder: string;
  private readonly now: () => Date;

  constructor(folder: string, now: () => Date = () => new Date()) {
    this.folder = folder;
    this.now = now;
    mkdirSync(folder, { recursive: true });
  }

  write(kind: EventKind, payload: Record<string, unknown> = {}): void {
    if (!isEventKind(kind)) throw new Error(`${LABEL}: unknown event kind "${String(kind)}"`);
    if (!isPlainObject(payload)) throw new Error(`${LABEL}: payload must be a plain object, got ${describeValue(payload)}`);
    for (const k of RESERVED_KEYS) {
      if (Object.prototype.hasOwnProperty.call(payload, k)) throw new Error(`${LABEL}: payload must not set the reserved key "${k}"`);
    }
    for (const [key, value] of Object.entries(payload)) {
      assertNoDeniedKeys(key, value, `payload.${key}`, DENIED_KEYS, LABEL);
      assertWireSafe(value, `payload.${key}`, LABEL);
    }
    const at = this.now();
    const line = JSON.stringify({ at: at.toISOString(), kind, ...redactObject(payload) });
    appendDurably(join(this.folder, dayFileName(utcDay(at))), `${line}\n`);
  }

  /** Compresses each day file of a day before today's: the compressed form written whole, then the plain one removed. */
  compressPastDays(): string[] {
    const today = utcDay(this.now());
    const done: string[] = [];
    for (const name of readdirSync(this.folder)) {
      const m = DAY_FILE.exec(name);
      const day = m?.[1];
      if (day === undefined || m?.[2] !== undefined || day >= today) continue;
      const plain = join(this.folder, name);
      writeWholeFile(`${plain}.gz`, gzipSync(readFileSync(plain)));
      unlinkSync(plain);
      done.push(day);
    }
    return done;
  }
}

/** The event log as a step that writes lines and reads none is given it. */
export type EventPort = Pick<EventWriter, 'write'>;

/** The short lines the maker prints to stdout for the service's journal, by name. */
export const LIFECYCLE_LINES = ['started', 'start refused', 'stops at start', 'posted', 'quote not pulled', 'not working', 'cap held', 'held: records lost', 'resumed'] as const;
export type LifecycleLine = (typeof LIFECYCLE_LINES)[number];

/** Prints one lifecycle line: its name, then its detail on the same line, with any line break in the detail made a space. */
export function printLifecycle(name: LifecycleLine, detail: string, out: { write(text: string): unknown } = process.stdout): void {
  out.write(`${name}: ${detail.replace(/[\r\n]+/g, ' ')}\n`);
}

/** One line read back: an event of a known kind, or a line the reader could not place, kept with its raw text. */
export type ReadLine =
  | { kind: 'event'; day: string; event: { at: string; kind: EventKind } & Record<string, unknown> }
  | { kind: 'unplaced'; day: string; raw: string; why: string };

/** A line's place: a JSON object with a string `at` and a known `kind`, or why it is not. */
function placeLine(day: string, raw: string): ReadLine {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { kind: 'unplaced', day, raw, why: 'not JSON' };
  }
  if (!isPlainObject(value)) return { kind: 'unplaced', day, raw, why: `not an object: ${describeValue(value)}` };
  const { at, kind } = value;
  if (typeof at !== 'string') return { kind: 'unplaced', day, raw, why: 'no "at" time' };
  if (!isEventKind(kind)) return { kind: 'unplaced', day, raw, why: `unknown kind ${JSON.stringify(kind)}` };
  return { kind: 'event', day, event: { ...value, at, kind } };
}

/** Why a day file that is there gives no lines: its compressed form will not decompress. */
const WILL_NOT_DECOMPRESS = 'will not decompress';

/** A day file that is there but will not decompress: its day, and why in the library's words. */
export interface DamagedDay {
  day: string;
  why: string;
}

/** A day file's lines, or the day named damaged where its compressed form will not decompress. */
export type DayLines = { lines: ReadLine[] } | { damaged: DamagedDay };

/** A damaged day that stops its reader, with the day and why in its message. */
export class DayDamaged extends Error {
  readonly damaged: DamagedDay;

  constructor(damaged: DamagedDay) {
    super(`${LABEL}: the day file of ${damaged.day} ${damaged.why}`);
    this.name = 'DayDamaged';
    this.damaged = damaged;
  }
}

/**
 * Every line of a month's day files, `YYYY-MM`, in day order, read from either form: the compressed one where a day
 * has both, since it is written whole before the plain one is removed. Files whose names are not day files are
 * listed apart, never read as days. A day file that will not decompress throws `DayDamaged`, and an error of the file
 * system throws as it is: `readMonthWithGaps` lists a damaged day instead.
 */
export function readMonth(folder: string, month: string): { lines: ReadLine[]; otherFiles: string[] } {
  const { lines, otherFiles, damagedDays } = readMonthWithGaps(folder, month);
  const [first] = damagedDays;
  if (first !== undefined) throw new DayDamaged(first);
  return { lines, otherFiles };
}

/**
 * The month as `readMonth` reads it, with each day file that will not decompress listed by its day and why, and none
 * of its lines read. An error of the file system still throws.
 */
export function readMonthWithGaps(folder: string, month: string): { lines: ReadLine[]; otherFiles: string[]; damagedDays: DamagedDay[] } {
  const names = existsSync(folder) ? readdirSync(folder) : [];
  const days = new Map<string, { plain: boolean; compressed: boolean }>();
  const otherFiles: string[] = [];
  for (const name of names) {
    const m = DAY_FILE.exec(name);
    const day = m?.[1];
    if (day === undefined) {
      if (name.startsWith('event') && !name.includes('.tmp-')) otherFiles.push(name);
      continue;
    }
    if (!day.startsWith(`${month}-`)) continue;
    const seen = days.get(day) ?? { plain: false, compressed: false };
    if (m?.[2] === undefined) seen.plain = true;
    else seen.compressed = true;
    days.set(day, seen);
  }
  const lines: ReadLine[] = [];
  const damagedDays: DamagedDay[] = [];
  for (const day of [...days.keys()].sort()) {
    const read = linesOfDay(folder, day, days.get(day)?.compressed === true);
    if ('damaged' in read) damagedDays.push(read.damaged);
    else for (const line of read.lines) lines.push(line);
  }
  return { lines, otherFiles: otherFiles.sort(), damagedDays };
}

/** A compressed day file's text, or why it will not decompress. */
function gunzipped(bytes: Buffer): { text: string } | { why: string } {
  try {
    return { text: gunzipSync(bytes).toString('utf8') };
  } catch (e) {
    return { why: `${WILL_NOT_DECOMPRESS}: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Every line of one day file, in order, from its compressed form or from its plain one; or the day damaged, where the
 * compressed form will not decompress. The file is read whole first, so an error of the file system throws.
 */
function linesOfDay(folder: string, day: string, compressed: boolean): DayLines {
  const path = join(folder, dayFileName(day));
  const read = compressed ? gunzipped(readFileSync(`${path}.gz`)) : { text: readFileSync(path, 'utf8') };
  if ('why' in read) return { damaged: { day, why: read.why } };
  return {
    lines: read.text
      .split('\n')
      .filter((raw) => raw !== '')
      .map((raw) => placeLine(day, raw)),
  };
}

/**
 * One UTC day's file, `YYYY-MM-DD`, read as `readMonth` reads that day: the compressed form where the day has one, and
 * no line where it has neither; or the day damaged, where its compressed form will not decompress.
 */
export function readDay(folder: string, day: string): DayLines {
  const path = join(folder, dayFileName(day));
  if (existsSync(`${path}.gz`)) return linesOfDay(folder, day, true);
  return existsSync(path) ? linesOfDay(folder, day, false) : { lines: [] };
}
