/** The most characters of a remote value a detail shows before it cuts the value short. */
export const CUT_LENGTH = 40;

/** The mark a detail puts where it cut a remote value short. */
export const CUT_MARK = '…';

/** A value as a detail shows it: every character but letters, digits, space, `_`, `.`, `:` and `-` as `?`. */
export const cleaned = (s: string): string => s.replace(/[^A-Za-z0-9 _.:-]/g, '?');

/** A remote text for a record: cleaned, and cut at `CUT_LENGTH` characters with `CUT_MARK`. */
export function shortened(text: string): string {
  const clean = cleaned(text);
  return clean.length > CUT_LENGTH ? `${clean.slice(0, CUT_LENGTH)}${CUT_MARK}` : clean;
}

/** A remote value for a detail: shortened and quoted; not a string, its type. */
export function clip(value: unknown): string {
  if (typeof value !== 'string') return value === null ? 'null' : typeof value;
  return JSON.stringify(shortened(value));
}
