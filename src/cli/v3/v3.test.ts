import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress, type Address, type Hex } from 'viem';
import { CommanderError } from 'commander';
import { afterEach, describe, expect, it } from 'vitest';

import { claimOperation, recordTransaction } from '../../hold/journal.js';
import { dayFileName } from '../../records/index.js';
import { saveState, type MakerState } from '../../state/v3/index.js';
import { v3Commands } from './index.js';
import { readV3Status, renderV3StatusText, v3StatusExitCode } from './status.js';
import { readV3Summary, renderV3SummaryJson, renderV3SummaryText, SummaryRefused, v3SummaryExitCode, type V3Summary } from './summary.js';

const ACCOUNT: Address = getAddress('0x00000000000000000000000000000000000000a1');
const MATCHING: Address = getAddress('0x0000000000000000000000000000000000000004');
const HOLD = 'ab'.repeat(16);
const TX: Hex = `0x${'b'.repeat(64)}`;

const folders: string[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});
function folder(): string {
  const f = mkdtempSync(join(tmpdir(), 'v3-commands-'));
  folders.push(f);
  return f;
}

function state(hold: string | null): MakerState {
  return { account: ACCOUNT, reservations: [], fills: [], cursor: { next: 42n, day: '2026-12-09' }, finalSeen: { number: 40n, hash: `0x${'4'.repeat(64)}` }, hold: hold === null ? null : { id: hold, lastRead: 'notResolved: pending' }, capTrip: null, settled: [] };
}

describe('v3 status', () => {
  it('a folder with no records reads as none, and exits 0', () => {
    const s = readV3Status(folder());
    expect([s.records, s.hold, s.account, v3StatusExitCode(s)]).toEqual(['none', null, null, 0]);
  });

  it("shows the hold, its operation as the journal holds it, and the maker's last read of it", () => {
    const f = folder();
    saveState(f, state(HOLD));
    expect(claimOperation(f, { holdId: HOLD, n: 1, account: ACCOUNT, chainId: 31337, matching: MATCHING }).kind).toBe('made');
    expect(readV3Status(f).hold).toEqual({ id: HOLD, lastRead: 'notResolved: pending', operation: { kind: 'claimed', n: 1 } });
    expect(recordTransaction(f, HOLD, 1, TX).kind).toBe('made');
    const s = readV3Status(f);
    expect(s.hold?.operation).toEqual({ kind: 'recorded', n: 1, txHash: TX });
    expect([s.records, s.cursor, s.finalSeen?.number]).toEqual(['found', { next: '42', day: '2026-12-09' }, '40']);
    let text = '';
    renderV3StatusText(s, { write: (t: string) => (text += t) });
    expect(text).toContain(`hold: ${HOLD}; operation: 1, ${TX}; last read: notResolved: pending`);
  });

  it('records that do not read back show as unreadable, and exit 1', () => {
    const f = folder();
    writeFileSync(join(f, 'maker-state.json'), '{"format":"made-up"}');
    const s = readV3Status(f);
    expect([s.records, v3StatusExitCode(s)]).toEqual(['unreadable', 1]);
  });
});

describe('v3 summary --month', () => {
  const fill = (identity: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ at: '2026-12-09T01:00:00.000Z', kind: 'fill', identity, blockNumber: '7', makerRisk: '100', takerRisk: '90', canonical: true, ...extra });

  it('counts a fill written twice once, keeps a dropped one apart, and lists a line it cannot place with its raw text', () => {
    const f = folder();
    const lines = [
      fill('a'),
      fill('a'),
      fill('b'),
      JSON.stringify({ at: '2026-12-09T01:01:00.000Z', kind: 'fillMarked', identity: 'b', canonical: false }),
      JSON.stringify({ at: '2026-12-09T01:02:00.000Z', kind: 'fillFinal', identity: 'a' }),
      '{"at":"2026-12-09T01:03:00.000Z","kind":"made-up kind"}',
    ];
    writeFileSync(join(f, dayFileName('2026-12-09')), `${lines.join('\n')}\n`);
    const s = readV3Summary(f, '2026-12');
    expect(s.counts.fill).toBe(3);
    expect(s.fills.map((r) => [r.identity, r.canonical, r.final, r.repeats])).toEqual([
      ['a', true, true, 1],
      ['b', false, false, 0],
    ]);
    expect(s.unplaced).toEqual([{ day: '2026-12-09', raw: '{"at":"2026-12-09T01:03:00.000Z","kind":"made-up kind"}', why: 'unknown kind "made-up kind"' }]);
    expect(v3SummaryExitCode(s)).toBe(1);
  });

  it('reads only the month named, and a clean month exits 0', () => {
    const f = folder();
    writeFileSync(join(f, dayFileName('2026-11-30')), `${fill('old')}\n`);
    writeFileSync(join(f, dayFileName('2026-12-01')), `${fill('new')}\n`);
    const s = readV3Summary(f, '2026-12');
    expect(s.fills.map((r) => r.identity)).toEqual(['new']);
    expect(v3SummaryExitCode(s)).toBe(0);
  });

  it('refuses a month that is not YYYY-MM', () => {
    for (const bad of ['2026-13', '2026-1', 'december', '2026-12-09']) expect(() => readV3Summary(folder(), bad)).toThrow(SummaryRefused);
  });
});

