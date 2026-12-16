import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { dayFileName, EventWriter, printLifecycle, readMonth, readMonthWithGaps, utcDay } from './index.js';

/** A signature's length in hex digits, built here so no literal run appears in this file. */
const SIGNATURE_HEX = 130;

/** The signature key, kept apart from its value so this file holds no JSON-shaped signature for the secret scan. */
const SIGNATURE_KEY = 'signature';

function folder(): string {
  return mkdtempSync(join(tmpdir(), 'records-'));
}

function writerAt(dir: string, iso: string): EventWriter {
  return new EventWriter(dir, () => new Date(iso));
}

function linesOf(dir: string, day: string): Record<string, unknown>[] {
  return readFileSync(join(dir, dayFileName(day)), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** A signed quote's ten public fields, its hash and its provenance, as the loop writes them. */
const QUOTE = {
  orderHash: `0x${'1'.repeat(64)}`,
  account: '0x8888888888888888888888888888888888888888',
  gameId: '429',
  scorer: '0x3333333333333333333333333333333333333333',
  lineTicks: -65,
  positionType: 0,
  oddsTick: 199,
  riskAmount: '100000',
  nonce: '340282366920938463463374607431768211455',
  expiry: '1796176559',
  minFill: '0',
  fair: { n: '1', d: '2' },
  header: { number: '81234567', hash: `0x${'2'.repeat(64)}`, time: '1796175959' },
};

describe('the v3 event writer', () => {
  it('a signed quote with its ten fields, the nonce a decimal string, is written whole as one line', () => {
    const dir = folder();
    writerAt(dir, '2026-12-02T01:45:59.000Z').write('quoteSigned', QUOTE);
    expect(linesOf(dir, '2026-12-02')).toEqual([{ at: '2026-12-02T01:45:59.000Z', kind: 'quoteSigned', ...QUOTE }]);
  });

  it('one file a UTC day: the last millisecond of a day and the first of the next go to two files', () => {
    const dir = folder();
    writerAt(dir, '2026-12-09T23:59:59.999Z').write('lineDone', { line: 'a' });
    writerAt(dir, '2026-12-10T00:00:00.000Z').write('lineDone', { line: 'b' });
    expect(readdirSync(dir).sort()).toEqual(['events-2026-12-09.ndjson', 'events-2026-12-10.ndjson']);
    expect(utcDay(new Date('2026-12-09T23:30:00.000-06:00'))).toBe('2026-12-10');
  });

  it('refuses an unknown kind, a reserved key and a payload that is not a plain object; accepts a known kind and an empty payload', () => {
    const w = writerAt(folder(), '2026-12-09T12:00:00.000Z');
    expect(() => w.write('notAKind' as 'started')).toThrow(/unknown event kind "notAKind"/);
    expect(() => w.write('started', { at: 'x' })).toThrow(/reserved key "at"/);
    expect(() => w.write('started', { kind: 'x' })).toThrow(/reserved key "kind"/);
    expect(() => w.write('started', Object.create(null))).toThrow(/plain object, got an unusual object/);
    expect(() => w.write('started')).not.toThrow();
  });

  it('refuses a signature key at any depth, a bigint and an unsafe integer; writes their decimal strings', () => {
    const dir = folder();
    const w = writerAt(dir, '2026-12-09T12:00:00.000Z');
    expect(() => w.write('quoteSigned', { ...QUOTE, signature: '0x01' })).toThrow(/signing-material field: "signature"/);
    expect(() => w.write('quoteSigned', { quote: { signedPayload: {} } })).toThrow(/signing-material field: "signedPayload"/);
    expect(() => w.write('quoteSigned', { ...QUOTE, nonce: 7n })).toThrow(/bigint/);
    expect(() => w.write('fill', { blockNumber: 2 ** 53 })).toThrow(/MAX_SAFE_INTEGER/);
    expect(readdirSync(dir)).toEqual([]);
    w.write('fill', { blockNumber: String(2n ** 53n) });
    expect(linesOf(dir, '2026-12-09')).toEqual([{ at: '2026-12-09T12:00:00.000Z', kind: 'fill', blockNumber: '9007199254740992' }]);
  });

  it('a signature-length hex run, or a JSON-shaped signature, inside a string is redacted; a hash of 64 digits is not', () => {
    const dir = folder();
    const run = 'a'.repeat(SIGNATURE_HEX);
    writerAt(dir, '2026-12-09T12:00:00.000Z').write('postAnswer', { detail: `courier said 0x${run}`, body: `{"${SIGNATURE_KEY}": "0x${'b'.repeat(8)}"}`, orderHash: QUOTE.orderHash });
    const [line] = linesOf(dir, '2026-12-09');
    expect(line?.detail).toBe('courier said 0x[REDACTED:ecdsa-signature]');
    expect(line?.body).toBe('{"signature": "[REDACTED]"}');
    expect(line?.orderHash).toBe(QUOTE.orderHash);
    expect(readFileSync(join(dir, dayFileName('2026-12-09')), 'utf8')).not.toContain(run);
  });
});

describe('the lifecycle lines on stdout', () => {
  it('one line each, its name first, a break in the detail made a space', () => {
    const written: string[] = [];
    const out = { write: (text: string) => written.push(text) };
    printLifecycle('started', 'version 1 for 0x8888888888888888888888888888888888888888', out);
    printLifecycle('not working', 'the feed: timed out\r\nafter 10 s', out);
    expect(written).toEqual(['started: version 1 for 0x8888888888888888888888888888888888888888\n', 'not working: the feed: timed out after 10 s\n']);
  });
});

describe('a month read back, in both forms', () => {
  it('a past day is compressed; the month reads the same events before and after', () => {
    const dir = folder();
    writerAt(dir, '2026-12-01T10:00:00.000Z').write('gameTied', { gameId: '429' });
    writerAt(dir, '2026-12-01T11:00:00.000Z').write('lineDone', { gameId: '429' });
    const today = writerAt(dir, '2026-12-02T09:00:00.000Z');
    today.write('capHeld', { matchedAtTrip: '50040000' });
    const before = readMonth(dir, '2026-12');
    expect(today.compressPastDays()).toEqual(['2026-12-01']);
    expect(readdirSync(dir).sort()).toEqual(['events-2026-12-01.ndjson.gz', 'events-2026-12-02.ndjson']);
    expect(readMonth(dir, '2026-12')).toEqual(before);
    expect(before.lines.map((l) => (l.kind === 'event' ? l.event.kind : l.why))).toEqual(['gameTied', 'lineDone', 'capHeld']);
  });

  it('a day left in both forms by a stop between the two steps is read once', () => {
    const dir = folder();
    writerAt(dir, '2026-12-01T10:00:00.000Z').write('gameTied', { gameId: '429' });
    const plain = join(dir, dayFileName('2026-12-01'));
    writeFileSync(`${plain}.gz`, gzipSync(readFileSync(plain)));
    expect(existsSync(plain)).toBe(true);
    expect(readMonth(dir, '2026-12').lines).toHaveLength(1);
  });

  it('only day files of the month are read; a near-miss name is listed apart, never read', () => {
    const dir = folder();
    writerAt(dir, '2026-11-30T10:00:00.000Z').write('gameTied', { gameId: '1' });
    writerAt(dir, '2026-12-01T10:00:00.000Z').write('gameTied', { gameId: '2' });
    for (const name of ['events-2026-12-1.ndjson', 'event-2026-12-02.ndjson', 'events-2026-12-03.json', 'notes.txt']) writeFileSync(join(dir, name), '{"at":"x","kind":"gameTied"}\n');
    const read = readMonth(dir, '2026-12');
    expect(read.lines.map((l) => (l.kind === 'event' ? l.event.gameId : l.raw))).toEqual(['2']);
    expect(read.otherFiles).toEqual(['event-2026-12-02.ndjson', 'events-2026-12-03.json', 'events-2026-12-1.ndjson']);
  });

  it('keys in another order are the same event; a line it cannot place is kept with its raw text, never dropped', () => {
    const dir = folder();
    const lines = ['{"kind":"gameTied","gameId":"429","at":"2026-12-01T10:00:00.000Z"}', '{"at":"2026-12-01T10:00:01.000Z","kind":"gameTide"}', '{"kind":"gameTied"}', '[1]', '{"at":"2026-12-01T10:00:02.000Z","kind":"game'];
    writeFileSync(join(dir, dayFileName('2026-12-01')), `${lines.join('\n')}\n`);
    expect(readMonth(dir, '2026-12').lines).toEqual([
      { kind: 'event', day: '2026-12-01', event: { at: '2026-12-01T10:00:00.000Z', kind: 'gameTied', gameId: '429' } },
      { kind: 'unplaced', day: '2026-12-01', raw: lines[1], why: 'unknown kind "gameTide"' },
      { kind: 'unplaced', day: '2026-12-01', raw: lines[2], why: 'no "at" time' },
      { kind: 'unplaced', day: '2026-12-01', raw: lines[3], why: 'not an object: an array' },
      { kind: 'unplaced', day: '2026-12-01', raw: lines[4], why: 'not JSON' },
    ]);
  });
});

describe('a damaged day in a month read back', () => {
  it('readMonth stays strict: a day file that will not decompress throws, naming the day; readMonthWithGaps reads the other days and lists it', () => {
    const dir = folder();
    writerAt(dir, '2026-12-01T10:00:00.000Z').write('gameTied', { gameId: '1' });
    writeFileSync(join(dir, `${dayFileName('2026-12-02')}.gz`), 'not gzip');
    writerAt(dir, '2026-12-03T10:00:00.000Z').write('gameTied', { gameId: '3' });
    const damaged = { day: '2026-12-02', why: 'will not decompress: incorrect header check' };
    let thrown: unknown = null;
    try {
      readMonth(dir, '2026-12');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toMatchObject({ name: 'DayDamaged', damaged, message: 'records: the day file of 2026-12-02 will not decompress: incorrect header check' });
    const read = readMonthWithGaps(dir, '2026-12');
    expect([read.lines.map((l) => (l.kind === 'event' ? l.event.gameId : l.raw)), read.damagedDays]).toEqual([['1', '3'], [damaged]]);
  });
});
