import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { applyPlants, baselineFaults, baselineOf, collect, differingFiles, manifestFaults, manifestOf, partsFaults, partsOf, receiptOf, rowLine, rowLines } from './manifest.js';
import type { Identity, Manifest, Receipt, RowResult, Totals } from './manifest.js';
import { CLASSES, CREDITED, equalsBaseline, FAULT, firstFailure, firstFailureShown, framesOf, greenFaults, observePlanted, RED_ELSEWHERE, reportOf, sha256, typecheckErrors, typecheckFaults } from './observe.js';
import type { CaseSeen, Declared, Ending, Expected, Failure, ModuleSeen, Report, Row, SuiteSeen } from './observe.js';
import { FIXTURES_DIR, REPORT_VARIABLE, REPORTER_FILE, VITEST_BIN } from './reporter.js';

const ROOT = '/work/tree';
const FILE = 'tests/rig/cap.rig.ts';
const OTHER = 'tests/rig/two.rig.ts';
const CASE = 'the cap > a standing quote still fills after the trip';
const NEXT = 'the cap > a later case';
const SUITE = 'the cap > a suite';
const ASSERTION = 'AssertionError';
const AT = `${FILE}:37`;
const CALLED = `${FILE}:66`;
const GREEN: Ending = { exit: 0, signal: null, cutoff: false, spawnError: null };
const RED: Ending = { exit: 1, signal: null, cutoff: false, spawnError: null };
const WITNESS: Failure = { file: FILE, test: CASE, error: ASSERTION, frames: [AT, CALLED] };
const PAPERS = 'tests/breaks';
const HOOK = { file: FILE, error: 'Error', frames: ['src/records/index.ts:102', AT] };
const FIXTURE_RUN_LIMIT_MS = 60_000;
const N1_10_FILE = 'src/locks/locks.test.ts';
const N1_10_CASE = 'the account lock > recovery after a kill, 2 starts released together at the link: exactly one enters, every other names the winner';
const AT_ITS_ASSERTION: Failure = { file: N1_10_FILE, test: N1_10_CASE, error: ASSERTION, frames: [`${N1_10_FILE}:153`] };
const AT_ITS_TIME_LIMIT: Failure = { file: N1_10_FILE, test: N1_10_CASE, error: 'Error', frames: [`${N1_10_FILE}:138`] };

function passed(name: string): CaseSeen {
  return { name, mode: 'run', fails: false, state: 'passed', errors: [] };
}

function failed(name: string, error = ASSERTION, frames = [AT, CALLED], message = 'expected 1 to be 2'): CaseSeen {
  return { name, mode: 'run', fails: false, state: 'failed', errors: [{ name: error, message, frames }] };
}

function report(cases: CaseSeen[], file = FILE): Report {
  return { reason: cases.some((item) => item.state === 'failed') ? 'failed' : 'passed', unhandled: [], modules: [{ file, errors: [], suites: [], cases }] };
}

function row(change: Partial<Row> = {}): Row {
  return { id: 'R1', config: 'rig', tests: [FILE], sites: [], typecheck: [], witnesses: [WITNESS], ...change };
}

const NONE: Declared = { specError: null, allowedHook: null };

function line(id: string, rowClass: Expected['rowClass'], change: Partial<Expected> = {}): Expected {
  return { id, rowClass, first: [], ...NONE, ...change };
}

function lineOf(rowClass: string, first: unknown): string {
  return JSON.stringify({ rows: [{ id: 'N1-10', class: rowClass, first }] });
}

const TWO_WAYS = lineOf(RED_ELSEWHERE, [AT_ITS_ASSERTION, AT_ITS_TIME_LIMIT]);

function n110Result(first: Failure | null, rowClass: RowResult['rowClass'] = RED_ELSEWHERE): RowResult {
  return { id: 'N1-10', rowClass, first, credited: false, faults: [] };
}

function hookRun(file: string, frames: string[], cases: CaseSeen[]): ModuleSeen {
  return { file, errors: [{ name: 'Error', message: 'h', frames }], suites: [], cases };
}

const OWN = [`${FILE} > ${CASE}`, `${FILE} > ${NEXT}`].sort();
const GREEN_REPORT = report([passed(CASE), passed(NEXT)]);

function suited(suite: SuiteSeen): Report {
  return { ...GREEN_REPORT, modules: [{ file: FILE, errors: [], suites: [suite], cases: [passed(CASE), passed(NEXT)] }] };
}
const RED_REPORT = report([failed(CASE), passed(NEXT)]);

function only(faults: string[], fault: string): void {
  expect(faults.length).toBeGreaterThan(0);
  expect(faults.every((item) => item.startsWith(fault))).toBe(true);
}

