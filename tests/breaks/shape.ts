/** The fields of a JSON object, or a throw that names what was expected. */
export function fields(value: unknown, what: string): Map<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what}: not an object`);
  return new Map(Object.entries(value));
}

/** A text, or a throw; an empty text is refused unless it is allowed. */
export function text(value: unknown, what: string, emptyAllowed = false): string {
  if (typeof value !== 'string' || (value === '' && !emptyAllowed)) throw new Error(`${what}: not a text`);
  return value;
}

/** A list, or a throw. */
export function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what}: not a list`);
  return value;
}

/** A true or false, or a throw. */
export function flag(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${what}: not true or false`);
  return value;
}

/** A whole number, or a throw. */
export function whole(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${what}: not a whole number`);
  return value;
}

/** A list of texts, or a throw. */
export function texts(value: unknown, what: string): string[] {
  return list(value, what).map((item, at) => text(item, `${what} ${at}`));
}

/** The fields of a JSON text's top object. */
export function parsed(json: string, what: string): Map<string, unknown> {
  return fields(JSON.parse(json), what);
}
