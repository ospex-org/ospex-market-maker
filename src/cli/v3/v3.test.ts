import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress, type Address, type Hex } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';

import { claimOperation, recordTransaction } from '../../hold/journal.js';
import { dayFileName } from '../../records/index.js';
import { saveState, type MakerState } from '../../state/v3/index.js';
import { readV3Status, renderV3StatusText, v3StatusExitCode } from './status.js';
import { readV3Summary, SummaryRefused, v3SummaryExitCode } from './summary.js';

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

describe('v3 cancel-held takes no hash', () => {
  const cli = join(process.cwd(), 'src', 'cli', 'index.ts');
  const run = (args: string[]): { status: number | null; stderr: string } => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', cli, 'v3', 'cancel-held', ...args], { encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, stderr: r.stderr };
  };

  it('a typed hash as an argument: refused at the arguments, exit 1', () => {
    const f = folder();
    mkdirSync(join(f, 'x'));
    const r = run(['-c', join(f, 'x', 'made-up.yaml'), TX]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('too many arguments');
  });

  it('a hash given as an option: refused at the arguments, exit 1', () => {
    const r = run(['-c', join(folder(), 'made-up.yaml'), '--tx', TX]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown option '--tx'");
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