describe('frames', () => {
  it('reads POSIX, Windows and file URL frames under the root, innermost first', () => {
    const stack = ['AssertionError: x', `    at ${ROOT}/${AT}:9`, `    at fn (${ROOT}/${CALLED}:5)`, `    at file://${ROOT}/src/loop/pass.ts:806:3`].join('\n');
    expect(framesOf(stack, ROOT)).toEqual([AT, CALLED, 'src/loop/pass.ts:806']);
    expect(framesOf('    at fn (C:\\work\\tree\\src\\a.ts:3:1)', 'C:\\work\\tree')).toEqual(['src/a.ts:3']);
    expect(framesOf('    at file:///C:/work/tree/src/a.ts:3:1', 'C:/work/tree')).toEqual(['src/a.ts:3']);
  });

  it('drops a dependency frame, a frame outside the tree and a line with no frame', () => {
    const stack = [`    at ${ROOT}/node_modules/@vitest/runner/dist/index.js:1:1`, '    at /elsewhere/courier/tests/support/rig.ts:4:2', '    at new Promise (<anonymous>)', `    at ${ROOT}/${AT}:9`].join('\n');
    expect(framesOf(stack, ROOT)).toEqual([AT]);
  });
});

describe("the reporter's file", () => {
  const raw = (file: string, state = 'failed'): string =>
    JSON.stringify({ reason: 'failed', unhandled: [], modules: [{ file: `${ROOT}/${file}`, errors: [], suites: [], cases: [{ name: CASE, mode: 'run', fails: false, state, errors: [{ name: ASSERTION, message: 'm', stack: `at ${ROOT}/${AT}:1` }] }] }] });

  it('reads every file, case and error, with frames', () => {
    expect(reportOf(raw(FILE), ROOT)).toEqual(report([failed(CASE, ASSERTION, [AT], 'm')]));
  });

  it('refuses a file outside the tree, and a case with no state', () => {
    expect(() => reportOf(raw('../other/tests/rig/cap.rig.ts'), ROOT)).toThrow(/not a file of the tree/);
    expect(() => reportOf(raw(FILE, ''), ROOT)).toThrow(/state: not a text/);
  });

  it('refuses a case that does not say whether it declares that it fails, and a file with no list of suites', () => {
    expect(() => reportOf(raw(FILE).replace('"fails":false,', ''), ROOT)).toThrow(/fails: not true or false/);
    expect(() => reportOf(raw(FILE).replace('"suites":[],', ''), ROOT)).toThrow(/suites: not a list/);
  });
});

describe('a green phase', () => {
  it('holds when every case of exactly the row files passed, exit 0, as in the own green', () => {
    expect(greenFaults('own green', GREEN, GREEN_REPORT, [FILE], null)).toEqual([]);
    expect(greenFaults('restored green', GREEN, GREEN_REPORT, [FILE], OWN)).toEqual([]);
    expect(greenFaults('own green', GREEN, suited({ name: SUITE, mode: 'run', fails: false }), [FILE], null)).toEqual([]);
  });

  it.each([
    ['a skipped case', report([{ ...passed(CASE), mode: 'skip', state: 'skipped' }, passed(NEXT)]), GREEN, FAULT.skipped],
    ['a todo case', report([{ ...passed(CASE), mode: 'todo', state: 'skipped' }, passed(NEXT)]), GREEN, FAULT.todo],
    ['an only case', report([{ ...passed(CASE), mode: 'only' }, passed(NEXT)]), GREEN, FAULT.only],
    ['an expected failure, which Vitest reports as passed', report([{ ...passed(CASE), fails: true }, passed(NEXT)]), GREEN, FAULT.expectedFailure],
    ['a skipped suite', suited({ name: SUITE, mode: 'skip', fails: false }), GREEN, FAULT.skipped],
    ['a todo suite', suited({ name: SUITE, mode: 'todo', fails: false }), GREEN, FAULT.todo],
    ['an only suite', suited({ name: SUITE, mode: 'only', fails: false }), GREEN, FAULT.only],
    ['a suite declared to fail', suited({ name: SUITE, mode: 'run', fails: true }), GREEN, FAULT.expectedFailure],
    ['a skipped state', report([{ ...passed(CASE), state: 'skipped' }, passed(NEXT)]), GREEN, FAULT.skipped],
    ['a pending case', report([{ ...passed(CASE), state: 'pending' }, passed(NEXT)]), GREEN, FAULT.pending],
    ['a failed hook', { ...GREEN_REPORT, modules: [{ file: FILE, errors: [{ name: 'Error', message: 'h', frames: [AT] }], suites: [], cases: [passed(CASE), passed(NEXT)] }] }, GREEN, FAULT.hook],
    ['an unhandled error', { ...GREEN_REPORT, unhandled: [{ name: 'Error', message: 'u', frames: [] }] }, GREEN, FAULT.unhandled],
    ['an interrupted run', { ...GREEN_REPORT, reason: 'interrupted' }, GREEN, FAULT.interrupted],
    ['a file of the row missing', { ...GREEN_REPORT, modules: [] }, GREEN, FAULT.selection],
    ['a file not of the row', { ...GREEN_REPORT, modules: [...GREEN_REPORT.modules, { file: OTHER, errors: [], suites: [], cases: [passed(CASE)] }] }, GREEN, FAULT.selection],
    ['a failed case', RED_REPORT, RED, FAULT.notPassed],
    ['exit 1 with every case passed', GREEN_REPORT, RED, FAULT.exit],
    ['no case', report([]), GREEN, FAULT.noTests],
    ['a cut-off run', GREEN_REPORT, { ...GREEN, cutoff: true }, FAULT.hung],
    ['a signal', GREEN_REPORT, { ...GREEN, exit: null, signal: 'SIGKILL' }, FAULT.signal],
    ['a run that never started', GREEN_REPORT, { ...GREEN, spawnError: 'ENOENT' }, FAULT.spawn],
  ])('refuses %s', (_, seen, ended, fault) => {
    only(greenFaults('own green', ended, seen, [FILE], null), fault);
  });

  it('refuses no report, and a restored green whose cases are not the own green', () => {
    only(greenFaults('own green', GREEN, null, [FILE], null), FAULT.noReport);
    only(greenFaults('restored green', GREEN, report([passed(CASE)]), [FILE], OWN), FAULT.cases);
  });
});

