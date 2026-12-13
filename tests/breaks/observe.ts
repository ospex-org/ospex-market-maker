import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import { fields, flag, list, parsed, text } from './shape.js';

/** The classes a row can have, in the order the totals print them. Credit is the first class alone. */
export const CLASSES = ['red', 'red-elsewhere', 'survived', 'spec-error', 'not-run'] as const;
export type RowClass = (typeof CLASSES)[number];
export const CREDITED: RowClass = 'red';
/** The class of a row caught first at another assertion, case or file: the one class whose baseline line names first failures. */
export const RED_ELSEWHERE: RowClass = 'red-elsewhere';

/** The configs a row's covering command runs under: the unit config or the rig config. */
export const CONFIGS = ['unit', 'rig'] as const;
export type Config = (typeof CONFIGS)[number];

/** The faults that make a phase or a row invalid. Each refusal names one, so a check can tell them apart. */
export const FAULT = {
  notStarted: 'NOT-STARTED',
  spawn: 'SPAWN-FAILED',
  hung: 'HUNG',
  signal: 'SIGNAL',
  noReport: 'NO-REPORT',
  interrupted: 'INTERRUPTED',
  unhandled: 'UNHANDLED-ERROR',
  selection: 'SELECTION',
  skipped: 'SKIPPED',
  todo: 'TODO',
  expectedFailure: 'EXPECTED-FAILURE',
  only: 'ONLY',
  pending: 'PENDING',
  hook: 'HOOK-FAILED',
  notPassed: 'NOT-PASSED',
  noTests: 'NO-TESTS',
  exit: 'EXIT',
  cases: 'CASES-DIFFER',
  notApplied: 'NOT-APPLIED',
  fixture: 'FIXTURE-CHANGED',
  typecheck: 'TYPECHECK',
  notRestored: 'NOT-RESTORED',
} as const;

const PASSED = 'passed';
const FAILED = 'failed';
const SKIPPED = 'skipped';
const RUN_MODE = 'run';
const SKIP_MODE = 'skip';
const TODO_MODE = 'todo';
const INTERRUPTED_REASON = 'interrupted';
const NODE_MODULES = 'node_modules';
const FILE_URL = 'file://';
const FRAME = /\bat (?:.*? \()?(.+?):(\d+):\d+\)?$/;
const DRIVE_URL = /^\/[A-Za-z]:\//;
const TYPECHECK_ERROR = /^(.+?)\((\d+),\d+\): error (TS\d+):/;
const COMPILER_ERROR = /\berror TS\d+:/;
const PASS_EXIT = 0;
const FAIL_EXIT = 1;

export interface ErrorSeen {
  name: string;
  message: string;
  frames: string[];
}

/** A suite as declared: its full name, its mode, and whether it declares that it fails. */
export interface SuiteSeen {
  name: string;
  mode: string;
  fails: boolean;
}

export interface CaseSeen {
  name: string;
  mode: string;
  fails: boolean;
  state: string;
  errors: ErrorSeen[];
}

export interface ModuleSeen {
  file: string;
  errors: ErrorSeen[];
  suites: SuiteSeen[];
  cases: CaseSeen[];
}

export interface Report {
  reason: string;
  unhandled: ErrorSeen[];
  modules: ModuleSeen[];
}

/** How a child process ended: its exit code or signal, whether the phase limit cut it off, or why it never started. */
export interface Ending {
  exit: number | null;
  signal: string | null;
  cutoff: boolean;
  spawnError: string | null;
}

/** A failed case and its first error, by the fields a baseline compares: file, full case name, error name, frames. */
export interface Failure {
  file: string;
  test: string;
  error: string;
  frames: string[];
}

/** A failed hook of a test file, by its file, its error's name and its frames. */
export interface HookFailure {
  file: string;
  error: string;
  frames: string[];
}

/** A spec error's declared diagnostic: the first failed case, or a failed hook whose file's cases are all skipped. */
export type Diagnostic = { first: Failure } | { hook: HookFailure };

export interface Site {
  target: string;
  beforeSha256: string;
  afterSha256: string;
}

/** An executable row of the manifest: its covering selection, its plant's sites, its typecheck and the witnesses its credit requires. */
export interface Row {
  id: string;
  config: Config;
  tests: string[];
  sites: Site[];
  typecheck: string[];
  witnesses: Failure[];
}

