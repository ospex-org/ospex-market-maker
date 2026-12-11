import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  accountLockFolder,
  generationsOf,
  judge,
  parseRecord,
  readMachineFacts,
  STATE_LOCK_KEY,
  startTokenFrom,
  systemProbe,
  takeLock,
  type HolderRecord,
  type LockAnswer,
  type ProcessProbe,
} from './index.js';

/** The program each start runs: one take of the lock, held at the barriers its orders name. */
const CHILD = fileURLToPath(new URL('./lock-holder.child.ts', import.meta.url));

/** How often the test looks for a barrier file or a process's end, in milliseconds. */
const LOOK_MS = 20;

/** A whole case's bound, in milliseconds: starts of Node with its loader take most of it. */
const CASE_MS = 60_000;

/** A made-up account, as the account lock's key. */
const ACCOUNT_KEY = '0x8888888888888888888888888888888888888888';

/** One start: its process, its answer once printed, and its exit. */
interface Start {
  child: ChildProcess;
  answer: Promise<LockAnswer>;
  exit: Promise<number | null>;
}

/** The two locks, each in its own folder of a fresh scratch folder. */
interface Locks {
  root: string;
  barriers: string;
  account: { folder: string; key: string };
  state: { folder: string; key: string };
}

const running: ChildProcess[] = [];

afterEach(() => {
  for (const child of running.splice(0)) if (child.exitCode === null) child.kill();
});

function freshLocks(): Locks {
  const root = mkdtempSync(join(tmpdir(), 'locks-'));
  const barriers = join(root, 'barriers');
  mkdirSync(barriers);
  return { root, barriers, account: { folder: accountLockFolder(join(root, 'home')), key: ACCOUNT_KEY }, state: { folder: join(root, 'state'), key: STATE_LOCK_KEY } };
}

function start(lock: { folder: string; key: string }, barriers: string, name: string, holdAt: readonly ('dead' | 'link')[] = [], keep = true): Start {
  const orders = JSON.stringify({ folder: lock.folder, key: lock.key, barriers, name, holdAt, keep });
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD, orders], { stdio: ['ignore', 'pipe', 'pipe'] });
  running.push(child);
  let out = '';
  const answer = new Promise<LockAnswer>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const end = out.indexOf('\n');
      if (end >= 0) resolve(JSON.parse(out.slice(0, end)) as LockAnswer);
    });
    child.on('exit', (code) => reject(new Error(`${name} exited with ${code} before it answered: ${out}`)));
  });
  answer.catch(() => undefined);
  const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, answer, exit };
}

async function arrived(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise((r) => setTimeout(r, LOOK_MS));
}

function release(barriers: string, name: string, what: 'go-dead' | 'go-link' | 'stop'): void {
  writeFileSync(join(barriers, `${name}.${what}`), '');
}

function generationNames(lock: { folder: string; key: string }): string[] {
  return generationsOf(readdirSync(lock.folder), lock.key)
    .sort((a, b) => a - b)
    .map((g) => `${lock.key}.${g}`);
}

function isAlive(pid: number): boolean {
  return systemProbe.pidState(pid) === 'exists';
}

function pidOf(s: Start): number {
  const pid = s.child.pid;
  if (pid === undefined) throw new Error('a start had no pid');
  return pid;
}

/** A record placed at a lock's top generation by hand, written whole. */
function placeRecord(lock: { folder: string; key: string }, generation: number, record: HolderRecord | string): void {
  mkdirSync(lock.folder, { recursive: true });
  writeFileSync(join(lock.folder, `${lock.key}.${generation}`), typeof record === 'string' ? record : JSON.stringify(record));
}

/** The pid of a process that has ended: a start of Node that exits at once. */
async function goneProcessPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  const pid = child.pid;
  await new Promise((r) => child.on('exit', r));
  if (pid === undefined) throw new Error('no pid');
  return pid;
}

const LOCKS = ['account', 'state'] as const;