describe('the planted phase', () => {
  it('is red when the required witness is found: its case failed first on its assertion, at its frames', () => {
    expect(observePlanted(row(), NONE, RED, RED_REPORT, OWN)).toMatchObject({ rowClass: 'red', faults: [], found: [true] });
  });

  it('is survived when every case passed, exit 0', () => {
    expect(observePlanted(row(), NONE, GREEN, GREEN_REPORT, OWN)).toMatchObject({ rowClass: 'survived', faults: [] });
  });

  it.each([
    ['another assertion in the same case', report([failed(CASE, ASSERTION, [`${FILE}:40`, CALLED]), passed(NEXT)])],
    ['a throw in the same case', report([failed(CASE, 'Error'), passed(NEXT)])],
    ["another case of the file failed, the witness's case passed", report([passed(CASE), failed(NEXT)])],
    ['the right words in the message and the wrong frames', report([failed(CASE, ASSERTION, [CALLED], `AssertionError at ${AT}`), passed(NEXT)])],
  ])('is red elsewhere, uncredited, for %s', (_, seen) => {
    expect(observePlanted(row(), NONE, RED, seen, OWN)).toMatchObject({ rowClass: 'red-elsewhere', faults: [] });
  });

  it("is red elsewhere for the witness's title and assertion in another file", () => {
    const both = row({ tests: [FILE, OTHER] });
    const seen: Report = { reason: 'failed', unhandled: [], modules: [{ file: FILE, errors: [], suites: [], cases: [passed(CASE), passed(NEXT)] }, { file: OTHER, errors: [], suites: [], cases: [failed(CASE)] }] };
    const own = [...OWN, `${OTHER} > ${CASE}`].sort();
    expect(observePlanted(both, NONE, RED, seen, own)).toMatchObject({ rowClass: 'red-elsewhere', found: [false] });
  });

  it('is red elsewhere when one of two required witnesses is missing, and red when both are found', () => {
    const two = row({ witnesses: [WITNESS, { ...WITNESS, test: NEXT }] });
    expect(observePlanted(two, NONE, RED, RED_REPORT, OWN)).toMatchObject({ rowClass: 'red-elsewhere', found: [true, false] });
    expect(observePlanted(two, NONE, RED, report([failed(CASE), failed(NEXT)]), OWN)).toMatchObject({ rowClass: 'red', found: [true, true] });
  });

  it('refuses a log made to look red: a nonzero exit while every case passed', () => {
    only(observePlanted(row(), NONE, RED, GREEN_REPORT, OWN).faults, FAULT.exit);
    expect(observePlanted(row(), NONE, RED, GREEN_REPORT, OWN).rowClass).toBeNull();
  });

  it.each([
    ['exit 0 with a failed case', RED_REPORT, GREEN, FAULT.exit],
    ['a failed hook it does not declare', { ...RED_REPORT, modules: [{ file: FILE, errors: [{ name: 'Error', message: 'h', frames: [AT] }], suites: [], cases: [failed(CASE), passed(NEXT)] }] }, RED, FAULT.hook],
    ['a skipped case', report([failed(CASE), { ...passed(NEXT), mode: 'skip', state: 'skipped' }]), RED, FAULT.skipped],
    ['a witness case declared to fail', report([{ ...failed(CASE), fails: true }, passed(NEXT)]), RED, FAULT.expectedFailure],
    ['a cut-off run', RED_REPORT, { ...RED, cutoff: true }, FAULT.hung],
    ['cases that are not the own green', report([failed(CASE)]), RED, FAULT.cases],
  ])('is invalid, with no class, for %s', (_, seen, ended, fault) => {
    const observed = observePlanted(row(), NONE, ended, seen, OWN);
    only(observed.faults, fault);
    expect(observed.rowClass).toBeNull();
  });


  const skipped = [{ ...passed(CASE), state: 'skipped' }, { ...passed(NEXT), state: 'skipped' }];
  const skippedAll = (frames: string[]): Report => ({ reason: 'failed', unhandled: [], modules: [hookRun(FILE, frames, skipped)] });

  it('is a spec error only when its declared diagnostic is exactly what ran, and never credited as red', () => {
    const declared = { ...NONE, specError: { hook: HOOK } };
    expect(observePlanted(row({ witnesses: [] }), declared, RED, skippedAll(HOOK.frames), OWN)).toMatchObject({ rowClass: 'spec-error', faults: [] });
    const other = observePlanted(row({ witnesses: [] }), declared, RED, skippedAll([AT]), OWN);
    expect(other.rowClass).toBeNull();
    expect(other.faults.filter((fault) => fault.startsWith(FAULT.hook))).toHaveLength(1);
    expect(other.faults.filter((fault) => !fault.startsWith(FAULT.hook) && !fault.startsWith(FAULT.skipped))).toEqual([]);
    const first = { ...NONE, specError: { first: WITNESS } };
    expect(observePlanted(row(), first, RED, RED_REPORT, OWN)).toMatchObject({ rowClass: 'spec-error', found: [true] });
    expect(observePlanted(row(), first, RED, report([failed(CASE, ASSERTION, [CALLED]), passed(NEXT)]), OWN)).toMatchObject({ rowClass: 'red-elsewhere' });
  });

  it('is red with an allowed hook in another file when the witness is found there, and invalid for any other hook', () => {
    const both = row({ tests: [OTHER, FILE] });
    const own = [...OWN, `${OTHER} > ${CASE}`, `${OTHER} > ${NEXT}`].sort();
    const allowed = { ...NONE, allowedHook: { ...HOOK, file: OTHER, skipped: 2 } };
    const seen = (frames: string[]): Report => ({ reason: 'failed', unhandled: [], modules: [hookRun(OTHER, frames, skipped), { file: FILE, errors: [], suites: [], cases: [failed(CASE), passed(NEXT)] }] });
    expect(observePlanted(both, allowed, RED, seen(HOOK.frames), own)).toMatchObject({ rowClass: 'red', faults: [], found: [true] });
    const undeclared = observePlanted(both, NONE, RED, seen(HOOK.frames), own);
    expect(undeclared.rowClass).toBeNull();
    expect(undeclared.faults.filter((fault) => fault.startsWith(FAULT.hook))).toHaveLength(1);
    expect(undeclared.faults.filter((fault) => !fault.startsWith(FAULT.hook) && !fault.startsWith(FAULT.skipped))).toEqual([]);
    const another = observePlanted(both, allowed, RED, seen([AT]), own);
    expect(another.rowClass).toBeNull();
    expect(another.faults.filter((fault) => fault.startsWith(FAULT.hook))).toHaveLength(1);
    const twice: Report = { ...seen(HOOK.frames), modules: [{ ...hookRun(OTHER, HOOK.frames, skipped), errors: [{ name: 'Error', message: 'h', frames: HOOK.frames }, { name: 'Error', message: 'h', frames: HOOK.frames }] }, { file: FILE, errors: [], suites: [], cases: [failed(CASE), passed(NEXT)] }] };
    expect(observePlanted(both, allowed, RED, twice, own).rowClass).toBeNull();
  });

  it('refuses an allowed hook that skipped another count of cases than its declared one', () => {
    const both = row({ tests: [OTHER, FILE] });
    const own = [...OWN, `${OTHER} > ${CASE}`, `${OTHER} > ${NEXT}`].sort();
    const seen: Report = { reason: 'failed', unhandled: [], modules: [hookRun(OTHER, HOOK.frames, skipped), { file: FILE, errors: [], suites: [], cases: [failed(CASE), passed(NEXT)] }] };
    for (const count of [1, 3]) {
      const observed = observePlanted(both, { ...NONE, allowedHook: { ...HOOK, file: OTHER, skipped: count } }, RED, seen, own);
      expect(observed.rowClass).toBeNull();
      expect(observed.faults.filter((fault) => fault.startsWith(FAULT.hook))).toEqual([`${FAULT.hook}: planted: ${OTHER}: the declared hook skipped 2 cases, not ${count}`]);
    }
    const oneRan: Report = { ...seen, modules: [hookRun(OTHER, HOOK.frames, [skipped[0] ?? passed(CASE), passed(NEXT)]), { file: FILE, errors: [], suites: [], cases: [failed(CASE), passed(NEXT)] }] };
    expect(observePlanted(both, { ...NONE, allowedHook: { ...HOOK, file: OTHER, skipped: 2 } }, RED, oneRan, own).rowClass).toBeNull();
  });
});

