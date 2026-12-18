import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUnits, type Address } from 'viem';
import { afterAll, describe, expect, it } from 'vitest';

import type { LineKey } from '../chain/index.js';
import { HAND_STEP } from '../hold/release.js';
import { withCandidate, type LineBook } from '../policy/ledger.js';
import { checkMoney } from '../policy/money.js';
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
const MADE_UP_ACCOUNT: Address = '0x1111111111111111111111111111111111111111';

/** A made-up market contract address, one digit repeated, and a line on it. */
const SPREAD: Address = '0x3333333333333333333333333333333333333333';
const LINE: LineKey = { gameId: 105n, scorer: SPREAD, lineTicks: -35 };

/** An approval far above any case's need. */
const AMPLE = 1_000_000_000n;

/** The coin's decimals, as the maker's set read admits it. */
const COIN_DECIMALS = 6;

/** A balance hold's answer for the made-up account: a need of 3.25, a reserve of 1, and the balance given. */
function balanceHeldAt(balance: bigint) {
  return { kind: 'heldByBalance' as const, need: 3_250_000n, reserve: 1_000_000n, balance, account: MADE_UP_ACCOUNT };
}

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
      ['held', 'balance: holding back quotes. The wallet has 2.000001 USDC. Everything it wants out could take 3.25, and 1 is kept in reserve. Send 2.249999 USDC or more to 0x1111111111111111111111111111111111111111. The held quotes go out by themselves.'],
    ]);
  });

  it('report a balance release as its line, with the balance the pass read, and write both events with the fields they had', () => {
    const { writer, read } = records();
    const report = reports();
    const episodes = new Episodes(writer, report.command, () => 0, { write: () => true });
    episodes.held('balance', 'account', { need: '3250000', reserve: '1000000', balance: '2000001' }, balanceHeldAt(2_000_001n));
    episodes.released('balance', 'account', { balance: 15_000_000n });
    episodes.released('balance', 'account', { balance: 16_000_000n });
    expect(report.read().slice(1)).toEqual([['released', 'balance: no longer holding back quotes. The wallet has 15 USDC.']]);
    expect(read().filter((e) => e.kind === 'held')).toEqual([
      { at: '2026-12-02T01:46:00.000Z', kind: 'held', hold: 'balance', key: 'account', state: 'held', need: '3250000', reserve: '1000000', balance: '2000001' },
      { at: '2026-12-02T01:46:00.000Z', kind: 'held', hold: 'balance', key: 'account', state: 'released' },
    ]);
  });

  it('name an amount to send that is exactly enough: the wallet with it added fits the money check that held, and one unit less does not', () => {
    const { writer } = records();
    const report = reports();
    const episodes = new Episodes(writer, report.command, () => 0, { write: () => true });
    const empty: LineBook = { line: LINE, risk: [0n, 0n], profit: [0n, 0n], notFinalProfit: [0n, 0n], outstanding: [0n, 0n], held: 0n };
    const books = [withCandidate(empty, 0, 200_000n)];
    const money = { balance: 1_150_000n, allowance: AMPLE, reserve: 1_000_000n };
    const answer = checkMoney(books, money);
    expect(answer).toEqual({ kind: 'heldByBalance', need: 200_000n, reserve: 1_000_000n, balance: 1_150_000n });
    if (answer.kind !== 'heldByBalance') return;
    episodes.held('balance', 'account', {}, { ...answer, account: MADE_UP_ACCOUNT });
    const [[, line = ''] = []] = report.read();
    expect(line).toBe('balance: holding back quotes. The wallet has 1.15 USDC. Everything it wants out could take 0.2, and 1 is kept in reserve. Send 0.05 USDC or more to 0x1111111111111111111111111111111111111111. The held quotes go out by themselves.');
    const short = parseUnits(/Send (\S+) USDC/.exec(line)?.[1] ?? 'none', COIN_DECIMALS);
    expect(checkMoney(books, { ...money, balance: money.balance + short }).kind).toBe('fits');
    expect(checkMoney(books, { ...money, balance: money.balance + short - 1n })).toEqual({ ...answer, balance: money.balance + short - 1n });
  });

  it('report a balance hold again only once a day has passed, with the numbers of the pass that finds it due', () => {
    const { writer } = records();
    const report = reports();
    const clock = { ms: 0 };
    const episodes = new Episodes(writer, report.command, () => clock.ms, { write: () => true });
    episodes.held('balance', 'account', {}, balanceHeldAt(2_000_001n));
    clock.ms = DAY_MS - 1;
    episodes.held('balance', 'account', {}, balanceHeldAt(1_500_000n));
    clock.ms = DAY_MS;
    episodes.held('balance', 'account', {}, balanceHeldAt(999_999n));
    expect(report.read()).toEqual([
      ['held', 'balance: holding back quotes. The wallet has 2.000001 USDC. Everything it wants out could take 3.25, and 1 is kept in reserve. Send 2.249999 USDC or more to 0x1111111111111111111111111111111111111111. The held quotes go out by themselves.'],
      ['held', 'balance: holding back quotes. The wallet has 0.999999 USDC. Everything it wants out could take 3.25, and 1 is kept in reserve. Send 3.250001 USDC or more to 0x1111111111111111111111111111111111111111. The held quotes go out by themselves.'],
    ]);
  });

  it('report an allowance hold and its end as their lines, with what all the pass wants out could draw and the approval it read', () => {
    const { writer, read } = records();
    const report = reports();
    const episodes = new Episodes(writer, report.command, () => 0, { write: () => true });
    episodes.held('allowance', 'account', { counted: '9000000', allowance: '7250000' }, { kind: 'heldByAllowance', counted: 12_000_000n, allowance: 7_250_000n });
    episodes.released('allowance', 'account', { allowance: 12_000_001n });
    expect(report.read()).toEqual([
      ['held', "allowance: holding back quotes. Everything it wants out could draw 12 USDC and the approval has 7.25 left. Raise the approval to 12 USDC or more with the by-hand tool's approve command. The held quotes go out by themselves."],
      ['released', 'allowance: no longer holding back quotes. The approval has 12.000001 USDC left.'],
    ]);
    expect(read().filter((e) => e.kind === 'held')).toEqual([
      { at: '2026-12-02T01:46:00.000Z', kind: 'held', hold: 'allowance', key: 'account', state: 'held', counted: '9000000', allowance: '7250000' },
      { at: '2026-12-02T01:46:00.000Z', kind: 'held', hold: 'allowance', key: 'account', state: 'released' },
    ]);
  });

  it('report no other hold or its end, and keep the line of the hold after lost records', () => {
    const { writer } = records();
    const report = reports();
    const episodes = new Episodes(writer, report.command, () => 0, { write: () => true });
    for (const hold of ['floor', 'budget', 'version', 'registration', 'stale'] as const) {
      episodes.held(hold, 'key', {});
      episodes.released(hold, 'key');
    }
    episodes.recordsHeld('h-1', 'nothing read yet');
    expect(report.read()).toEqual([['held', `records lost: hold h-1; ended only by ${HAND_STEP}; last read: nothing read yet`]]);
  });
});
