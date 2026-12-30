import { CLASSES, CONFIGS, CREDITED, duplicates, equalsBaseline, FAULT, firstMet, idsSha256, RED_ELSEWHERE, sha256 } from './observe.js';
import type { Config, Diagnostic, Expected, Failure, FailureShown, HookFailure, Row, RowClass, Site } from './observe.js';
import { fields, list, parsed, text, texts, whole } from './shape.js';

/** The census of the manifest's 100 ids, in its order: a row added, dropped, renamed or moved changes it. */
export const MANIFEST_IDS_SHA256 = 'ced415470d1446c61d6c36b25e6751945457c1e7165a7157a6b46e9b730f7dd8';

const UNIT_TEST = /\.test\.ts$/;
const RIG_TEST = /^tests\/rig\/[^/]+\.rig\.ts$/;
const SUCCESS = 'success';
const FEWEST_LISTED_FIRSTS = 2;

export interface NotRun {
  id: string;
  reason: string;
}

export interface Excluded {
  id: string;
  why: string;
}

export interface Manifest {
  ids: string[];
  rows: Row[];
  notRun: NotRun[];
  excluded: Excluded[];
}

function failureOf(value: unknown, what: string): Failure {
  const item = fields(value, what);
  return { file: text(item.get('file'), `${what}: file`), test: text(item.get('test'), `${what}: test`), error: text(item.get('error'), `${what}: error`, true), frames: texts(item.get('frames'), `${what}: frames`) };
}

function hookOf(value: unknown, what: string): HookFailure {
  const item = fields(value, what);
  return { file: text(item.get('file'), `${what}: file`), error: text(item.get('error'), `${what}: error`, true), frames: texts(item.get('frames'), `${what}: frames`) };
}

function diagnosticOf(value: unknown, what: string): Diagnostic | null {
  if (value === undefined) return null;
  const item = fields(value, what);
  if (item.has('first') === item.has('hook')) throw new Error(`${what}: names its first failure or its hook, not both or neither`);
  return item.has('first') ? { first: failureOf(item.get('first'), `${what}: first`) } : { hook: hookOf(item.get('hook'), `${what}: hook`) };
}

function configOf(value: unknown, what: string): Config {
  const config = CONFIGS.find((name) => name === value);
  if (config === undefined) throw new Error(`${what}: not one of ${CONFIGS.join(', ')}`);
  return config;
}

function classOf(value: unknown, what: string): RowClass {
  const rowClass = CLASSES.find((name) => name === value);
  if (rowClass === undefined) throw new Error(`${what}: not one of ${CLASSES.join(', ')}`);
  return rowClass;
}

function firstsOf(value: unknown, rowClass: RowClass, id: string): Failure[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return [failureOf(value, `${id}: first`)];
  if (value.length < FEWEST_LISTED_FIRSTS) throw new Error(`${id}: a list of first failures holds two or more; one is written as itself`);
  if (rowClass !== RED_ELSEWHERE) throw new Error(`${id}: more than one first failure goes with red elsewhere alone: credit is one assertion`);
  return value.map((item, at) => failureOf(item, `${id}: first ${at + 1}`));
}

function siteOf(value: unknown, what: string): Site {
  const item = fields(value, what);
  return { target: text(item.get('target'), `${what}: target`), beforeSha256: text(item.get('beforeSha256'), `${what}: beforeSha256`), afterSha256: text(item.get('afterSha256'), `${what}: afterSha256`) };
}