describe("the typecheck's result", () => {
  it('is the error codes and places, sorted, whatever the order and the exit', () => {
    const output = ["src/b.ts(9,2): error TS6133: 'x' is declared but its value is never read.", 'src/a.ts(3,1): error TS2367: no overlap.', 'Found 2 errors.'].join('\n');
    expect(typecheckErrors(output)).toEqual(['TS2367 src/a.ts:3', 'TS6133 src/b.ts:9']);
    expect(typecheckErrors(output.split('\n').reverse().join('\n'))).toEqual(typecheckErrors(output));
    expect(typecheckErrors('')).toEqual([]);
  });

  const PHASE = 'planted typecheck';
  const OUTPUT = ["src/b.ts(9,2): error TS6133: 'x' is declared but its value is never read.", 'src/a.ts(3,1): error TS2367: no overlap.'].join('\n');
  const REQUIRED = ['TS2367 src/a.ts:3', 'TS6133 src/b.ts:9'];
  const ERRORS_EXIT: Ending = { ...GREEN, exit: 2 };
  const UNREAD = "error TS5058: The specified path does not exist: 'tsconfig.rig.json'.";

  it('holds at exit 0 with no error when none is required, and at another exit with exactly the required errors', () => {
    expect(typecheckFaults(PHASE, GREEN, '', [])).toEqual([]);
    expect(typecheckFaults(PHASE, ERRORS_EXIT, OUTPUT, REQUIRED)).toEqual([]);
  });

  it.each([
    ['an error line it does not read, where no error is required', { ...GREEN, exit: 1 }, UNREAD, []],
    ['a failed exit with nothing printed', { ...GREEN, exit: 1 }, '', []],
    ['an error line it does not read beside the required ones', ERRORS_EXIT, `${OUTPUT}\n${UNREAD}`, REQUIRED],
    ['exit 0 beside errors', GREEN, OUTPUT, REQUIRED],
    ['other errors than the required', ERRORS_EXIT, OUTPUT, ['TS2367 src/a.ts:3']],
    ['no error where errors are required', GREEN, '', REQUIRED],
    ['a cut-off', { ...GREEN, cutoff: true }, '', []],
    ['a signal', { ...GREEN, exit: null, signal: 'SIGKILL' }, '', []],
    ['a compiler that never started', { ...GREEN, spawnError: 'ENOENT' }, '', []],
  ])('refuses %s', (_, ended, output, required) => {
    only(typecheckFaults(PHASE, ended, output, required), FAULT.typecheck);
  });
});