/** A failed hook allowed in a red row's other file: the exact hook, and how many of its file's cases it skips. */
export interface AllowedHook extends HookFailure {
  skipped: number;
}

/**
 * A row's declared exception, held by its baseline line. A spec error's exact diagnostic makes the row a spec error, with
 * no credit, when the planted run shows exactly that. An allowed hook excuses exactly that failed hook and exactly its
 * count of skipped cases in its file, in a red row whose witnesses are in its other files.
 */
export interface Declared {
  specError: Diagnostic | null;
  allowedHook: AllowedHook | null;
}

/**
 * A baseline line: the class the row has today, its declared exception, and for a red elsewhere the first failed case it
 * shows. A red elsewhere whose case fails in more than one way under its fault names each of them, and none for any
 * other class.
 */
export interface Expected extends Declared {
  id: string;
  rowClass: RowClass;
  first: Failure[];
}

/** The planted phase as classified: its class (null when the run is not valid), its faults, and what it showed. */
export interface Observed {
  rowClass: RowClass | null;
  faults: string[];
  found: boolean[];
  first: Failure | null;
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The ids' census: the sha256 of the ids in manifest order, one to a line. */
export function idsSha256(ids: string[]): string {
  return sha256(ids.join('\n'));
}

export function duplicates(ids: string[]): string[] {
  return [...new Set(ids.filter((id, at) => ids.indexOf(id) !== at))];
}

function slashed(path: string): string {
  return path.replaceAll('\\', '/');
}

/** A path under the root, relative and with forward slashes, or null when it is outside the root or in its dependencies. */
export function inRepo(path: string, root: string): string | null {
  let full = slashed(path);
  if (full.startsWith(FILE_URL)) full = full.slice(FILE_URL.length);
  if (DRIVE_URL.test(full)) full = full.slice(1);
  full = posix.normalize(full);
  const base = posix.normalize(slashed(root)).replace(/\/$/, '');
  if (full.toLowerCase().startsWith(`${base.toLowerCase()}/`) === false) return null;
  const relative = full.slice(base.length + 1);
  return relative.split('/').includes(NODE_MODULES) ? null : relative;
}

/** The frames of a stack that are files of the repo, innermost first, each as `file:line`. */
export function framesOf(stack: string, root: string): string[] {
  return stack.split('\n').flatMap((line) => {
    const match = FRAME.exec(line.trim());
    if (match === null) return [];
    const file = inRepo(match[1] ?? '', root);
    return file === null ? [] : [`${file}:${match[2] ?? ''}`];
  });
}

function errorsOf(value: unknown, what: string, root: string): ErrorSeen[] {
  return list(value, what).map((item, at) => {
    const error = fields(item, `${what} ${at}`);
    return {
      name: text(error.get('name'), `${what} ${at}: name`, true),
      message: text(error.get('message'), `${what} ${at}: message`, true),
      frames: framesOf(text(error.get('stack'), `${what} ${at}: stack`, true), root),
    };
  });
}

/** The reporter's file, read: every file, suite and case it names, with each error's frames in the repo. A file outside the root is refused. */
export function reportOf(json: string, root: string): Report {
  const top = parsed(json, 'report');
  const modules = list(top.get('modules'), 'report: modules').map((item, at) => {
    const module = fields(item, `report: module ${at}`);
    const where = text(module.get('file'), `report: module ${at}: file`);
    const file = inRepo(where, root);
    if (file === null) throw new Error(`report: module ${at}: ${where} is not a file of the tree`);
    const suites = list(module.get('suites'), `${file}: suites`).map((entry, index) => {
      const item = fields(entry, `${file}: suite ${index}`);
      return {
        name: text(item.get('name'), `${file}: suite ${index}: name`),
        mode: text(item.get('mode'), `${file}: suite ${index}: mode`),
        fails: flag(item.get('fails'), `${file}: suite ${index}: fails`),
      };
    });
    const cases = list(module.get('cases'), `${file}: cases`).map((entry, index) => {
      const item = fields(entry, `${file}: case ${index}`);
      return {
        name: text(item.get('name'), `${file}: case ${index}: name`),
        mode: text(item.get('mode'), `${file}: case ${index}: mode`),
        fails: flag(item.get('fails'), `${file}: case ${index}: fails`),
        state: text(item.get('state'), `${file}: case ${index}: state`),
        errors: errorsOf(item.get('errors'), `${file}: case ${index}: errors`, root),
      };
    });
    return { file, errors: errorsOf(module.get('errors'), `${file}: errors`, root), suites, cases };
  });
  return { reason: text(top.get('reason'), 'report: reason'), unhandled: errorsOf(top.get('unhandled'), 'report: unhandled', root), modules };
}

/** The typecheck's errors from tsc's output, each as `code file:line`, sorted, a repeat kept. The exit code is not read. */
export function typecheckErrors(output: string): string[] {
  return output
    .split('\n')
    .flatMap((line) => {
      const match = TYPECHECK_ERROR.exec(line.trim());
      return match === null ? [] : [`${match[3] ?? ''} ${slashed(match[1] ?? '')}:${match[2] ?? ''}`];
    })
    .sort();
}

export function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((item, at) => item === b[at]);
}