describe.each(LOCKS)('the %s lock', (which) => {
  it('a second copy while the first runs does not start; it names the live holder’s pid and generation', { timeout: CASE_MS }, async () => {
    const l = freshLocks();
    const lock = l[which];
    const first = start(lock, l.barriers, 'first');
    expect(await first.answer).toMatchObject({ kind: 'held', generation: 1 });
    const second = start(lock, l.barriers, 'second', [], false);
    expect(await second.answer).toMatchObject({ kind: 'refused', reason: 'liveHolder', generation: 1, holder: { pid: pidOf(first) } });
    expect(await second.exit).toBe(0);
    expect(isAlive(pidOf(first))).toBe(true);
    expect(generationNames(lock)).toEqual([`${lock.key}.1`]);
    release(l.barriers, 'first', 'stop');
    expect(await first.exit).toBe(0);
    expect(generationNames(lock)).toEqual([`${lock.key}.1`]);
  });

  it.each([2, 8])('recovery after a kill, %i starts released together at the link: exactly one enters, every other names the winner', { timeout: CASE_MS }, async (n) => {
    const l = freshLocks();
    const lock = l[which];
    const first = start(lock, l.barriers, 'first');
    expect(await first.answer).toMatchObject({ kind: 'held', generation: 1 });
    first.child.kill('SIGKILL');
    await first.exit;
    const starts = Array.from({ length: n }, (_, i) => start(lock, l.barriers, `s${i}`, ['link']));
    await Promise.all(starts.map((_, i) => arrived(join(l.barriers, `s${i}.at-link`))));
    starts.forEach((_, i) => release(l.barriers, `s${i}`, 'go-link'));
    const answers = await Promise.all(starts.map((s) => s.answer));
    const winners = answers.flatMap((a, i) => (a.kind === 'held' ? [i] : []));
    expect(winners).toHaveLength(1);
    const winner = starts[winners[0] ?? -1];
    if (winner === undefined) throw new Error('no winner');
    expect(answers[winners[0] ?? -1]).toMatchObject({ kind: 'held', generation: 2, cameBack: { deadPid: pidOf(first), deadGeneration: 1, why: 'pidGone' } });
    for (const [i, a] of answers.entries()) {
      if (i !== winners[0]) expect(a).toMatchObject({ kind: 'refused', reason: 'liveHolder', generation: 2, holder: { pid: pidOf(winner) } });
    }
    await Promise.all(starts.filter((s) => s !== winner).map((s) => s.exit));
    expect(starts.filter((s) => s.child.exitCode === null).map(pidOf)).toEqual([pidOf(winner)]);
    expect(generationNames(lock)).toEqual([`${lock.key}.1`, `${lock.key}.2`]);
    release(l.barriers, `s${winners[0]}`, 'stop');
    await winner.exit;
  });

  it('a first copy killed: a start alone enters with no hand step, and names the dead pid', { timeout: CASE_MS }, async () => {
    const l = freshLocks();
    const lock = l[which];
    const first = start(lock, l.barriers, 'first');
    await first.answer;
    first.child.kill('SIGKILL');
    await first.exit;
    const again = start(lock, l.barriers, 'again');
    expect(await again.answer).toMatchObject({ kind: 'held', generation: 2, cameBack: { deadPid: pidOf(first), deadGeneration: 1, why: 'pidGone' } });
    expect(isAlive(pidOf(again))).toBe(true);
    release(l.barriers, 'again', 'stop');
    await again.exit;
  });

  it('the clean-release schedule: generation 1 stays after a clean stop, a held start’s link fails, and it names the one holder', { timeout: CASE_MS }, async () => {
    const l = freshLocks();
    const lock = l[which];
    const b = start(lock, l.barriers, 'B');
    expect(await b.answer).toMatchObject({ kind: 'held', generation: 1 });
    const c = start(lock, l.barriers, 'C', ['dead', 'link'], false);
    await arrived(join(l.barriers, 'C.at-dead'));
    release(l.barriers, 'B', 'stop');
    expect(await b.exit).toBe(0);
    expect(generationNames(lock)).toEqual([`${lock.key}.1`]);
    release(l.barriers, 'C', 'go-dead');
    await arrived(join(l.barriers, 'C.at-link'));
    const a = start(lock, l.barriers, 'A');
    expect(await a.answer).toMatchObject({ kind: 'held', generation: 2, cameBack: { deadPid: pidOf(b), deadGeneration: 1 } });
    release(l.barriers, 'C', 'go-link');
    expect(await c.answer).toMatchObject({ kind: 'refused', reason: 'liveHolder', generation: 2, holder: { pid: pidOf(a) } });
    await c.exit;
    expect(isAlive(pidOf(a))).toBe(true);
    expect(generationNames(lock)).toEqual([`${lock.key}.1`, `${lock.key}.2`]);
    release(l.barriers, 'A', 'stop');
    await a.exit;
  });

  it('a record from another host is alive before any local test: refused, even with a pid that is gone here', { timeout: CASE_MS }, async () => {
    const l = freshLocks();
    const lock = l[which];
    placeRecord(lock, 1, { pid: await goneProcessPid(), host: `not-${hostname()}`, bootId: null, startToken: null, nonce: 'n' });
    expect(takeLock(lock.folder, lock.key, readMachineFacts(), systemProbe)).toMatchObject({ kind: 'refused', reason: 'liveHolder', generation: 1, why: 'otherHost' });
    expect(generationNames(lock)).toEqual([`${lock.key}.1`]);
  });

  it('a record naming a pid that is gone enters; one naming a live pid with no start token is refused', { timeout: CASE_MS }, async () => {
    const l = freshLocks();
    const lock = l[which];
    placeRecord(lock, 3, { pid: await goneProcessPid(), host: hostname(), bootId: null, startToken: null, nonce: 'n' });
    expect(takeLock(lock.folder, lock.key, readMachineFacts(), systemProbe)).toMatchObject({ kind: 'held', generation: 4, cameBack: { deadGeneration: 3, why: 'pidGone' } });
    const live = freshLocks()[which];
    placeRecord(live, 1, { pid: process.pid, host: hostname(), bootId: null, startToken: null, nonce: 'n' });
    expect(takeLock(live.folder, live.key, readMachineFacts(), systemProbe)).toMatchObject({ kind: 'refused', reason: 'liveHolder', why: 'livePid', holder: { pid: process.pid } });
  });

  it.runIf(process.platform === 'linux')('Linux: a restarted box, or a live pid with another start token, is dead, and the start enters', () => {
    const facts = readMachineFacts();
    const box = freshLocks()[which];
    placeRecord(box, 1, { pid: process.pid, host: facts.host, bootId: `not-${facts.bootId ?? ''}`, startToken: null, nonce: 'n' });
    expect(takeLock(box.folder, box.key, facts, systemProbe)).toMatchObject({ kind: 'held', generation: 2, cameBack: { why: 'boxRestarted' } });
    const reused = freshLocks()[which];
    placeRecord(reused, 1, { pid: process.pid, host: facts.host, bootId: facts.bootId, startToken: '1', nonce: 'n' });
    expect(takeLock(reused.folder, reused.key, facts, systemProbe)).toMatchObject({ kind: 'held', generation: 2, cameBack: { why: 'pidReused' } });
  });

  it('an unreadable record and an unparsable one are taken as alive: refused and reported', () => {
    const unreadable = freshLocks()[which];
    mkdirSync(join(unreadable.folder, `${unreadable.key}.1`), { recursive: true });
    expect(takeLock(unreadable.folder, unreadable.key, readMachineFacts(), systemProbe)).toMatchObject({ kind: 'refused', reason: 'holderUnknown', generation: 1, why: 'unreadable' });
    const unparsable = freshLocks()[which];
    placeRecord(unparsable, 1, 'not a record');
    expect(takeLock(unparsable.folder, unparsable.key, readMachineFacts(), systemProbe)).toMatchObject({ kind: 'refused', reason: 'holderUnknown', generation: 1, why: 'unparsable' });
  });

  it('a link that fails with another error than EEXIST refuses; no name is made, and the start’s own temporary file is gone', () => {
    const lock = freshLocks()[which];
    const refused = (): never => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    };
    expect(takeLock(lock.folder, lock.key, readMachineFacts(), systemProbe, { link: refused })).toMatchObject({ kind: 'refused', reason: 'linkFailed', generation: 1, code: 'EPERM' });
    expect(readdirSync(lock.folder)).toEqual([]);
    expect(takeLock(lock.folder, lock.key, readMachineFacts(), systemProbe)).toMatchObject({ kind: 'held', generation: 1 });
    expect(readdirSync(lock.folder)).toEqual([`${lock.key}.1`]);
  });
});

