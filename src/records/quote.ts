import { readDay, utcDay } from './index.js';
import { isPlainObject } from './wire.js';

/** How many UTC days before the pass's own the log is read for a quote's line; a quote written earlier is not found. */
export const QUOTE_LOOKBACK_DAYS = 31;

/** Why a fill's line holds no fair chance of its quote: no `quoteSigned` line in the days read, or its `fair` unreadable. */
export const QUOTE_UNAVAILABLE = { notInLog: 'quoteNotInLog', fairUnreadable: 'quoteFairUnreadable' } as const;

/** A quote's fair chance as its `quoteSigned` line holds it, n over d as decimal strings, or why the log gives none. */
export type QuoteFair =
  | { n: string; d: string }
  | { unavailable: typeof QUOTE_UNAVAILABLE.notInLog; daysLookedBack: number }
  | { unavailable: typeof QUOTE_UNAVAILABLE.fairUnreadable };

/** A whole number as the log writes one: decimal digits, no sign and no leading zero. */
const WHOLE = /^(0|[1-9]\d*)$/;

/** A `quoteSigned` line's `fair` as the line holds it, or unreadable where it is not two whole numbers as decimal strings. */
function fairOf(value: unknown): QuoteFair {
  if (isPlainObject(value)) {
    const { n, d } = value;
    if (typeof n === 'string' && typeof d === 'string' && WHOLE.test(n) && WHOLE.test(d)) return { n, d };
  }
  return { unavailable: QUOTE_UNAVAILABLE.fairUnreadable };
}

/** The UTC day a number of days before an instant's own. */
function dayBefore(at: Date, days: number): string {
  const day = new Date(at.getTime());
  day.setUTCDate(day.getUTCDate() - days);
  return utcDay(day);
}

/**
 * Each quote's fair chance by its hash, from its `quoteSigned` line in the event log. The day files are read newest
 * first, from the UTC day of `at` back QUOTE_LOOKBACK_DAYS days, each at most once, and none older once every hash is
 * found; where a day holds a hash twice, its later line is the one kept. A day file that cannot be read or decompressed
 * throws; a line that is not an event is passed over. Every hash gets its fair chance or why there is none.
 */
export function quoteFairs(folder: string, hashes: readonly string[], at: Date): (hash: string) => QuoteFair {
  const wanted = new Set(hashes.map((h) => h.toLowerCase()));
  const found = new Map<string, QuoteFair>();
  for (let back = 0; back <= QUOTE_LOOKBACK_DAYS && found.size < wanted.size; back += 1) {
    const day = new Map<string, QuoteFair>();
    for (const line of readDay(folder, dayBefore(at, back))) {
      if (line.kind !== 'event' || line.event.kind !== 'quoteSigned' || typeof line.event.orderHash !== 'string') continue;
      const hash = line.event.orderHash.toLowerCase();
      if (wanted.has(hash) && !found.has(hash)) day.set(hash, fairOf(line.event.fair));
    }
    for (const [hash, fair] of day) found.set(hash, fair);
  }
  return (hash) => found.get(hash.toLowerCase()) ?? { unavailable: QUOTE_UNAVAILABLE.notInLog, daysLookedBack: QUOTE_LOOKBACK_DAYS };
}
