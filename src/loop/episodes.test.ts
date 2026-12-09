import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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
