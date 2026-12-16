import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { EventWriter } from '../records/index.js';
import { DAY_MS } from './limits.js';
import { Episodes, runReport } from './episodes.js';

const folders: string[] = [];
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

/** A writer in a folder of its own, and the events it wrote, read back in order. */
function records() {
  const folder = mkdtempSync(join(tmpdir(), 'loop-episodes-'));
  folders.push(folder);
  const writer = new EventWriter(folder, () => new Date('2026-12-02T01:46:00.000Z'));
  const read = (): Array<Record<string, unknown>> =>
    readdirSync(folder)
      .flatMap((f) => readFileSync(join(folder, f), 'utf8').split('\n'))
      .filter((l) => l !== '')
      .map((l): Record<string, unknown> => JSON.parse(l));
  return { writer, read };
}

const node = process.execPath;

describe('the episodes', () => {
  it('write a quiet feed once, again only a day later, and its end once', () => {
    const { writer, read } = records();
    const clock = { ms: 0 };
    const lines: string[] = [];
    const episodes = new Episodes(writer, null, () => clock.ms, { write: (t: string) => lines.push(t) });
    episodes.notWorking('feed', 'odds read failed');
    clock.ms = DAY_MS - 1;
    episodes.notWorking('feed', 'odds read failed');
    clock.ms = DAY_MS;
    episodes.notWorking('feed', 'odds read failed');
    episodes.working('feed');
    episodes.working('feed');
    expect(read().map((e) => [e.kind, e.state])).toEqual([
      ['notWorking', 'not working'],
      ['notWorking', 'not working'],
      ['notWorking', 'working'],
    ]);
    expect(lines).toEqual(['not working: feed: odds read failed\n', 'not working: feed: odds read failed\n']);
  });

  it('write a hold once per key and its release once, and nothing for a release with no hold', () => {
    const { writer, read } = records();
    const episodes = new Episodes(writer, null, () => 0, { write: () => true });
    episodes.released('floor', 'line a');
    episodes.held('floor', 'line a', { floor: '1796176800' });
    episodes.held('floor', 'line a', { floor: '1796176800' });
    episodes.held('floor', 'line b', { floor: '1796176800' });
    episodes.released('floor', 'line a');
    expect(read().map((e) => [e.hold, e.key, e.state])).toEqual([
      ['floor', 'line a', 'held'],
      ['floor', 'line b', 'held'],
      ['floor', 'line a', 'released'],
    ]);
    expect(episodes.openHolds('floor')).toEqual(['line b']);
  });
});

describe('the report command', () => {
  it('runs once with no shell, its kind and one line after its own arguments, and records its exit status', () => {
    const { writer, read } = records();
    runReport([node, '-e', 'process.exit(process.argv[1] === "held" && process.argv[2] === "balance: two lines" ? 3 : 4)'], 'held', 'balance: two\nlines', writer);
    expect(read()).toMatchObject([{ kind: 'reported', report: 'held', status: 3, error: null }]);
  });

  it('records a program that cannot start by its error code, and does not try it again', () => {
    const { writer, read } = records();
    runReport([join(tmpdir(), 'no-such-report-program-here')], 'working', 'chain', writer);
    expect(read()).toMatchObject([{ kind: 'reported', report: 'working', status: null, error: 'ENOENT' }]);
  });

  it('runs nothing and records nothing with no command set', () => {
    const { writer, read } = records();
    runReport(null, 'working', 'chain', writer);
    expect(read()).toEqual([]);
  });
});

/** A report command of the test's own: it appends the kind and the line it is given to the file named, one JSON list a line. */
const RECORD_REPORT = "require('node:fs').appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + '\\n')";

/** An account made up for these cases, one digit repeated: it is no one's. */
const MADE_UP_ACCOUNT = '0x1111111111111111111111111111111111111111';

/** A report command that records into a file of its own, and each report it was given, read back in order as its kind and line. */
function reports() {
  const folder = mkdtempSync(join(tmpdir(), 'loop-reports-'));
  folders.push(folder);
  const file = join(folder, 'reports.txt');
  const read = (): string[][] =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((l) => l !== '')
          .map((l): string[] => JSON.parse(l))
      : [];
  return { command: [node, '-e', RECORD_REPORT, file], read };
}

describe("the money holds' reports", () => {
  it('report a balance hold as its line, with the numbers the money check held on', () => {
    const { writer } = records();
    const report = reports();
    const episodes = new Episodes(writer, report.command, () => 0, { write: () => true });
    episodes.held('balance', 'account', { need: '3250000', reserve: '1000000', balance: '2000001' }, { kind: 'heldByBalance', need: 3_250_000n, reserve: 1_000_000n, balance: 2_000_001n, account: MADE_UP_ACCOUNT });
    expect(report.read()).toEqual([
      ['held', 'balance: not signing new quotes. The wallet has 2.000001 USDC. Open quotes could take 3.25, and 1 is kept in reserve. Send 2.249999 USDC or more to 0x1111111111111111111111111111111111111111. Quoting resumes by itself.'],
    ]);
  });
});
