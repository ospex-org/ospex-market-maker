import { EVENT_KINDS, readMonth, type EventKind } from '../../records/index.js';

/** The JSON envelope's version for `v3 summary`. */
export const V3_SUMMARY_SCHEMA = 1;

/** A month's name. */
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The length of a month's name in an ISO time. */
const MONTH_LENGTH = 7;

/** One fill's row: its identity and line as its event wrote them, whether a later line marked its block dropped, and whether it was final. */
export interface FillRow {
  identity: string;
  day: string;
  fields: Record<string, unknown>;
  canonical: boolean;
  final: boolean;
  /** Lines that wrote the same identity again; each counts once. */
  repeats: number;
  /** Its settlement from its game's `gameEnded` line in the month: the outcome, the result and the net, or null. */
  settlement: { outcome: number | null; result: string | null; net: string | null } | null;
}

/** A month's table: each event kind's count, the fills by identity, and every line or file it could not place. */
export interface V3Summary {
  month: string;
  counts: Record<EventKind, number>;
  fills: FillRow[];
  unplaced: Array<{ day: string; raw: string; why: string }>;
  otherFiles: string[];
}

export class SummaryRefused extends Error {
  constructor(month: string) {
    super(`--month must be a month, YYYY-MM, not "${month}"`);
    this.name = 'SummaryRefused';
  }
}

/** The UTC month of a time. */
export function monthOf(at: Date): string {
  return at.toISOString().slice(0, MONTH_LENGTH);
}

function identityOf(event: Record<string, unknown>): string | null {
  return typeof event.identity === 'string' ? event.identity : null;
}

function textOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** A `gameEnded` line's fills: each one's identity and settlement, where the line gives them as written. */
function settlementsOf(event: Record<string, unknown>): Array<{ identity: string; settlement: NonNullable<FillRow['settlement']> }> {
  if (!Array.isArray(event.fills)) return [];
  const out: Array<{ identity: string; settlement: NonNullable<FillRow['settlement']> }> = [];
  for (const f of event.fills) {
    if (typeof f !== 'object' || f === null || !('identity' in f) || typeof f.identity !== 'string') continue;
    const outcome = 'outcome' in f && typeof f.outcome === 'number' ? f.outcome : null;
    out.push({ identity: f.identity, settlement: { outcome, result: 'result' in f ? textOrNull(f.result) : null, net: 'net' in f ? textOrNull(f.net) : null } });
  }
  return out;
}

/**
 * The month's table from the event files in the state folder, read in either form. A fill is one row by its identity,
 * however many lines wrote it; a `fillMarked` line marks it outside the canonical chain and keeps it; a `fillFinal`
 * line marks it final; its game's `gameEnded` line, the first in the month for that fill, gives its settlement. A line
 * that is not a known event is listed with its raw text, never dropped.
 */
export function readV3Summary(stateDir: string, month: string): V3Summary {
  if (!MONTH.test(month)) throw new SummaryRefused(month);
  const { lines, otherFiles } = readMonth(stateDir, month);
  const counts = Object.fromEntries(EVENT_KINDS.map((k) => [k, 0])) as Record<EventKind, number>;
  const fills = new Map<string, FillRow>();
  const unplaced: V3Summary['unplaced'] = [];
  const settlements = new Map<string, NonNullable<FillRow['settlement']>>();
  for (const line of lines) {
    if (line.kind === 'unplaced') {
      unplaced.push({ day: line.day, raw: line.raw, why: line.why });
      continue;
    }
    const { event } = line;
    counts[event.kind] += 1;
    if (event.kind === 'gameEnded') {
      for (const s of settlementsOf(event)) if (!settlements.has(s.identity)) settlements.set(s.identity, s.settlement);
      continue;
    }
    const identity = identityOf(event);
    if (identity === null) continue;
    const row = fills.get(identity);
    if (event.kind === 'fill') {
      if (row === undefined) fills.set(identity, { identity, day: line.day, fields: { ...event }, canonical: event.canonical !== false, final: false, repeats: 0, settlement: null });
      else row.repeats += 1;
    } else if (event.kind === 'fillMarked' && row !== undefined) {
      row.canonical = event.canonical !== false;
    } else if (event.kind === 'fillFinal' && row !== undefined) {
      row.final = true;
    }
  }
  for (const row of fills.values()) row.settlement = settlements.get(row.identity) ?? null;
  return { month, counts, fills: [...fills.values()], unplaced, otherFiles };
}

/** A month with lines it could not place exits 1; else 0. */
export function v3SummaryExitCode(summary: V3Summary): number {
  return summary.unplaced.length > 0 ? 1 : 0;
}

export function renderV3SummaryJson(summary: V3Summary, out: { write(s: string): unknown }): void {
  out.write(`${JSON.stringify({ schemaVersion: V3_SUMMARY_SCHEMA, summary })}\n`);
}

const FILL_FIELDS = ['blockNumber', 'orderHash', 'gameId', 'lineTicks', 'positionType', 'oddsTick', 'makerRisk', 'takerRisk'] as const;

function text(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
}

export function renderV3SummaryText(summary: V3Summary, out: { write(s: string): unknown }): void {
  const lines = [`month: ${summary.month}`, 'events:'];
  for (const kind of EVENT_KINDS) if (summary.counts[kind] > 0) lines.push(`  ${kind}: ${summary.counts[kind]}`);
  const active = summary.fills.filter((f) => f.canonical);
  lines.push(`fills: ${active.length} canonical, ${summary.fills.length - active.length} in dropped blocks`);
  for (const f of summary.fills) {
    const cells = FILL_FIELDS.map((k) => `${k} ${text(f.fields[k])}`).join(', ');
    const settled = f.settlement === null ? 'not settled in this month' : `${f.settlement.result ?? 'no result'}, net ${f.settlement.net ?? 'none'}`;
    lines.push(`  ${f.day} ${f.identity}: ${cells}; ${f.canonical ? 'canonical' : 'dropped block'}${f.final ? ', final' : ''}${f.repeats > 0 ? `, written ${f.repeats + 1} times` : ''}; ${settled}`);
  }
  if (summary.unplaced.length > 0) {
    lines.push(`lines not placed: ${summary.unplaced.length}`);
    for (const u of summary.unplaced) lines.push(`  ${u.day} (${u.why}): ${u.raw}`);
  }
  if (summary.otherFiles.length > 0) lines.push(`other files: ${summary.otherFiles.join(', ')}`);
  out.write(`${lines.join('\n')}\n`);
}
