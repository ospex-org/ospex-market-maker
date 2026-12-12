import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyPlants, baselineFaults, baselineOf, collect, differingFiles, manifestFaults, manifestOf, partsFaults, partsOf, receiptOf, rowLine } from './manifest.js';
import type { Identity, Manifest, Receipt, RowResult } from './manifest.js';
import { caseIds, FAULT, greenFaults, observePlanted, reportOf, sameList, sha256, typecheckErrors } from './observe.js';
import type { Config, Ending, Expected, Report, Row } from './observe.js';
import { REPORT_VARIABLE } from './reporter.js';

const BREAKS_DIR = 'tests/breaks';
const MANIFEST_FILE = `${BREAKS_DIR}/manifest.json`;
const BASELINE_FILE = `${BREAKS_DIR}/baseline.json`;
const PARTS_FILE = `${BREAKS_DIR}/parts.json`;
const PLANTS_DIR = `${BREAKS_DIR}/plants`;
const REPORTER_FILE = `./${BREAKS_DIR}/reporter.ts`;
const OFFLINE_CONFIG = `${BREAKS_DIR}/vitest.config.ts`;
const OFFLINE_SUFFIX = '.check.ts';
const BEFORE_SUFFIX = 'old';
const AFTER_SUFFIX = 'new';
const CONFIG_ARGS: Record<Config, string[]> = { unit: [], rig: ['--config', 'vitest.rig.config.ts'] };
const VITEST_ARGS = ['run', '--no-cache', '--reporter=default', `--reporter=${REPORTER_FILE}`];
const VITEST_BIN = ['node_modules', 'vitest', 'vitest.mjs'];
const TSC_BIN = ['node_modules', 'typescript', 'bin', 'tsc'];
const TYPECHECK_PROJECT = 'tsconfig.rig.json';
const DEPENDENCIES_DIR = 'node_modules';
const PHASE_LIMIT_MS = 1_200_000;
const TYPECHECK_LIMIT_MS = 300_000;
const WORK_NAME = 'maker-breaks';
const RIG_VARIABLES = ['OSPEX_COURIER_DIR', 'TEST_DATABASE_URL'];
const WINDOWS_ROOT = 'SystemRoot';
const CHILD_ENV_NAMES = ['PATH', WINDOWS_ROOT, 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', ...RIG_VARIABLES];
const ON_WINDOWS = process.platform === 'win32';
const LOCAL = 'local';
const NO_PAPERS = 'none: the papers were not read';
const CI = {
  repository: process.env['GITHUB_REPOSITORY'] ?? null,
  event: process.env['GITHUB_EVENT_NAME'] ?? null,
  run: process.env['GITHUB_RUN_ID'] ?? LOCAL,
  attempt: process.env['GITHUB_RUN_ATTEMPT'] ?? LOCAL,
  job: process.env['GITHUB_JOB'] ?? null,
};
const OPTIONS = { part: '--part', receipt: '--receipt', only: '--only', collect: '--collect', partsJob: '--parts-job' };
const PHASES = { own: 'own green', typecheck: 'planted typecheck', planted: 'planted', restored: 'restored green', offline: 'offline checks', pristine: 'pristine typecheck' };
const LOG_GROUP = { start: '::group::', end: '::endgroup::' };
const REGULAR_MODE = '100644';
const GIT_MAX_BYTES = 1 << 30;
const LF = 0x0a;
const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const STOP_TREE = [
  '$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId)',
  '$ids = [System.Collections.Generic.List[uint32]]::new(); $ids.Add(ROOT)',
  'for ($i = 0; $i -lt $ids.Count; $i++) { foreach ($p in $all) { if ($p.ParentProcessId -eq $ids[$i] -and -not $ids.Contains($p.ProcessId)) { $ids.Add($p.ProcessId) } } }',
  'Stop-Process -Id $ids -Force -ErrorAction SilentlyContinue',
].join('; ');

interface Options {
  part: number | null;
  receipt: string | null;
  only: string[] | null;
  collect: string | null;
  partsJob: string | null;
}

interface Ran {
  ending: Ending;
  ms: number;
  output: string;
}

interface Papers {
  manifest: Manifest;
  expected: Expected[];
  parts: string[][];
  identity: Identity;
  faults: string[];
}

let current: ChildProcess | null = null;
let interrupted: string | null = null;

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(CHILD_ENV_NAMES.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))), ...extra };
}