/** The manifest read from its JSON, every row's shape checked; its census and consistency are `manifestFaults`. */
export function manifestOf(json: string): Manifest {
  const top = parsed(json, 'manifest');
  const excluded = list(top.get('excluded'), 'manifest: excluded').map((value, at) => {
    const item = fields(value, `manifest: excluded ${at}`);
    return { id: text(item.get('id'), `manifest: excluded ${at}: id`), why: text(item.get('why'), `manifest: excluded ${at}: why`) };
  });
  const ids: string[] = [];
  const rows: Row[] = [];
  const notRun: NotRun[] = [];
  for (const [at, value] of list(top.get('rows'), 'manifest: rows').entries()) {
    const item = fields(value, `manifest: row ${at}`);
    const id = text(item.get('id'), `manifest: row ${at}: id`);
    ids.push(id);
    if (item.has('notRun')) {
      notRun.push({ id, reason: text(item.get('notRun'), `${id}: notRun`) });
      continue;
    }
    rows.push({
      id,
      config: configOf(item.get('config'), `${id}: config`),
      tests: texts(item.get('tests'), `${id}: tests`),
      sites: list(item.get('sites'), `${id}: sites`).map((site, index) => siteOf(site, `${id}: site ${index + 1}`)),
      typecheck: texts(item.get('typecheck'), `${id}: typecheck`),
      witnesses: list(item.get('witnesses'), `${id}: witnesses`).map((witness, index) => failureOf(witness, `${id}: witness ${index + 1}`)),
    });
  }
  return { ids, rows, notRun, excluded };
}

/** The manifest's faults: its census, a repeated or excluded id, and each row's tests and witnesses against its own selection. */
export function manifestFaults(manifest: Manifest): string[] {
  const faults: string[] = [];
  const census = idsSha256(manifest.ids);
  if (census !== MANIFEST_IDS_SHA256) faults.push(`the manifest's ids are not the frozen census: ${census}`);
  const repeated = duplicates(manifest.ids);
  if (repeated.length > 0) faults.push(`repeated ids: ${repeated.join(', ')}`);
  const back = manifest.excluded.filter((item) => manifest.ids.includes(item.id));
  if (back.length > 0) faults.push(`excluded ids among the rows: ${back.map((item) => item.id).join(', ')}`);
  for (const row of manifest.rows) {
    const shape = row.config === 'unit' ? UNIT_TEST : RIG_TEST;
    if (row.tests.length === 0 || row.tests.some((file) => !shape.test(file))) faults.push(`${row.id}: its tests are not ${row.config} test files`);
    if (row.sites.length === 0) faults.push(`${row.id}: no site`);
    if (row.witnesses.some((witness) => !row.tests.includes(witness.file))) faults.push(`${row.id}: a witness outside its tests`);
  }
  return faults;
}

/**
 * The baseline read from its JSON. A line's first failure is written as itself, or as a list of two or more where its
 * row's case fails in more than one way; the reader refuses such a list on any class but red elsewhere.
 */
export function baselineOf(json: string): Expected[] {
  return list(parsed(json, 'baseline').get('rows'), 'baseline: rows').map((value, at) => {
    const item = fields(value, `baseline: row ${at}`);
    const id = text(item.get('id'), `baseline: row ${at}: id`);
    const rowClass = classOf(item.get('class'), `${id}: class`);
    return {
      id,
      rowClass,
      first: firstsOf(item.get('first'), rowClass, id),
      specError: diagnosticOf(item.get('specError'), `${id}: specError`),
      allowedHook: item.has('allowedHook') ? { ...hookOf(item.get('allowedHook'), `${id}: allowedHook`), skipped: whole(fields(item.get('allowedHook'), `${id}: allowedHook`).get('skipped'), `${id}: allowedHook: skipped`) } : null,
    };
  });
}

/**
 * The baseline's faults against the manifest: the same ids in the same order, and each line possible for its row. A
 * first failure goes with red elsewhere alone, a spec error's diagnostic with a spec error alone, and an allowed hook
 * with red alone, in a file of the row's tests that holds none of its witnesses.
 */
