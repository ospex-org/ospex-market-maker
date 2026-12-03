/**
 * A time as the feed serves it: the string as the database rendered it, and the instant it names, in microseconds
 * since the epoch, read without loss. Two times are compared by their instants, never as text: text order is not
 * time order across offsets.
 */

export interface Instant {
  /** The string as served. */
  served: string;
  /** The instant, in microseconds since 1970-01-01T00:00:00Z. */
  epochMicros: bigint;
}

const FORM = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::\d{2})?)$/;

/** The instant a served time names, or null where the string is not a date and time with its offset. */
export function readInstant(served: string): Instant | null {
  const m = FORM.exec(served);
  if (m === null) return null;
  const [, y, mo, d, h, mi, s, fraction, offset] = m as unknown as [string, string, string, string, string, string, string, string | undefined, string];
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  // A day the month does not have (the 31st of a 30-day month) moves the date: refused, not read as another day.
  const back = new Date(ms);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  let offsetMinutes = 0;
  if (offset !== 'Z') {
    const sign = offset.startsWith('-') ? -1 : 1;
    const oh = Number(offset.slice(1, 3));
    const om = offset.length > 3 ? Number(offset.slice(4, 6)) : 0;
    if (oh > 23 || om > 59) return null;
    offsetMinutes = sign * (oh * 60 + om);
  }
  const micros = BigInt(ms) * 1_000n + BigInt((fraction ?? '').padEnd(6, '0')) - BigInt(offsetMinutes) * 60_000_000n;
  return { served, epochMicros: micros };
}