function sameFailure(a: Failure, b: Failure): boolean {
  return a.file === b.file && a.test === b.test && a.error === b.error && sameList(a.frames, b.frames);
}

function sameHook(a: HookFailure, b: HookFailure): boolean {
  return a.file === b.file && a.error === b.error && sameList(a.frames, b.frames);
}

/** Every case of a report as `file > full name`, sorted, to compare what ran in one phase with what ran in another. */
export function caseIds(report: Report): string[] {
  return report.modules.flatMap((module) => module.cases.map((item) => `${module.file} > ${item.name}`)).sort();
}

function stoppedFaults(phase: string, ending: Ending): string[] {
  if (ending.spawnError !== null) return [`${ending.spawnError.startsWith(FAULT.notStarted) ? FAULT.notStarted : FAULT.spawn}: ${phase}: ${ending.spawnError}`];
  if (ending.cutoff) return [`${FAULT.hung}: ${phase}`];
  if (ending.signal !== null) return [`${FAULT.signal}: ${phase}: ${ending.signal}`];
  return [];
}

function endingFaults(phase: string, ending: Ending, report: Report | null): string[] {
  const stopped = stoppedFaults(phase, ending);
  if (stopped.length > 0) return stopped;
  return report === null ? [`${FAULT.noReport}: ${phase}: exit ${ending.exit}`] : [];
}

/**
 * The faults of a typecheck: it ended by itself, every error line of its output is one this battery reads, its exit is
 * 0 exactly when it shows no error, and the errors it shows are the required ones.
 */
export function typecheckFaults(phase: string, ending: Ending, output: string, required: string[]): string[] {
  const stopped = stoppedFaults(phase, ending);
  if (stopped.length > 0) return stopped.map((fault) => `${FAULT.typecheck}: ${fault}`);
  const unread = output.split('\n').map((line) => line.trim()).filter((line) => COMPILER_ERROR.test(line) && !TYPECHECK_ERROR.test(line));
  const errors = typecheckErrors(output);
  const faults = unread.map((line) => `${FAULT.typecheck}: ${phase}: an error line it does not read: ${line}`);
  if ((ending.exit === PASS_EXIT) !== (errors.length === 0 && unread.length === 0)) faults.push(`${FAULT.typecheck}: ${phase}: exit ${ending.exit} with ${errors.length} errors read`);
  if (!sameList(errors, required)) faults.push(`${FAULT.typecheck}: ${phase}: ${JSON.stringify(errors)}, required ${JSON.stringify(required)}`);
  return faults;
}

function directiveFault(phase: string, where: string, mode: string, fails: boolean): string | null {
  if (mode === SKIP_MODE) return `${FAULT.skipped}: ${phase}: ${where}`;
  if (mode === TODO_MODE) return `${FAULT.todo}: ${phase}: ${where}`;
  if (mode !== RUN_MODE) return `${FAULT.only}: ${phase}: ${where}`;
  return fails ? `${FAULT.expectedFailure}: ${phase}: ${where}` : null;
}

function hookOf(module: ModuleSeen, error: ErrorSeen): HookFailure {
  return { file: module.file, error: error.name, frames: error.frames };
}

/**
 * The faults of a completed run, whatever its phase: it ended by itself, its report names exactly the row's files, no
 * error went unhandled, no suite or case is skipped, left to do, run alone or declared to fail, and every case ran and
 * passed or failed. A declared hook alone excuses its file's failed hook and its skipped cases, and only when the hook
 * is exactly the one declared and, where a count is declared, it skipped exactly that many.
 */