/** The cancel-held line parsed in process, its output kept from the terminal: the refusal it raises, or null. */
async function cancelHeldRefusal(args: string[]): Promise<unknown> {
  const v3 = v3Commands();
  const cancel = v3.commands.find((c) => c.name() === 'cancel-held');
  if (cancel === undefined) throw new Error('the v3 command has no cancel-held');
  cancel.exitOverride().configureOutput({ writeErr: () => undefined, writeOut: () => undefined });
  return v3.parseAsync(['cancel-held', ...args], { from: 'user' }).then(
    () => null,
    (e: unknown) => e,
  );
}

describe('v3 cancel-held takes no hash', () => {
  it('a typed hash as an argument: refused at the arguments, exit 1', async () => {
    const refusal = await cancelHeldRefusal(['-c', join(folder(), 'made-up.yaml'), TX]);
    expect(refusal).toBeInstanceOf(CommanderError);
    expect(refusal).toMatchObject({ code: 'commander.excessArguments', exitCode: 1, message: expect.stringContaining('too many arguments') });
  });

  it('a hash given as an option: refused at the arguments, exit 1', async () => {
    const refusal = await cancelHeldRefusal(['-c', join(folder(), 'made-up.yaml'), '--tx', TX]);
    expect(refusal).toBeInstanceOf(CommanderError);
    expect(refusal).toMatchObject({ code: 'commander.unknownOption', exitCode: 1, message: expect.stringContaining("unknown option '--tx'") });
  });
});

describe('v3 summary --month: settlements', () => {
  it("joins each fill to its game's gameEnded line, the first in the month, and leaves a fill with none unsettled", () => {
    const f = folder();
    const at = '2026-12-09T02:00:00.000Z';
    const ended = (net: string) => JSON.stringify({ at, kind: 'gameEnded', gameId: '777', status: 4, finalTip: '1002', fills: [{ identity: 'a', outcome: 2, result: 'won', net }] });
    const lines = [
      JSON.stringify({ at, kind: 'fill', identity: 'a', canonical: true }),
      JSON.stringify({ at, kind: 'fill', identity: 'b', canonical: true }),
      ended('99000'),
      ended('1'),
    ];
    writeFileSync(join(f, dayFileName('2026-12-09')), `${lines.join('\n')}\n`);
    const s = readV3Summary(f, '2026-12');
    expect(s.counts.gameEnded).toBe(2);
    expect(s.fills.map((r) => [r.identity, r.settlement])).toEqual([
      ['a', { outcome: 2, result: 'won', net: '99000' }],
      ['b', null],
    ]);
  });
});