export function baselineFaults(expected: Expected[], manifest: Manifest): string[] {
  const faults: string[] = [];
  const ids = expected.map((item) => item.id);
  if (idsSha256(ids) !== idsSha256(manifest.ids)) faults.push(`the baseline's ids are not the manifest's, in its order`);
  for (const item of expected) {
    const row = manifest.rows.find((entry) => entry.id === item.id);
    const notRun = manifest.notRun.some((entry) => entry.id === item.id);
    if (notRun !== (item.rowClass === 'not-run')) faults.push(`${item.id}: not run in one and not the other`);
    if ((item.rowClass === RED_ELSEWHERE) !== (item.first.length > 0)) faults.push(`${item.id}: a first failure goes with red elsewhere alone`);
    if ((item.rowClass === 'spec-error') !== (item.specError !== null)) faults.push(`${item.id}: a declared diagnostic goes with a spec error alone`);
    if (item.allowedHook !== null && item.rowClass !== CREDITED) faults.push(`${item.id}: an allowed hook goes with red alone`);
    if (row === undefined) continue;
    if (item.rowClass === CREDITED && row.witnesses.length === 0) faults.push(`${item.id}: red with no witness`);
    const diagnosed = item.specError === null ? null : 'first' in item.specError ? item.specError.first.file : item.specError.hook.file;
    if (diagnosed !== null && !row.tests.includes(diagnosed)) faults.push(`${item.id}: its spec error's diagnostic is outside its tests`);
    const allowed = item.allowedHook?.file ?? null;
    if (allowed !== null && (!row.tests.includes(allowed) || row.witnesses.some((witness) => witness.file === allowed))) faults.push(`${item.id}: its allowed hook is not in another file of its tests`);
  }
  return faults;
}

/** The parts read from their JSON: a list of id lists. */
export function partsOf(json: string): string[][] {
  return list(parsed(json, 'parts').get('parts'), 'parts: parts').map((part, at) => texts(part, `parts: part ${at + 1}`));
}

/** The parts' faults: together they hold every executable row exactly once, and nothing else. */
export function partsFaults(parts: string[][], manifest: Manifest): string[] {
  const assigned = parts.flat();
  const executable = manifest.rows.map((row) => row.id);
  const faults: string[] = [];
  if (parts.some((part) => part.length === 0)) faults.push('an empty part');
  const repeated = duplicates(assigned);
  if (repeated.length > 0) faults.push(`ids in more than one part: ${repeated.join(', ')}`);
  const missing = executable.filter((id) => !assigned.includes(id));
  if (missing.length > 0) faults.push(`executable ids in no part: ${missing.join(', ')}`);
  const extra = assigned.filter((id) => !executable.includes(id));
  if (extra.length > 0) faults.push(`ids in a part that are not executable rows: ${extra.join(', ')}`);
  return faults;
}

function occurrences(haystack: Buffer, needle: Buffer): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); needle.length > 0 && at !== -1; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

export interface Plant {
  site: Site;
  before: Buffer;
  after: Buffer;
}

/**
 * A row's plants applied in order to the committed bytes of their targets: each site's before bytes must have the
 * manifest's sha256 and occur exactly once in its target as it stands when that site is applied. Nothing is written.
 */
export function applyPlants(committed: Map<string, Buffer>, plants: Plant[]): { planted: Map<string, Buffer>; faults: string[] } {
  const planted = new Map(committed);
  const faults: string[] = [];
  for (const [at, plant] of plants.entries()) {
    const what = `site ${at + 1}, ${plant.site.target}`;
    if (sha256(plant.before) !== plant.site.beforeSha256 || sha256(plant.after) !== plant.site.afterSha256) faults.push(`${FAULT.fixture}: ${what}`);
    const current = planted.get(plant.site.target);
    if (current === undefined) {
      faults.push(`${FAULT.notApplied}: ${what}: no such target`);
      continue;
    }
    const count = occurrences(current, plant.before);
    if (count !== 1) {
      faults.push(`${FAULT.notApplied}: ${what}: its before bytes occur ${count} times`);
      continue;
    }
    const start = current.indexOf(plant.before);
    planted.set(plant.site.target, Buffer.concat([current.subarray(0, start), plant.after, current.subarray(start + plant.before.length)]));
  }
  return { planted, faults };
}

/** The files that differ between two sets of files by path, and the paths in one alone. */
export function differingFiles(a: Map<string, Buffer>, b: Map<string, Buffer>): string[] {
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
  return paths.filter((path) => {
    const left = a.get(path);
    const right = b.get(path);
    return left === undefined || right === undefined || !left.equals(right);
  });
}