export function completedFaults(phase: string, ending: Ending, report: Report | null, files: string[], declaredHook: HookFailure | null, declaredSkips: number | null): string[] {
  const ended = endingFaults(phase, ending, report);
  if (ended.length > 0 || report === null) return ended;
  const faults: string[] = [];
  if (report.reason === INTERRUPTED_REASON) faults.push(`${FAULT.interrupted}: ${phase}`);
  const reported = report.modules.map((module) => module.file);
  if (!sameList([...reported].sort(), [...files].sort()) || duplicates(reported).length > 0) faults.push(`${FAULT.selection}: ${phase}: ran ${JSON.stringify(reported)}, the row's ${JSON.stringify(files)}`);
  if (report.unhandled.length > 0) faults.push(`${FAULT.unhandled}: ${phase}: ${report.unhandled.map((error) => error.name).join(', ')}`);
  for (const module of report.modules) {
    const skips = module.cases.filter((item) => item.state === SKIPPED).length;
    const sameAsDeclared = declaredHook !== null && module.file === declaredHook.file && module.errors.length === 1 && module.errors.every((error) => sameHook(hookOf(module, error), declaredHook));
    const excused = sameAsDeclared && (declaredSkips === null || skips === declaredSkips);
    if (sameAsDeclared && !excused) faults.push(`${FAULT.hook}: ${phase}: ${module.file}: the declared hook skipped ${skips} cases, not ${declaredSkips}`);
    else if (module.errors.length > 0 && !excused) faults.push(`${FAULT.hook}: ${phase}: ${module.file}: ${module.errors.map((error) => `${error.name} at ${error.frames[0] ?? 'no frame'}`).join(', ')}`);
    for (const suite of module.suites) {
      const fault = directiveFault(phase, `${module.file} > ${suite.name}`, suite.mode, suite.fails);
      if (fault !== null) faults.push(fault);
    }
    for (const item of module.cases) {
      const fault = directiveFault(phase, `${module.file} > ${item.name}`, item.mode, item.fails);
      if (fault !== null) faults.push(fault);
      else if (item.state === SKIPPED && !excused) faults.push(`${FAULT.skipped}: ${phase}: ${module.file} > ${item.name}`);
      else if (item.state !== PASSED && item.state !== FAILED && item.state !== SKIPPED) faults.push(`${FAULT.pending}: ${phase}: ${module.file} > ${item.name}`);
    }
  }
  return faults;
}

/** The faults of a green phase: a completed run whose every case passed, exit 0, and the same cases as the own green. */
export function greenFaults(phase: string, ending: Ending, report: Report | null, files: string[], ownCases: string[] | null): string[] {
  const faults = completedFaults(phase, ending, report, files, null, null);
  if (report === null || faults.length > 0) return faults;
  const cases = report.modules.flatMap((module) => module.cases);
  if (cases.length === 0) faults.push(`${FAULT.noTests}: ${phase}`);
  const failed = cases.filter((item) => item.state !== PASSED);
  if (failed.length > 0) faults.push(`${FAULT.notPassed}: ${phase}: ${failed.length} of ${cases.length}`);
  if (failed.length === 0 && ending.exit !== PASS_EXIT) faults.push(`${FAULT.exit}: ${phase}: exit ${ending.exit} with every case passed`);
  if (failed.length > 0 && ending.exit === PASS_EXIT) faults.push(`${FAULT.exit}: ${phase}: exit 0 with a failed case`);
  if (ownCases !== null && !sameList(caseIds(report), ownCases)) faults.push(`${FAULT.cases}: ${phase}: not the own green's cases`);
  return faults;
}

/** A failed case's first error as a row that differs prints it: the fields a baseline compares, and its message, which is never compared. */
export interface FailureShown extends Failure {
  message: string;
}

/** The first failed case in the row's file order, then its file's order of cases, with its first error whole. */
export function firstFailureShown(report: Report, files: string[]): FailureShown | null {
  for (const file of files) {
    for (const module of report.modules.filter((item) => item.file === file)) {
      for (const item of module.cases) {
        const error = item.errors[0];
        if (item.state === FAILED) return { file, test: item.name, error: error?.name ?? '', message: error?.message ?? '', frames: error?.frames ?? [] };
      }
    }
  }
  return null;
}