describe('the reporter, on real runs of made-up test files', () => {
  const PLAIN = `${FIXTURES_DIR}/plain.fixture.ts`;
  const EXPECTED_FAILURE = `${FIXTURES_DIR}/expected-failure.fixture.ts`;
  const SUITES = `${FIXTURES_DIR}/suites.fixture.ts`;

  it('keeps what a run must refuse, an expected failure and a skipped or todo suite, and passes a plain file', { timeout: FIXTURE_RUN_LIMIT_MS }, () => {
    const root = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), 'breaks-reporter-'));
    const path = join(dir, 'report.json');
    let ran: ReturnType<typeof spawnSync>;
    let seen: Report;
    try {
      ran = spawnSync(process.execPath, [join(...VITEST_BIN), 'run', '--no-cache', '--config', `${FIXTURES_DIR}/vitest.config.ts`, `--reporter=${REPORTER_FILE}`], { cwd: root, env: { ...process.env, [REPORT_VARIABLE]: path }, timeout: FIXTURE_RUN_LIMIT_MS, windowsHide: true });
      seen = reportOf(readFileSync(path, 'utf8'), root);
    } finally {
      rmSync(dir, { recursive: true });
    }
    const ended: Ending = { exit: ran.status, signal: ran.signal, cutoff: false, spawnError: null };
    const of = (file: string): Report => ({ ...seen, modules: seen.modules.filter((module) => module.file === file) });
    expect(greenFaults('own green', ended, of(PLAIN), [PLAIN], null)).toEqual([]);
    expect(greenFaults('own green', ended, of(EXPECTED_FAILURE), [EXPECTED_FAILURE], null)).toEqual([`${FAULT.expectedFailure}: own green: ${EXPECTED_FAILURE} > an expected failure > fails as it declares`]);
    expect(greenFaults('own green', ended, of(SUITES), [SUITES], null)).toEqual([
      `${FAULT.todo}: own green: ${SUITES} > suite directives > a suite left to do`,
      `${FAULT.skipped}: own green: ${SUITES} > suite directives > a skipped suite`,
    ]);
  });
});