function git(repo: string, args: string[], input?: string): Buffer {
  const result = spawnSync('git', ['-C', repo, '--no-optional-locks', ...args], { ...(input === undefined ? {} : { input }), env: childEnv({}), maxBuffer: GIT_MAX_BYTES, windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} exited ${result.status}: ${result.stderr.toString()}`);
  return result.stdout;
}

function census(repo: string): string {
  const status = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  return [
    `HEAD ${git(repo, ['rev-parse', 'HEAD']).toString().trim()}`,
    `index ${sha256(git(repo, ['ls-files', '--stage', '-z']))}`,
    `status ${sha256(status)} (${status.toString().split('\0').filter(Boolean).length} entries)`,
    `diff ${sha256(git(repo, ['diff', '--no-ext-diff', '--binary', 'HEAD']))}`,
  ].join(', ');
}

function commitFiles(repo: string, commit: string, under: string | null): Map<string, Buffer> {
  const entries = git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit, ...(under === null ? [] : [under])])
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      const [mode = '', , sha = ''] = line.slice(0, tab).split(' ');
      return { mode, sha, path: line.slice(tab + 1) };
    });
  const odd = entries.filter((entry) => entry.mode !== REGULAR_MODE);
  if (odd.length > 0) throw new Error(`not a regular file: ${odd.map((entry) => `${entry.path} (${entry.mode})`).join(', ')}`);
  const out = git(repo, ['cat-file', '--batch'], entries.map((entry) => entry.sha).join('\n') + '\n');
  const files = new Map<string, Buffer>();
  let at = 0;
  for (const entry of entries) {
    const end = out.indexOf(LF, at);
    const [sha, type, size] = out.subarray(at, end).toString('utf8').split(' ');
    const bytes = out.subarray(end + 1, end + 1 + Number(size));
    if (sha !== entry.sha || type !== 'blob' || bytes.length !== Number(size)) throw new Error(`git cat-file gave ${sha} ${type} for ${entry.path}`);
    files.set(entry.path, Buffer.from(bytes));
    at = end + 1 + bytes.length + 1;
  }
  return files;
}

function filesUnder(root: string, dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) for (const [inner, bytes] of filesUnder(root, path)) files.set(inner, bytes);
    else files.set(path, readFileSync(join(root, path)));
  }
  return files;
}

function runnerSha256(files: Map<string, Buffer>): string {
  return sha256([...files.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, bytes]) => `${path}\0${sha256(bytes)}`).join('\n'));
}

function papersOf(files: Map<string, Buffer>, repo: string, commit: string): Papers {
  const read = (path: string): string => {
    const bytes = files.get(path);
    if (bytes === undefined) throw new Error(`${path} is not in the commit`);
    return bytes.toString('utf8');
  };
  const manifest = manifestOf(read(MANIFEST_FILE));
  const expected = baselineOf(read(BASELINE_FILE));
  const parts = partsOf(read(PARTS_FILE));
  const runner = new Map([...files].filter(([path]) => path.startsWith(`${BREAKS_DIR}/`)));
  return {
    manifest,
    expected,
    parts,
    identity: {
      commit,
      tree: git(repo, ['rev-parse', `${commit}^{tree}`]).toString().trim(),
      manifest: sha256(read(MANIFEST_FILE)),
      baseline: sha256(read(BASELINE_FILE)),
      parts: sha256(read(PARTS_FILE)),
      runner: runnerSha256(runner),
      run: CI.run,
      attempt: CI.attempt,
    },
    faults: [...manifestFaults(manifest), ...baselineFaults(expected, manifest), ...partsFaults(parts, manifest)],
  };
}

function runnerFaults(repo: string, files: Map<string, Buffer>): string[] {
  const committed = new Map([...files].filter(([path]) => path.startsWith(`${BREAKS_DIR}/`)));
  const differing = differingFiles(committed, filesUnder(repo, BREAKS_DIR));
  return differing.length === 0 ? [] : [`the running battery is not the commit's: ${differing.join(', ')}`];
}

function endTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (ON_WINDOWS) {
    const shell = join(process.env[WINDOWS_ROOT] ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', STOP_TREE.replace('ROOT', String(child.pid))], { env: childEnv({}), windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    return;
  }
}

function notStarted(why: string): Ran {
  return { ending: { exit: null, signal: null, cutoff: false, spawnError: `${FAULT.notStarted}: ${why}` }, ms: 0, output: '' };
}

function run(argv: string[], cwd: string, log: string, limitMs: number, extra: Record<string, string>): Promise<Ran> {
  if (interrupted !== null) return Promise.resolve(notStarted(interrupted));
  const [command = '', ...args] = argv;
  const started = Date.now();
  const fd = openSync(log, 'wx');
  return new Promise((resolve) => {
    let cutoff = false;
    let settled = false;
    const child = spawn(command, args, { cwd, env: childEnv(extra), stdio: ['ignore', fd, fd], detached: !ON_WINDOWS, windowsHide: true });
    current = child;
    const timer = setTimeout(() => {
      cutoff = true;
      endTree(child);
    }, limitMs);
    const done = (exit: number | null, signal: string | null, spawnError: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current = null;
      closeSync(fd);
      resolve({ ending: { exit, signal, cutoff, spawnError }, ms: Date.now() - started, output: readFileSync(log, 'utf8') });
    };
    child.on('error', (error) => done(null, null, error.message));
    child.on('exit', (exit, signal) => done(exit, signal, null));
  });
}

async function runVitest(args: string[], tree: string, log: string): Promise<Ran & { report: Report | null; reportError: string | null }> {
  const path = `${log}.report.json`;
  const ran = await run([process.execPath, join(tree, ...VITEST_BIN), ...VITEST_ARGS, ...args], tree, log, PHASE_LIMIT_MS, { [REPORT_VARIABLE]: path });
  if (!existsSync(path)) return { ...ran, report: null, reportError: 'no report written' };
  try {
    return { ...ran, report: reportOf(readFileSync(path, 'utf8'), tree), reportError: null };
  } catch (error) {
    return { ...ran, report: null, reportError: error instanceof Error ? error.message : String(error) };
  }
}

function ending(ran: Ran): string {
  const how = ran.ending.spawnError ?? (ran.ending.cutoff ? 'cut off at its limit' : ran.ending.signal !== null ? `signal ${ran.ending.signal}` : `exit ${ran.ending.exit}`);
  return `${how}, ${ran.ms} ms`;
}

function showLog(label: string, ran: Ran): void {
  say(`${LOG_GROUP.start}${label}: ${ending(ran)}`);
  process.stdout.write(ran.output === '' || ran.output.endsWith('\n') ? ran.output : `${ran.output}\n`);
  say(LOG_GROUP.end);
}

function plantFile(tree: string, id: string, site: number, suffix: string): string {
  return join(tree, PLANTS_DIR, `${id}.${site}.${suffix}`);
}

async function runRow(row: Row, tree: string, logs: string): Promise<{ result: RowResult; detail: Record<string, unknown> }> {
  const log = (phase: string): string => join(logs, `${row.id}.${phase}.log`);
  const targets = [...new Set(row.sites.map((site) => site.target))];
  const committed = new Map(targets.map((target) => [target, readFileSync(join(tree, target))]));
  const plants = row.sites.map((site, at) => ({ site, before: readFileSync(plantFile(tree, row.id, at + 1, BEFORE_SUFFIX)), after: readFileSync(plantFile(tree, row.id, at + 1, AFTER_SUFFIX)) }));
  const applied = applyPlants(committed, plants);
  const detail: Record<string, unknown> = { id: row.id, targets: Object.fromEntries([...committed].map(([target, bytes]) => [target, sha256(bytes)])) };
  const invalid = (faults: string[]): { result: RowResult; detail: Record<string, unknown> } => ({ result: { id: row.id, rowClass: null, first: null, credited: false, faults }, detail: { ...detail, faults } });
  if (applied.faults.length > 0) return invalid(applied.faults);
  const args = [...CONFIG_ARGS[row.config], ...row.tests];
  const own = await runVitest(args, tree, log('own'));
  const ownFaults = [...(own.reportError === null ? [] : [`${FAULT.noReport}: ${PHASES.own}: ${own.reportError}`]), ...greenFaults(PHASES.own, own.ending, own.report, row.tests, null)];
  detail['own'] = ending(own);
  if (ownFaults.length > 0 || own.report === null) {
    showLog(`${row.id} ${PHASES.own}`, own);
    return invalid(ownFaults);
  }
  const ownCases = caseIds(own.report);
  const faults: string[] = [];
  let typecheck: Ran;
  let planted: Awaited<ReturnType<typeof runVitest>>;
  try {
    for (const [target, bytes] of applied.planted) writeFileSync(join(tree, target), bytes);
    const kept = [...applied.planted].every(([target, bytes]) => readFileSync(join(tree, target)).equals(bytes));
    if (!kept) faults.push(`${FAULT.notApplied}: the planted bytes are not as written`);
    typecheck = await run([process.execPath, join(tree, ...TSC_BIN), '-p', TYPECHECK_PROJECT], tree, log('typecheck'), TYPECHECK_LIMIT_MS, {});
    planted = await runVitest(args, tree, log('planted'));
  } finally {
    for (const [target, bytes] of committed) writeFileSync(join(tree, target), bytes);
  }
  const notRestored = targets.filter((target) => !readFileSync(join(tree, target)).equals(committed.get(target) ?? Buffer.alloc(0)));
  if (notRestored.length > 0) faults.push(`${FAULT.notRestored}: ${notRestored.join(', ')}`);
  const errors = typecheckErrors(typecheck.output);
  const typecheckDone = typecheck.ending.spawnError === null && !typecheck.ending.cutoff && typecheck.ending.signal === null;
  if (!typecheckDone) faults.push(`${FAULT.typecheck}: ${ending(typecheck)}`);
  else if (!sameList(errors, row.typecheck)) faults.push(`${FAULT.typecheck}: ${JSON.stringify(errors)}, required ${JSON.stringify(row.typecheck)}`);
  if (planted.reportError !== null) faults.push(`${FAULT.noReport}: ${PHASES.planted}: ${planted.reportError}`);
  const observed = observePlanted(row, planted.ending, planted.report, ownCases);
  faults.push(...observed.faults);
  const restored = notRestored.length === 0 ? await runVitest(args, tree, log('restored')) : { ...notStarted('not restored'), report: null, reportError: null };
  faults.push(...(restored.reportError === null ? [] : [`${FAULT.noReport}: ${PHASES.restored}: ${restored.reportError}`]), ...greenFaults(PHASES.restored, restored.ending, restored.report, row.tests, ownCases));
  if (faults.length > 0) {
    showLog(`${row.id} ${PHASES.planted}`, planted);
    showLog(`${row.id} ${PHASES.restored}`, restored);
  }
  if (!typecheckDone || !sameList(errors, row.typecheck)) showLog(`${row.id} ${PHASES.typecheck}`, typecheck);
  const result: RowResult = { id: row.id, rowClass: observed.rowClass, first: observed.first, credited: faults.length === 0 && observed.rowClass === 'red', faults };
  return {
    result,
    detail: {
      ...detail,
      typecheck: { ending: ending(typecheck), errors },
      planted: { ending: ending(planted), sha256: Object.fromEntries([...applied.planted].map(([target, bytes]) => [target, sha256(bytes)])), witnesses: row.witnesses.map((witness, at) => ({ ...witness, found: observed.found[at] ?? false })), first: observed.first },
      restored: ending(restored),
      restoredExactly: notRestored.length === 0,
      faults,
    },
  };
}

function optionsOf(args: string[]): Options {
  const options: Options = { part: null, receipt: null, only: null, collect: null, partsJob: null };
  for (let at = 0; at < args.length; at += 2) {
    const name = args[at];
    const value = args[at + 1];
    if (value === undefined || value === '') throw new Error(`${name}: no value`);
    if (name === OPTIONS.part) options.part = Number(value);
    else if (name === OPTIONS.receipt) options.receipt = value;
    else if (name === OPTIONS.only) options.only = value.split(',');
    else if (name === OPTIONS.collect) options.collect = value;
    else if (name === OPTIONS.partsJob) options.partsJob = value;
    else throw new Error(`unknown option ${name}; the options are ${Object.values(OPTIONS).join(', ')}`);
  }
  if (options.part !== null && (!Number.isInteger(options.part) || options.part < 1)) throw new Error(`${OPTIONS.part}: not a part number`);
  if ((options.part === null) !== (options.receipt === null)) throw new Error(`${OPTIONS.part} and ${OPTIONS.receipt} go together`);
  if ([options.part, options.only, options.collect].filter((value) => value !== null).length > 1) throw new Error(`one of ${OPTIONS.part}, ${OPTIONS.only} and ${OPTIONS.collect} at a time`);
  if ((options.collect === null) !== (options.partsJob === null)) throw new Error(`${OPTIONS.collect} and ${OPTIONS.partsJob} go together`);
  return options;
}

function collectMode(repo: string, commit: string, dir: string, partsJob: string): boolean {
  const files = commitFiles(repo, commit, BREAKS_DIR);
  const runner = runnerFaults(repo, files);
  const papers = papersOf(files, repo, commit);
  const receipts: Receipt[] = readdirSync(dir).filter((name) => name.endsWith('.json')).sort().map((name) => receiptOf(readFileSync(join(dir, name), 'utf8'), name));
  say(`IDENTITY ${JSON.stringify({ ...papers.identity, ...CI, node: process.version, receipts: receipts.length })}`);
  const verdict = collect(receipts, papers.manifest, papers.expected, papers.parts, papers.identity, partsJob);
  for (const line of verdict.lines) say(line);
  say(`TOTALS ${JSON.stringify({ ...verdict.totals, papersFaults: papers.faults, runnerFaults: runner })}`);
  return verdict.ok && papers.faults.length === 0 && runner.length === 0;
}

function selection(options: Options, papers: Papers): Row[] {
  const ids = options.part !== null ? papers.parts[options.part - 1] : options.only;
  if (ids === undefined) throw new Error(`${OPTIONS.part} ${options.part}: there are ${papers.parts.length} parts`);
  if (ids === null) return papers.manifest.rows;
  const unknown = ids.filter((id) => !papers.manifest.rows.some((row) => row.id === id));
  if (unknown.length > 0) throw new Error(`not executable rows of the manifest: ${unknown.join(', ')}`);
  return ids.flatMap((id) => papers.manifest.rows.filter((row) => row.id === id));
}

async function battery(options: Options, repo: string, commit: string, tree: string, logs: string, results: RowResult[], partFaults: string[]): Promise<Papers> {
  const files = commitFiles(repo, commit, null);
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(tree, path)), { recursive: true });
    writeFileSync(join(tree, path), bytes, { flag: 'wx' });
  }
  const papers = papersOf(files, repo, commit);
  partFaults.push(...runnerFaults(repo, files), ...papers.faults);
  if (!existsSync(join(repo, DEPENDENCIES_DIR))) throw new Error(`no ${DEPENDENCIES_DIR} beside the candidate: install the locked dependencies first`);
  cpSync(join(repo, DEPENDENCIES_DIR), join(tree, DEPENDENCIES_DIR), { recursive: true, dereference: true });
  const rows = selection(options, papers);
  const missing = rows.some((row) => row.config === 'rig') ? RIG_VARIABLES.filter((name) => !process.env[name]) : [];
  if (missing.length > 0) partFaults.push(`the rig needs ${missing.join(' and ')}`);
  const checks = [...files.keys()].filter((path) => path.startsWith(`${BREAKS_DIR}/`) && path.endsWith(OFFLINE_SUFFIX));
  const offline = await runVitest(['--config', OFFLINE_CONFIG], tree, join(logs, 'offline.log'));
  const offlineFaults = [...(offline.reportError === null ? [] : [`${FAULT.noReport}: ${PHASES.offline}: ${offline.reportError}`]), ...greenFaults(PHASES.offline, offline.ending, offline.report, checks, null)];
  const pristine = await run([process.execPath, join(tree, ...TSC_BIN), '-p', TYPECHECK_PROJECT], tree, join(logs, 'pristine-typecheck.log'), TYPECHECK_LIMIT_MS, {});
  const pristineErrors = typecheckErrors(pristine.output);
  const pristineFaults = pristine.ending.exit === 0 && pristineErrors.length === 0 ? [] : [`${FAULT.typecheck}: ${PHASES.pristine}: ${ending(pristine)} ${JSON.stringify(pristineErrors)}`];
  if (offlineFaults.length > 0) showLog(PHASES.offline, offline);
  if (pristineFaults.length > 0) showLog(PHASES.pristine, pristine);
  partFaults.push(...offlineFaults, ...pristineFaults);
  say(`IDENTITY ${JSON.stringify({ ...papers.identity, parents: [...git(repo, ['cat-file', '-p', commit]).toString().matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1]), ...CI, node: process.version, platform: `${process.platform} ${process.arch}`, phaseLimitMs: PHASE_LIMIT_MS, files: files.size, childEnv: Object.keys(childEnv({})), logs })}`);
  say(`PREFLIGHT ${JSON.stringify({ manifest: papers.manifest.ids.length, executable: papers.manifest.rows.length, notRun: papers.manifest.notRun.map((row) => row.id), excluded: papers.manifest.excluded.map((row) => row.id), parts: papers.parts.length, selected: rows.map((row) => row.id), offline: { ending: ending(offline), cases: offline.report === null ? null : caseIds(offline.report).length }, pristineTypecheck: pristineErrors, faults: partFaults })}`);
  if (partFaults.length > 0) return papers;
  for (const row of rows) {
    if (interrupted !== null) break;
    const { result, detail } = await runRow(row, tree, logs);
    results.push(result);
    const expected = papers.expected.find((item) => item.id === row.id);
    say(`DETAIL ${JSON.stringify({ ...detail, expected: expected ?? null })}`);
    say(rowLine(result, expected).line);
  }
  return papers;
}