/** What binds a part's receipt to the run: the candidate, the sha256 of the manifest, baseline, parts and runner, the workflow run and its attempt. */
export interface Identity {
  commit: string;
  tree: string;
  manifest: string;
  baseline: string;
  parts: string;
  runner: string;
  run: string;
  attempt: string;
}

/** One row as a part observed it. */
export interface RowResult {
  id: string;
  rowClass: RowClass | null;
  first: Failure | null;
  credited: boolean;
  faults: string[];
}

export interface Receipt {
  identity: Identity;
  part: number;
  rows: RowResult[];
  partFaults: string[];
}

function identityOf(value: unknown, what: string): Identity {
  const item = fields(value, what);
  const field = (name: keyof Identity): string => text(item.get(name), `${what}: ${name}`);
  return { commit: field('commit'), tree: field('tree'), manifest: field('manifest'), baseline: field('baseline'), parts: field('parts'), runner: field('runner'), run: field('run'), attempt: field('attempt') };
}

/** A receipt read from its JSON. */
export function receiptOf(json: string, what: string): Receipt {
  const top = parsed(json, what);
  const rows = list(top.get('rows'), `${what}: rows`).map((value, at) => {
    const item = fields(value, `${what}: row ${at}`);
    const id = text(item.get('id'), `${what}: row ${at}: id`);
    const rowClass = item.get('rowClass') === null ? null : classOf(item.get('rowClass'), `${what}: ${id}: rowClass`);
    const credited = item.get('credited');
    if (typeof credited !== 'boolean') throw new Error(`${what}: ${id}: credited is not true or false`);
    return { id, rowClass, first: item.get('first') === null ? null : failureOf(item.get('first'), `${what}: ${id}: first`), credited, faults: texts(item.get('faults'), `${what}: ${id}: faults`) };
  });
  return { identity: identityOf(top.get('identity'), `${what}: identity`), part: whole(top.get('part'), `${what}: part`), rows, partFaults: texts(top.get('partFaults'), `${what}: partFaults`) };
}

/**
 * A row's line and whether it holds: valid, credited only when red, and equal to its baseline. An equal line whose
 * baseline names more than one first failure says which one the row met.
 */
export function rowLine(result: RowResult, expected: Expected | undefined): { line: string; holds: boolean; equal: boolean; credited: boolean } {
  const equal = equalsBaseline(result.rowClass, result.first, expected);
  const credited = result.faults.length === 0 && result.rowClass === CREDITED;
  const holds = equal && result.faults.length === 0 && credited === result.credited;
  const observed = result.rowClass ?? 'INVALID';
  const met = equal && expected !== undefined && expected.first.length >= FEWEST_LISTED_FIRSTS ?` (first failure ${firstMet(result.first, expected)} of ${expected.first.length})` : '';
  const first = result.rowClass === 'red-elsewhere' && result.first !== null ? ` first ${result.first.file} > ${result.first.test} ${result.first.error} at ${result.first.frames.join(' < ')}` : '';
  const faults = result.faults.length === 0 ? '' : ` faults ${JSON.stringify(result.faults)}`;
  return { line: `ROW ${result.id} expected ${expected?.rowClass ?? 'NONE'} observed ${observed} credited ${credited ? 'yes' : 'no'} ${equal ? 'equal' : 'DIFFERS'}${met}${first}${faults}`, holds, equal, credited };
}

/**
 * What a part prints for a row: its line, and when the row does not hold, its planted run's first failed case whole,
 * by its case, its error's name and message, and its frames. The message is printed and never compared.
 */
export function rowLines(result: RowResult, expected: Expected | undefined, shown: FailureShown | null): string[] {
  const line = rowLine(result, expected);
  if (line.holds) return [line.line];
  return [line.line, `PLANTED FIRST ${result.id} ${shown === null ? 'none: no failed case was reported' : JSON.stringify(shown)}`];
}