describe('the dead test and the record, by values', () => {
  const here = { host: 'box', bootId: 'boot-a' };
  const record = (change: Partial<HolderRecord>): HolderRecord => ({ pid: 4242, host: 'box', bootId: 'boot-a', startToken: '77', nonce: 'n', ...change });
  const probe = (state: 'exists' | 'gone' | 'refused', token: string | null): ProcessProbe => ({ pidState: () => state, startToken: () => token });

  it.each([
    ['another host, its pid gone', record({ host: 'other' }), probe('gone', null), { kind: 'alive', why: 'otherHost' }],
    ['another boot id, its pid live', record({ bootId: 'boot-b' }), probe('exists', '77'), { kind: 'dead', why: 'boxRestarted' }],
    ['its pid gone', record({}), probe('gone', null), { kind: 'dead', why: 'pidGone' }],
    ['its pid live with another token', record({}), probe('exists', '78'), { kind: 'dead', why: 'pidReused' }],
    ['its pid live with its own token', record({}), probe('exists', '77'), { kind: 'alive', why: 'livePid' }],
    ['its pid live, no token to read', record({}), probe('exists', null), { kind: 'alive', why: 'livePid' }],
    ['its pid live, no token recorded', record({ startToken: null }), probe('exists', '78'), { kind: 'alive', why: 'livePid' }],
    ['a pid the system will not answer for', record({}), probe('refused', null), { kind: 'alive', why: 'pidUnknown' }],
    ['no boot id recorded, its pid live', record({ bootId: null }), probe('exists', '77'), { kind: 'alive', why: 'livePid' }],
  ])('%s', (_name, r, p, expected) => {
    expect(judge(r, here, p)).toEqual(expected);
  });

  it('a record is the five fields exactly: a wrong name, an extra field or a wrong type is not a record; their order is free', () => {
    const fields = { pid: 4242, host: 'box', bootId: null, startToken: '77', nonce: 'n' };
    expect(parseRecord(JSON.stringify(fields))).toEqual(fields);
    expect(parseRecord(JSON.stringify({ nonce: 'n', startToken: '77', bootId: null, host: 'box', pid: 4242 }))).toEqual(fields);
    expect(parseRecord(JSON.stringify({ ...fields, pid: undefined, processId: 4242 }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...fields, extra: 1 }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...fields, pid: '4242' }))).toBeNull();
    expect(parseRecord(JSON.stringify({ ...fields, pid: 0 }))).toBeNull();
    expect(parseRecord('[]')).toBeNull();
  });

  it('the start token is field 22 of a stat line, read after the last bracket, whatever the name holds', () => {
    const tail = 'S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 21';
    expect(startTokenFrom(`4242 (node) ${tail}`)).toBe('987654');
    expect(startTokenFrom(`4242 (a) b) c) ${tail}`)).toBe('987654');
    expect(startTokenFrom('4242 (node) S 1 2')).toBeNull();
    expect(startTokenFrom('no bracket')).toBeNull();
  });

  it('generations are the names <key>.<n> with n from 1; a temporary file and other names are not', () => {
    expect(generationsOf(['k.1', 'k.10', 'k.2', 'k.tmp-1-ab', 'k.0', 'k.01', 'kk.3', 'k.'], 'k')).toEqual([10, 2, 1]);
  });
});