async function main(): Promise<number> {
  const options = optionsOf(process.argv.slice(2));
  const repo = git(dirname(fileURLToPath(import.meta.url)), ['rev-parse', '--show-toplevel']).toString().trim();
  const commit = git(repo, ['rev-parse', 'HEAD']).toString().trim();
  if (options.collect !== null && options.partsJob !== null) {
    const ok = collectMode(repo, commit, options.collect, options.partsJob);
    say(ok ? 'BATTERY PASS' : 'BATTERY FAIL');
    return ok ? 0 : 1;
  }
  const before = census(repo);
  const runDir = join(tmpdir(), WORK_NAME, `run-${Date.now()}-${process.pid}`);
  const tree = join(runDir, 'tree');
  const logs = join(runDir, 'logs');
  mkdirSync(logs, { recursive: true });
  for (const signal of INTERRUPTS) {
    process.on(signal, () => {
      interrupted = signal;
      if (current !== null) endTree(current);
    });
  }
  const results: RowResult[] = [];
  const partFaults: string[] = [];
  let papers: Papers | null = null;
  try {
    papers = await battery(options, repo, commit, tree, logs, results, partFaults);
  } catch (error) {
    partFaults.push(error instanceof Error ? error.message : String(error));
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
  const after = census(repo);
  const treeRemoved = !existsSync(tree);
  if (before !== after) partFaults.push(`the checkout changed: ${before} became ${after}`);
  if (!treeRemoved) partFaults.push(`the tree was not removed: ${relative(tmpdir(), tree)}`);
  if (interrupted !== null) partFaults.push(`${FAULT.interrupted}: ${interrupted}`);
  say(`CANDIDATE ${JSON.stringify({ before, after, unchanged: before === after, treeRemoved })}`);
  if (options.part !== null && options.receipt !== null) {
    const identity = papers?.identity ?? { commit, tree: NO_PAPERS, manifest: NO_PAPERS, baseline: NO_PAPERS, parts: NO_PAPERS, runner: NO_PAPERS, run: CI.run, attempt: CI.attempt };
    writeFileSync(options.receipt, JSON.stringify({ identity, part: options.part, rows: results, partFaults }, null, 1), { flag: 'wx' });
  }
  const holds = results.every((result) => rowLine(result, papers?.expected.find((item) => item.id === result.id)).holds);
  if (options.only !== null) {
    const ok = holds && partFaults.length === 0 && results.length === options.only.length;
    say(`SUBSET of ${results.length} rows ${ok ? 'holds' : 'DOES NOT HOLD'}: not a verdict on the battery${partFaults.length === 0 ? '' : `; faults ${JSON.stringify(partFaults)}`}; logs in ${logs}`);
    return ok ? 0 : 1;
  }
  if (options.part !== null) {
    const ok = holds && partFaults.length === 0;
    say(`PART ${options.part} ${ok ? 'HOLDS' : 'FAILS'}${partFaults.length === 0 ? '' : `: ${JSON.stringify(partFaults)}`}; logs in ${logs}`);
    return ok ? 0 : 1;
  }
  if (papers === null) {
    say(`BATTERY FAIL: ${JSON.stringify(partFaults)}`);
    return 1;
  }
  const verdict = collect([{ identity: papers.identity, part: 1, rows: results, partFaults }], papers.manifest, papers.expected, [papers.manifest.rows.map((row) => row.id)], papers.identity, 'success');
  say(`TOTALS ${JSON.stringify(verdict.totals)}`);
  say(`${verdict.ok ? 'BATTERY PASS' : 'BATTERY FAIL'}; logs in ${logs}`);
  return verdict.ok ? 0 : 1;
}

process.exitCode = await main();