describe('the baseline', () => {
  const expected = (rowClass: Expected['rowClass'], first: Failure[] = []): Expected => line('R1', rowClass, { first });

  it('is equal when the class is, and for a red elsewhere its first failed case', () => {
    expect(equalsBaseline('red', null, expected('red'))).toBe(true);
    expect(equalsBaseline('red-elsewhere', WITNESS, expected('red-elsewhere', [WITNESS]))).toBe(true);
  });

  it('differs in either direction, and on another first failure', () => {
    expect(equalsBaseline('red', null, expected('survived'))).toBe(false);
    expect(equalsBaseline('survived', null, expected('red'))).toBe(false);
    expect(equalsBaseline('red-elsewhere', { ...WITNESS, frames: [CALLED] }, expected('red-elsewhere', [WITNESS]))).toBe(false);
    expect(equalsBaseline(null, null, expected('red'))).toBe(false);
    expect(equalsBaseline('red', null, undefined)).toBe(false);
  });

  it("reads a red elsewhere's two first failures, as the hosted runs recorded N1-10's, equal on each and differing on a third", () => {
    const [twoWays] = baselineOf(TWO_WAYS);
    expect(twoWays?.first).toEqual([AT_ITS_ASSERTION, AT_ITS_TIME_LIMIT]);
    expect(equalsBaseline(RED_ELSEWHERE, AT_ITS_ASSERTION, twoWays)).toBe(true);
    expect(equalsBaseline(RED_ELSEWHERE, AT_ITS_TIME_LIMIT, twoWays)).toBe(true);
    const thirds: Failure[] = [
      { ...AT_ITS_TIME_LIMIT, frames: AT_ITS_ASSERTION.frames },
      { ...AT_ITS_ASSERTION, frames: AT_ITS_TIME_LIMIT.frames },
      { ...AT_ITS_TIME_LIMIT, frames: [] },
      { ...AT_ITS_ASSERTION, test: `the account lock > ${NEXT}` },
    ];
    for (const third of thirds) expect(equalsBaseline(RED_ELSEWHERE, third, twoWays)).toBe(false);
    expect(equalsBaseline(RED_ELSEWHERE, null, twoWays)).toBe(false);
    expect(equalsBaseline(CREDITED, null, twoWays)).toBe(false);
  });

  it('says on an equal line which of its first failures the row met, and nothing of it on a line with one', () => {
    const [twoWays] = baselineOf(TWO_WAYS);
    const [one] = baselineOf(lineOf(RED_ELSEWHERE, AT_ITS_ASSERTION));
    const said = (first: Failure, met: string): string => `ROW N1-10 expected red-elsewhere observed red-elsewhere credited no equal${met} first ${N1_10_FILE} > ${N1_10_CASE} ${first.error} at ${first.frames.join(' < ')}`;
    expect(rowLine(n110Result(AT_ITS_ASSERTION), twoWays)).toEqual({ line: said(AT_ITS_ASSERTION, ' (first failure 1 of 2)'), holds: true, equal: true, credited: false });
    expect(rowLine(n110Result(AT_ITS_TIME_LIMIT), twoWays)).toEqual({ line: said(AT_ITS_TIME_LIMIT, ' (first failure 2 of 2)'), holds: true, equal: true, credited: false });
    expect(rowLine(n110Result(AT_ITS_ASSERTION), one)).toEqual({ line: said(AT_ITS_ASSERTION, ''), holds: true, equal: true, credited: false });
    expect(rowLine(n110Result(AT_ITS_TIME_LIMIT), one)).toMatchObject({ holds: false, equal: false, credited: false });
  });

  it.each(CLASSES.filter((rowClass) => rowClass !== RED_ELSEWHERE))('refuses more than one first failure on a line of class %s: credit is one assertion', (rowClass) => {
    expect(() => baselineOf(lineOf(rowClass, [AT_ITS_ASSERTION, AT_ITS_TIME_LIMIT]))).toThrow('N1-10: more than one first failure goes with red elsewhere alone: credit is one assertion');
  });

  it('refuses a list of fewer than two first failures, and reads one written as itself', () => {
    for (const short of [[AT_ITS_ASSERTION], []]) expect(() => baselineOf(lineOf(RED_ELSEWHERE, short))).toThrow('N1-10: a list of first failures holds two or more; one is written as itself');
    expect(baselineOf(lineOf(RED_ELSEWHERE, AT_ITS_ASSERTION))[0]?.first).toEqual([AT_ITS_ASSERTION]);
  });
});

describe("a part's lines for a row", () => {
  const MESSAGE = 'a made-up message\nover two lines';
  const timedOut = (message: string): Report => report([failed(N1_10_CASE, 'Error', AT_ITS_TIME_LIMIT.frames, message), passed(NEXT)], N1_10_FILE);
  const [one] = baselineOf(lineOf(RED_ELSEWHERE, AT_ITS_ASSERTION));
  const [twoWays] = baselineOf(TWO_WAYS);

  it('takes the planted first failure whole, its message too, and compares it by the baseline fields alone', () => {
    expect(firstFailureShown(timedOut(MESSAGE), [N1_10_FILE])).toEqual({ ...AT_ITS_TIME_LIMIT, message: MESSAGE });
    expect(firstFailure(timedOut(MESSAGE), [N1_10_FILE])).toEqual(AT_ITS_TIME_LIMIT);
    expect(firstFailure(timedOut('another made-up message'), [N1_10_FILE])).toEqual(AT_ITS_TIME_LIMIT);
    expect(firstFailureShown(GREEN_REPORT, [FILE])).toBeNull();
  });

  it("prints a differing row's planted first failure whole: its case, its error's name and message, and its frames", () => {
    const lines = rowLines(n110Result(AT_ITS_TIME_LIMIT), one, firstFailureShown(timedOut(MESSAGE), [N1_10_FILE]));
    expect(lines).toEqual([
      rowLine(n110Result(AT_ITS_TIME_LIMIT), one).line,
      `PLANTED FIRST N1-10 {"file":"${N1_10_FILE}","test":"${N1_10_CASE}","error":"Error","message":"a made-up message\\nover two lines","frames":["${N1_10_FILE}:138"]}`,
    ]);
    expect(lines[0]).toContain(' DIFFERS first ');
  });

  it('prints that no failed case was reported when a differing row has none', () => {
    expect(rowLines(n110Result(null, 'survived'), one, null)).toEqual([rowLine(n110Result(null, 'survived'), one).line, 'PLANTED FIRST N1-10 none: no failed case was reported']);
  });

  it('prints only the line of a row that holds, whatever its message', () => {
    expect(rowLines(n110Result(AT_ITS_TIME_LIMIT), twoWays, firstFailureShown(timedOut(MESSAGE), [N1_10_FILE]))).toEqual([rowLine(n110Result(AT_ITS_TIME_LIMIT), twoWays).line]);
    expect(rowLines(n110Result(AT_ITS_ASSERTION), one, { ...AT_ITS_ASSERTION, message: MESSAGE })).toEqual([rowLine(n110Result(AT_ITS_ASSERTION), one).line]);
  });
});

