import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { dayFileName, EventWriter } from './index.js';
import { QUOTE_LOOKBACK_DAYS, quoteFairs } from './quote.js';

/** Made-up quote hashes, with letters so that their case can differ. */
const H1 = `0x${'a1'.repeat(32)}`;
const H2 = `0x${'b2'.repeat(32)}`;
const H3 = `0x${'c3'.repeat(32)}`;

/** A fair chance as a `quoteSigned` line writes it: −110 against −110, 110·210 = 23,100 over 46,200. */
const FAIR = { n: '23100', d: '46200' };

/** The last minute of November and the first of December, UTC: a month's end between a quote and its fill. */
const NOV_30_LAST = new Date('2026-11-30T23:59:00.000Z');
const DEC_1_FIRST = new Date('2026-12-01T00:01:00.000Z');

/** The pass's instant in the cases that count days back from it, and a day in milliseconds. */
const PASS_AT = new Date('2026-12-15T12:00:00.000Z');
const DAY_MS = 86_400_000;

const folders: string[] = [];
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'quote-'));
  folders.push(dir);
  return dir;
}
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

/** A `quoteSigned` line written at an instant, as the pass writes one, with its hash and its fair chance. */
function signedAt(dir: string, at: Date, hash: string, fair: unknown): void {
  new EventWriter(dir, () => at).write('quoteSigned', { orderHash: hash, fair });
}

describe("a quote's fair chance read back from the log by its hash", () => {
  it('a quote signed in the last minute of a month and its fill seen in the first of the next: found, from the day file compressed at the new day, by its hash in either case', () => {
    const dir = folder();
    signedAt(dir, NOV_30_LAST, H1, FAIR);
    expect(new EventWriter(dir, () => DEC_1_FIRST).compressPastDays()).toEqual(['2026-11-30']);
    expect(readdirSync(dir)).toEqual([`${dayFileName('2026-11-30')}.gz`]);
    expect(quoteFairs(dir, [H1.toUpperCase().replace('0X', '0x')], DEC_1_FIRST)(H1)).toEqual(FAIR);
  });

  it(`a quote written ${QUOTE_LOOKBACK_DAYS} days before the pass's day is found; one written a day before that is not, and says how far back the log was read`, () => {
    const dir = folder();
    signedAt(dir, new Date(PASS_AT.getTime() - QUOTE_LOOKBACK_DAYS * DAY_MS), H1, FAIR);
    signedAt(dir, new Date(PASS_AT.getTime() - (QUOTE_LOOKBACK_DAYS + 1) * DAY_MS), H2, FAIR);
    const fairOf = quoteFairs(dir, [H1, H2], PASS_AT);
    expect([fairOf(H1), fairOf(H2)]).toEqual([FAIR, { unavailable: 'quoteNotInLog', daysLookedBack: QUOTE_LOOKBACK_DAYS }]);
  });

  it('a line that is not an event is passed over; a wanted line whose fair chance is not two decimal strings is unreadable, beside a quote found whole', () => {
    const dir = folder();
    signedAt(dir, PASS_AT, H1, FAIR);
    appendFileSync(join(dir, dayFileName('2026-12-15')), 'not a line of the log\n');
    signedAt(dir, PASS_AT, H2, { n: 23_100, d: '46200' });
    signedAt(dir, PASS_AT, H3, null);
    const fairOf = quoteFairs(dir, [H1, H2, H3], PASS_AT);
    expect([fairOf(H1), fairOf(H2), fairOf(H3)]).toEqual([FAIR, { unavailable: 'quoteFairUnreadable' }, { unavailable: 'quoteFairUnreadable' }]);
  });

  it("a day file that cannot be decompressed throws when it is read; once every hash is found, an older day's file is not read", () => {
    const dir = folder();
    signedAt(dir, PASS_AT, H1, FAIR);
    writeFileSync(join(dir, `${dayFileName('2026-12-14')}.gz`), 'not gzip');
    expect(quoteFairs(dir, [H1], PASS_AT)(H1)).toEqual(FAIR);
    expect(() => quoteFairs(dir, [H1, H2], PASS_AT)).toThrow(/incorrect header check/);
  });
});