export interface Totals {
  expected: number;
  observed: number;
  notRun: number;
  credited: number;
  missing: string[];
  duplicate: string[];
  extra: string[];
  differing: string[];
  invalid: string[];
  classes: Record<string, { expected: number; observed: number }>;
  parts: { expected: number; received: number[]; missing: number[]; duplicate: number[]; misassigned: number[]; failed: number[]; otherIdentity: number[] };
  partsJob: string;
}

/**
 * The battery's verdict from every part's receipt. It holds only when every part sent one receipt bound to this run's
 * identity, each part ran exactly its assigned ids, every executable row appears once and holds, and the parts' job
 * succeeded. A not-run row counts in the census from the manifest, never as observed.
 */
export function collect(receipts: Receipt[], manifest: Manifest, expected: Expected[], parts: string[][], identity: Identity, partsJob: string): { lines: string[]; totals: Totals; ok: boolean } {
  const numbers = receipts.map((receipt) => receipt.part);
  const wanted = parts.map((_, at) => at + 1);
  const rows = receipts.flatMap((receipt) => receipt.rows);
  const seen = rows.map((row) => row.id);
  const executable = manifest.rows.map((row) => row.id);
  const lines: string[] = [];
  const differing: string[] = [];
  const invalid: string[] = [];
  let credited = 0;
  const classes: Record<string, { expected: number; observed: number }> = Object.fromEntries(CLASSES.map((name) => [name, { expected: 0, observed: 0 }]));
  for (const item of expected) {
    const tally = classes[item.rowClass];
    if (tally !== undefined) tally.expected += 1;
  }
  for (const id of manifest.ids) {
    const notRun = manifest.notRun.find((entry) => entry.id === id);
    const want = expected.find((item) => item.id === id);
    if (notRun !== undefined) {
      const equal = want?.rowClass === 'not-run';
      if (!equal) differing.push(id);
      lines.push(`ROW ${id} expected ${want?.rowClass ?? 'NONE'} NOT RUN credited no ${equal ? 'equal' : 'DIFFERS'} reason ${notRun.reason}`);
      continue;
    }
    const result = rows.find((row) => row.id === id);
    if (result === undefined) {
      lines.push(`ROW ${id} expected ${want?.rowClass ?? 'NONE'} observed MISSING credited no DIFFERS`);
      continue;
    }
    const line = rowLine(result, want);
    lines.push(line.line);
    if (result.faults.length > 0) invalid.push(id);
    if (!line.holds) differing.push(id);
    if (line.credited) credited += 1;
    const tally = result.rowClass === null ? undefined : classes[result.rowClass];
    if (tally !== undefined) tally.observed += 1;
  }
  const totals: Totals = {
    expected: manifest.ids.length,
    observed: executable.filter((id) => seen.includes(id)).length,
    notRun: manifest.notRun.length,
    credited,
    missing: executable.filter((id) => !seen.includes(id)),
    duplicate: duplicates(seen),
    extra: seen.filter((id) => !executable.includes(id)),
    differing,
    invalid,
    classes,
    parts: {
      expected: parts.length,
      received: [...numbers].sort((a, b) => a - b),
      missing: wanted.filter((part) => !numbers.includes(part)),
      duplicate: [...new Set(numbers.filter((part, at) => numbers.indexOf(part) !== at))],
      misassigned: receipts.filter((receipt) => {
        const assigned = parts[receipt.part - 1];
        return assigned === undefined || receipt.rows.length !== assigned.length || receipt.rows.some((row, at) => row.id !== assigned[at]);
      }).map((receipt) => receipt.part),
      failed: receipts.filter((receipt) => receipt.partFaults.length > 0).map((receipt) => receipt.part),
      otherIdentity: receipts.filter((receipt) => JSON.stringify(receipt.identity) !== JSON.stringify(identity)).map((receipt) => receipt.part),
    },
    partsJob,
  };
  const lists = [totals.missing, totals.duplicate, totals.extra, totals.differing, totals.invalid, totals.parts.missing, totals.parts.duplicate, totals.parts.misassigned, totals.parts.failed, totals.parts.otherIdentity];
  const ok = lists.every((ids) => ids.length === 0) && totals.observed === executable.length && partsJob === SUCCESS;
  return { lines, totals, ok };
}
