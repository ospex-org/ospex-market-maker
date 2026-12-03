// The client's list of the courier's codes against the courier's own table, "Part 7. Every code" of its API reference
// in the checkout at the pin: every code the table names is on the list, and the list holds no code the table does
// not name. A code the courier adds, or one the client invents, fails here.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CODES } from '../../src/courier/codes.js';
import { courierDir } from './courier.js';

/** The codes the table's rows name in their first cell, each in backticks. */
export function tableCodes(markdown: string): Set<string> {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('## Part 7. Every code'));
  if (start < 0) throw new Error('the API reference has no "## Part 7. Every code"');
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
  const rows = lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.startsWith('|'));
  const codes = new Set<string>();
  for (const row of rows.slice(2)) {
    const first = row.split('|')[1] ?? '';
    for (const m of first.matchAll(/`([A-Z][A-Z0-9_]*)`/g)) codes.add(m[1] as string);
  }
  return codes;
}

describe("the courier's codes", () => {
  it("every code of the courier's table is on the client's list, and the list holds no other", () => {
    const table = tableCodes(readFileSync(join(courierDir(), 'docs', 'API.md'), 'utf8'));
    expect(table.size).toBeGreaterThan(40);
    const ours = new Set(Object.keys(CODES));
    expect([...table].filter((c) => !ours.has(c)).sort(), 'in the table, not on the list').toEqual([]);
    expect([...ours].filter((c) => !table.has(c)).sort(), 'on the list, not in the table').toEqual([]);
  });

  it('the reading of the table fails where it should: a code added to a row, or a row taken away, is a difference', () => {
    const text = readFileSync(join(courierDir(), 'docs', 'API.md'), 'utf8');
    const added = tableCodes(text.replace('| `TOO_MANY_QUOTES` |', '| `TOO_MANY_QUOTES`, `MADE_UP_CODE` |'));
    expect(added.has('MADE_UP_CODE')).toBe(true);
    const taken = tableCodes(text.replace(/^\| `NOT_THE_GRANTS_AGENT` \|.*$/m, ''));
    expect(taken.has('NOT_THE_GRANTS_AGENT')).toBe(false);
    expect(tableCodes(text).has('NOT_THE_GRANTS_AGENT')).toBe(true);
  });
});