describe('the plants', () => {
  const target = 'src/policy/cap.ts';
  const site = (before: string, after: string): { site: { target: string; beforeSha256: string; afterSha256: string }; before: Buffer; after: Buffer } => ({
    site: { target, beforeSha256: sha256(before), afterSha256: sha256(after) },
    before: Buffer.from(before),
    after: Buffer.from(after),
  });
  const committed = new Map([[target, Buffer.from('const a = 1;\nconst b = 2;\n')]]);

  it('applies each site once, in order, to the bytes as they stand', () => {
    const applied = applyPlants(committed, [site('const a = 1;', 'const a = 3;'), site('a = 3;\nconst b', 'a = 3;\nlet b')]);
    expect(applied.faults).toEqual([]);
    expect(applied.planted.get(target)?.toString()).toBe('const a = 3;\nlet b = 2;\n');
    expect(committed.get(target)?.toString()).toBe('const a = 1;\nconst b = 2;\n');
  });

  it('refuses before bytes found twice or not at all, changed plant bytes, and an unknown target', () => {
    only(applyPlants(committed, [site('const', 'let')]).faults, FAULT.notApplied);
    only(applyPlants(committed, [site('const c', 'let c')]).faults, FAULT.notApplied);
    only(applyPlants(committed, [{ ...site('const a', 'let a'), after: Buffer.from('var a') }]).faults, FAULT.fixture);
    only(applyPlants(committed, [{ ...site('const a', 'let a'), site: { ...site('const a', 'let a').site, target: 'src/none.ts' } }]).faults, FAULT.notApplied);
  });

  it('finds a file not restored byte for byte, and a file in one set alone', () => {
    expect(differingFiles(committed, new Map(committed))).toEqual([]);
    expect(differingFiles(committed, new Map([[target, Buffer.from('const a = 1;\r\nconst b = 2;\r\n')]]))).toEqual([target]);
    expect(differingFiles(committed, new Map([...committed, ['x.ts', Buffer.from('')]]))).toEqual(['x.ts']);
  });
});

describe("the battery's committed files", () => {
  const read = (name: string): string => readFileSync(`${PAPERS}/${name}`, 'utf8');
  const manifest = manifestOf(read('manifest.json'));
  const expected = baselineOf(read('baseline.json'));
  const parts = partsOf(read('parts.json'));

  it('agree: the census, every row against its selection, the baseline in order, and every executable row in one part', () => {
    expect(manifestFaults(manifest)).toEqual([]);
    expect(baselineFaults(expected, manifest)).toEqual([]);
    expect(partsFaults(parts, manifest)).toEqual([]);
  });

  it('refuse a baseline line whose declared exception does not fit its class or its row', () => {
    const [first] = manifest.rows;
    if (first === undefined) throw new Error('the manifest has no row');
    const at = expected.findIndex((item) => item.id === first.id);
    const witnessed: Manifest = { ...manifest, rows: [{ ...first, witnesses: [{ ...WITNESS, file: first.tests[0] ?? FILE }] }, ...manifest.rows.slice(1)] };
    const faultsWith = (change: Partial<Expected>, rows: Manifest = witnessed): string[] => baselineFaults(expected.map((item, index) => (index === at ? { ...item, ...change } : item)), rows);
    const own = first.tests[0] ?? FILE;
    expect(faultsWith({ rowClass: 'red', first: [], specError: null, allowedHook: null })).toEqual([]);
    expect(faultsWith({ rowClass: 'spec-error', first: [], specError: { first: { ...WITNESS, file: own } }, allowedHook: null })).toEqual([]);
    expect(faultsWith({ rowClass: 'red', first: [], specError: { first: { ...WITNESS, file: own } }, allowedHook: null }).some((fault) => fault.includes('a declared diagnostic goes with a spec error alone'))).toBe(true);
    expect(faultsWith({ rowClass: 'spec-error', first: [], specError: null, allowedHook: null }).some((fault) => fault.includes('a declared diagnostic goes with a spec error alone'))).toBe(true);
    expect(faultsWith({ rowClass: 'spec-error', first: [], specError: { hook: { ...HOOK, file: 'tests/rig/none.rig.ts' } }, allowedHook: null }).some((fault) => fault.includes('outside its tests'))).toBe(true);
    expect(faultsWith({ rowClass: 'survived', first: [], specError: null, allowedHook: { ...HOOK, file: own, skipped: 1 } }).some((fault) => fault.includes('an allowed hook goes with red alone'))).toBe(true);
    expect(faultsWith({ rowClass: 'red', first: [], specError: null, allowedHook: { ...HOOK, file: own, skipped: 1 } }).some((fault) => fault.includes('not in another file'))).toBe(true);
  });

  it('refuse a renamed, repeated or excluded id, a witness outside its tests, and a part that drops or repeats a row', () => {
    const [first, second] = manifest.rows;
    if (first === undefined || second === undefined) throw new Error('the manifest has fewer than two rows');
    const renamed: Manifest = { ...manifest, ids: manifest.ids.map((id) => (id === first.id ? `${id}x` : id)) };
    expect(manifestFaults(renamed).some((fault) => fault.includes('frozen census'))).toBe(true);
    expect(manifestFaults({ ...manifest, ids: [...manifest.ids, first.id] }).some((fault) => fault.startsWith('repeated ids'))).toBe(true);
    expect(manifestFaults({ ...manifest, excluded: [{ id: first.id, why: 'w' }] }).some((fault) => fault.startsWith('excluded ids'))).toBe(true);
    expect(manifestFaults({ ...manifest, rows: [{ ...first, witnesses: [{ ...WITNESS, file: 'tests/rig/none.rig.ts' }] }, ...manifest.rows.slice(1)] }).some((fault) => fault.includes('a witness outside'))).toBe(true);
    expect(partsFaults([...parts, [first.id]], manifest).some((fault) => fault.startsWith('ids in more than one part'))).toBe(true);
    expect(partsFaults(parts.map((part) => part.filter((id) => id !== second.id)), manifest).some((fault) => fault.startsWith('executable ids in no part'))).toBe(true);
    expect(baselineFaults(expected.slice(1), manifest).some((fault) => fault.includes('not the manifest'))).toBe(true);
  });
});