describe("v3 summary --month: each fill's two fair chances, and a damaged day", () => {
  const at = '2026-12-09T01:00:00.000Z';
  const fillLine = (identity: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ at, kind: 'fill', identity, canonical: true, ...extra });
  const textOf = (s: V3Summary): string => {
    let out = '';
    renderV3SummaryText(s, { write: (t: string) => (out += t) });
    return out;
  };
  const rowOf = (text: string, identity: string): string => text.split('\n').find((l) => l.startsWith(`  2026-12-09 ${identity}:`)) ?? `no row for ${identity}`;
  const QUOTE_FAIR = { n: '23100', d: '46200' };
  const FIRST_OBSERVED = { passAt: at, source: 'feed', key: 'g-1', served: { homeLine: -3.5, homeOddsAmerican: -120, awayOddsAmerican: 100 }, stamps: { upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' }, fair: { n: '24000', d: '46000' } };

  it("a row prints its quote's fair chance and the reading first observed, as the line holds them, and the JSON keeps the line whole", () => {
    const f = folder();
    writeFileSync(join(f, dayFileName('2026-12-09')), `${fillLine('a', { quoteFair: QUOTE_FAIR, firstObserved: FIRST_OBSERVED })}\n`);
    const s = readV3Summary(f, '2026-12');
    expect(rowOf(textOf(s), 'a')).toContain(`; quoteFair 23100/46200; firstObserved fair 24000/46000, source feed, passAt ${at}; canonical`);
    let json = '';
    renderV3SummaryJson(s, { write: (t: string) => (json += t) });
    expect(JSON.parse(json)).toMatchObject({ schemaVersion: 1, summary: { damagedDays: [], fills: [{ identity: 'a', fields: { quoteFair: QUOTE_FAIR, firstObserved: FIRST_OBSERVED } }] } });
    expect(v3SummaryExitCode(s)).toBe(0);
  });

  it('each reason a line holds for no fair chance or no reading is printed as the line holds it', () => {
    const f = folder();
    const cases: Array<[unknown, unknown, string]> = [
      [{ unavailable: 'quoteNotInLog', daysLookedBack: 31 }, { passAt: at, unavailable: 'marketUnknown' }, `quoteFair unavailable quoteNotInLog, daysLookedBack 31; firstObserved unavailable marketUnknown, passAt ${at}`],
      [{ unavailable: 'quoteFairUnreadable' }, { passAt: at, unavailable: 'gameNotRead' }, `quoteFair unavailable quoteFairUnreadable; firstObserved unavailable gameNotRead, passAt ${at}`],
      [{ unavailable: 'quoteDayUnreadable', day: '2026-12-08' }, { passAt: at, unavailable: 'feedUnavailable', answer: 'notFound' }, `quoteFair unavailable quoteDayUnreadable, day 2026-12-08; firstObserved unavailable feedUnavailable, passAt ${at}, answer notFound`],
      [QUOTE_FAIR, { passAt: at, unavailable: 'numbersMissing', served: {} }, `quoteFair 23100/46200; firstObserved unavailable numbersMissing, passAt ${at}, served {}`],
      [QUOTE_FAIR, { passAt: at, unavailable: 'lineNotPresent', served: { homeLine: -4 } }, `quoteFair 23100/46200; firstObserved unavailable lineNotPresent, passAt ${at}, served {"homeLine":-4}`],
      [QUOTE_FAIR, { passAt: at, unavailable: 'priceRefused', refusal: 'LINE_NOT_TENTHS', served: { homeLine: -3.55 } }, `quoteFair 23100/46200; firstObserved unavailable priceRefused, passAt ${at}, refusal LINE_NOT_TENTHS, served {"homeLine":-3.55}`],
    ];
    writeFileSync(join(f, dayFileName('2026-12-09')), `${cases.map(([quoteFair, firstObserved], i) => fillLine(`r${i}`, { quoteFair, firstObserved })).join('\n')}\n`);
    const text = textOf(readV3Summary(f, '2026-12'));
    expect(cases.map((_, i) => rowOf(text, `r${i}`).includes(`; ${cases[i]?.[2] ?? 'no case'}; canonical`))).toEqual(cases.map(() => true));
  });

  it('an older line that holds neither says that each was not recorded, and is not an error', () => {
    const f = folder();
    writeFileSync(join(f, dayFileName('2026-12-09')), `${fillLine('old')}\n`);
    const s = readV3Summary(f, '2026-12');
    expect(rowOf(textOf(s), 'old')).toContain('; quoteFair not recorded; firstObserved not recorded; canonical');
    expect([s.unplaced, v3SummaryExitCode(s)]).toEqual([[], 0]);
  });

  it("a month with one damaged day: the table lists that day and why, exits 1, and still shows the other days' rows; an error of the file system itself still throws", () => {
    const f = folder();
    writeFileSync(join(f, dayFileName('2026-12-08')), `${fillLine('before')}\n`);
    writeFileSync(join(f, `${dayFileName('2026-12-09')}.gz`), 'not gzip');
    writeFileSync(join(f, dayFileName('2026-12-10')), `${fillLine('after')}\n`);
    const s = readV3Summary(f, '2026-12');
    expect([s.fills.map((r) => r.identity), s.damagedDays, v3SummaryExitCode(s)]).toEqual([['before', 'after'], [{ day: '2026-12-09', why: 'will not decompress: incorrect header check' }], 1]);
    expect(textOf(s)).toContain('days not read: 1\n  2026-12-09: will not decompress: incorrect header check\n');
    rmSync(join(f, `${dayFileName('2026-12-09')}.gz`));
    mkdirSync(join(f, `${dayFileName('2026-12-09')}.gz`));
    expect(() => readV3Summary(f, '2026-12')).toThrow(/EISDIR/);
  });
});