/** The first failed case in the row's file order, then its file's order of cases, with its first error by the fields a baseline compares. */
export function firstFailure(report: Report, files: string[]): Failure | null {
  const shown = firstFailureShown(report, files);
  return shown === null ? null : { file: shown.file, test: shown.test, error: shown.error, frames: shown.frames };
}

/** Whether a required witness is in the report: its case failed, and that case's first error has the witness's name and frames. */
export function witnessFound(witness: Failure, report: Report): boolean {
  return report.modules.some(
    (module) =>
      module.file === witness.file &&
      module.cases.some((item) => {
        const error = item.errors[0];
        return item.name === witness.test && item.state === FAILED && error !== undefined && sameFailure({ file: module.file, test: item.name, error: error.name, frames: error.frames }, witness);
      }),
  );
}

function diagnosticSeen(diagnostic: Diagnostic, report: Report, files: string[]): boolean {
  if ('first' in diagnostic) {
    const first = firstFailure(report, files);
    return first !== null && sameFailure(first, diagnostic.first);
  }
  const hook = diagnostic.hook;
  return report.modules.some((module) => module.file === hook.file && module.errors.length === 1 && module.errors.every((error) => sameHook(hookOf(module, error), hook)) && module.cases.every((item) => item.state === SKIPPED));
}

/**
 * The planted phase, classified. A valid planted run completed with the own green's cases, and its exit agrees with its
 * cases. Its class is survived when every case passed; a spec error when its baseline line declares one and the run
 * shows exactly its diagnostic; red when every required witness is found; red elsewhere otherwise. Only a declared
 * spec error's hook or an allowed hook may fail a hook.
 */
export function observePlanted(row: Row, declared: Declared, ending: Ending, report: Report | null, ownCases: string[] | null): Observed {
  const specHook = declared.specError !== null && 'hook' in declared.specError ? declared.specError.hook : null;
  const faults = specHook !== null ? completedFaults('planted', ending, report, row.tests, specHook, null) : completedFaults('planted', ending, report, row.tests, declared.allowedHook, declared.allowedHook?.skipped ?? null);
  if (report === null || faults.length > 0) return { rowClass: null, faults, found: row.witnesses.map(() => false), first: null };
  if (ownCases !== null && !sameList(caseIds(report), ownCases)) faults.push(`${FAULT.cases}: planted: not the own green's cases`);
  const cases = report.modules.flatMap((module) => module.cases);
  const hooks = report.modules.some((module) => module.errors.length > 0);
  const allPassed = !hooks && cases.length > 0 && cases.every((item) => item.state === PASSED);
  if (cases.length === 0) faults.push(`${FAULT.noTests}: planted`);
  const wantExit = allPassed ? PASS_EXIT : FAIL_EXIT;
  if (ending.exit !== wantExit) faults.push(`${FAULT.exit}: planted: exit ${ending.exit}, its cases want ${wantExit}`);
  const found = row.witnesses.map((witness) => witnessFound(witness, report));
  const first = firstFailure(report, row.tests);
  if (faults.length > 0) return { rowClass: null, faults, found, first };
  if (allPassed) return { rowClass: 'survived', faults, found, first };
  if (declared.specError !== null && diagnosticSeen(declared.specError, report, row.tests)) return { rowClass: 'spec-error', faults, found, first };
  if (row.witnesses.length > 0 && found.every(Boolean)) return { rowClass: 'red', faults, found, first };
  return { rowClass: 'red-elsewhere', faults, found, first };
}

/** Which of its baseline line's first failures an observed first failure is, counted from 1, or null when it is none of them. */
export function firstMet(first: Failure | null, expected: Expected | undefined): number | null {
  if (first === null || expected === undefined) return null;
  const at = expected.first.findIndex((item) => sameFailure(first, item));
  return at === -1 ? null : at + 1;
}

/** Whether an observed class and first failure equal the baseline: the class, and for a red elsewhere one of its first failed cases. */
export function equalsBaseline(rowClass: RowClass | null, first: Failure | null, expected: Expected | undefined): boolean {
  if (expected === undefined || rowClass === null || rowClass !== expected.rowClass) return false;
  if (rowClass !== RED_ELSEWHERE) return true;
  return firstMet(first, expected) !== null;
}