describe('the collector', () => {
  const identity: Identity = { commit: 'c', tree: 't', manifest: 'm', baseline: 'b', parts: 'p', runner: 'r', run: '1', attempt: '1' };
  const rows = [row({ id: 'A' }), row({ id: 'B', witnesses: [] }), row({ id: 'C', witnesses: [] })];
  const manifest: Manifest = { ids: ['A', 'B', 'C', 'N'], rows, notRun: [{ id: 'N', reason: 'no case' }], excluded: [] };
  const expected: Expected[] = [line('A', 'red'), line('B', 'red-elsewhere', { first: [WITNESS] }), line('C', 'survived'), line('N', 'not-run')];
  const parts = [['A', 'B'], ['C']];
  const result = (id: string, change: Partial<RowResult> = {}): RowResult => ({ id, rowClass: 'survived', first: null, credited: false, faults: [], ...change });
  const receipts = (): Receipt[] => [
    { identity, part: 1, rows: [result('A', { rowClass: 'red', credited: true }), result('B', { rowClass: 'red-elsewhere', first: WITNESS })], partFaults: [] },
    { identity, part: 2, rows: [result('C')], partFaults: [] },
  ];
  const verdict = (list: Receipt[], job = 'success'): ReturnType<typeof collect> => collect(list, manifest, expected, parts, identity, job);

  it('holds when every part sent one receipt of this run, and every row holds', () => {
    const held = verdict(receipts());
    expect(held.ok).toBe(true);
    expect(held.totals).toMatchObject({ expected: 4, observed: 3, notRun: 1, credited: 1, missing: [], duplicate: [], extra: [], differing: [] });
    expect(held.lines).toHaveLength(4);
    expect(held.totals.classes['not-run']).toEqual({ expected: 1, observed: 0 });
    expect(held.lines[3]).toBe('ROW N expected not-run NOT RUN credited no equal reason no case');
  });

  it('reads a receipt back as it was written', () => {
    const [one] = receipts();
    expect(receiptOf(JSON.stringify(one), 'receipt-1.json')).toEqual(one);
  });

  const second = (change: Partial<Receipt>) => (list: Receipt[]): Receipt[] => list.map((item, at) => (at === 1 ? { ...item, ...change } : item));
  const cases: [string, (list: Receipt[]) => Receipt[], (totals: Totals) => unknown[]][] = [
    ['a part missing', (list) => list.slice(0, 1), (totals) => totals.parts.missing],
    ['a part twice', (list) => [...list, ...list.slice(1)], (totals) => totals.parts.duplicate],
    ['a receipt of another run', second({ identity: { ...identity, run: '2' } }), (totals) => totals.parts.otherIdentity],
    ['a receipt of another attempt', second({ identity: { ...identity, attempt: '2' } }), (totals) => totals.parts.otherIdentity],
    ['a receipt of another commit', second({ identity: { ...identity, commit: 'd' } }), (totals) => totals.parts.otherIdentity],
    ['a part that ran rows not its own', second({ rows: [result('C'), result('A', { rowClass: 'red', credited: true })] }), (totals) => totals.parts.misassigned],
    ['a part that failed', second({ partFaults: ['the checkout changed'] }), (totals) => totals.parts.failed],
    ['an invalid row', second({ rows: [result('C', { faults: [`${FAULT.hook}: planted`] })] }), (totals) => totals.invalid],
    ['a row that differs from its baseline', second({ rows: [result('C', { rowClass: 'red-elsewhere', first: WITNESS })] }), (totals) => totals.differing],
    ['a row that is not in the manifest', second({ rows: [result('C'), result('Z')] }), (totals) => totals.extra],
    ['a credit claimed for a red elsewhere', (list) => list.map((item, at) => (at === 0 ? { ...item, rows: [result('A', { rowClass: 'red', credited: true }), result('B', { rowClass: 'red-elsewhere', first: WITNESS, credited: true })] } : item)), (totals) => totals.differing],
  ];

  it.each(cases)('refuses %s', (_, change, pick) => {
    const refused = verdict(change(receipts()));
    expect(refused.ok).toBe(false);
    expect(pick(refused.totals).length).toBeGreaterThan(0);
  });

  it('refuses when the parts job did not succeed, though every receipt holds', () => {
    expect(verdict(receipts(), 'failure').ok).toBe(false);
    expect(verdict(receipts(), 'cancelled').ok).toBe(false);
  });

  it("prints a row's line with its expected and observed class, its credit and its equality", () => {
    expect(rowLine(result('C'), expected[2]).line).toBe('ROW C expected survived observed survived credited no equal');
    expect(rowLine(result('A', { faults: ['HUNG: planted'] }), expected[0]).holds).toBe(false);
  });
});
