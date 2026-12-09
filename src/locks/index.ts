import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

/**
 * The account lock's folder: one fixed folder for the user, never one the system clears. It is not a setting.
 */
export function accountLockFolder(home: string = homedir()): string {
  return join(home, '.ospex-mm', 'locks');
}

/** The generation an empty folder's first holder takes. */
const FIRST_GENERATION = 1;

/** The state lock's key, in the state folder. */
export const STATE_LOCK_KEY = 'state-lock';

/** Bytes of randomness in a record's nonce. */
const NONCE_BYTES = 16;

/** A record file's mode: the user alone reads and writes it. */
const RECORD_MODE = 0o600;

/** The box's boot id, on Linux. */
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id';

/** A process's start time on Linux is field 22 of its stat file; counted from field 3, the first after the name. */
const START_TOKEN_FIELD_AFTER_NAME = 19;

/** One holder's record: written whole before it gets its name, and never changed after. */
export interface HolderRecord {
  pid: number;
  host: string;
  /** The box's boot id where the system has one; null elsewhere. */
  bootId: string | null;
  /** The process's start token where the system has one; null elsewhere. */
  startToken: string | null;
  nonce: string;
}

/** What the dead test knows of the machine it runs on. */
export interface MachineFacts {
  host: string;
  bootId: string | null;
}

/** What the dead test may ask of a pid: whether it exists, and its start token. */
export interface ProcessProbe {
  pidState(pid: number): 'exists' | 'gone' | 'refused';
  startToken(pid: number): string | null;
}

/** An error's code, where it has one. */
export function errorCode(error: unknown): string | null {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : null;
}

/** The start token in a Linux stat file's text: field 22, read after the last closing bracket; null if it is not there. */
export function startTokenFrom(stat: string): string | null {
  const end = stat.lastIndexOf(')');
  if (end < 0) return null;
  const token = stat.slice(end + 1).trim().split(/\s+/)[START_TOKEN_FIELD_AFTER_NAME];
  return token !== undefined && /^\d+$/.test(token) ? token : null;
}

/** The machine's facts as this process reads them: the host name, and the boot id on Linux. */
export function readMachineFacts(): MachineFacts {
  if (process.platform !== 'linux') return { host: hostname(), bootId: null };
  try {
    return { host: hostname(), bootId: readFileSync(BOOT_ID_PATH, 'utf8').trim() };
  } catch {
    return { host: hostname(), bootId: null };
  }
}

/** The system's answers: `process.kill(pid, 0)` for whether a pid exists, and its stat file on Linux for its start token. */
export const systemProbe: ProcessProbe = {
  pidState(pid) {
    try {
      process.kill(pid, 0);
      return 'exists';
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ESRCH') return 'gone';
      return code === 'EPERM' ? 'exists' : 'refused';
    }
  },
  startToken(pid) {
    if (process.platform !== 'linux') return null;
    try {
      return startTokenFrom(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return null;
    }
  },
};

/** This process's own record, with a fresh nonce. */
export function ownRecord(facts: MachineFacts, probe: ProcessProbe): HolderRecord {
  return { pid: process.pid, host: facts.host, bootId: facts.bootId, startToken: probe.startToken(process.pid), nonce: randomBytes(NONCE_BYTES).toString('hex') };
}

/** A record's keys, sorted and joined: a record has these five and no other. */
const RECORD_KEYS = 'bootId,host,nonce,pid,startToken';

/** Whether a parsed value is an object with string keys, not an array. */
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A record read back from its file: the five fields exactly, each of its type; anything else is null. */
export function parseRecord(text: string): HolderRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  if (Object.keys(value).sort().join(',') !== RECORD_KEYS) return null;
  const { pid, host, bootId, startToken, nonce } = value;
  const nullableText = (v: unknown): v is string | null => v === null || typeof v === 'string';
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  if (typeof host !== 'string' || typeof nonce !== 'string' || !nullableText(bootId) || !nullableText(startToken)) return null;
  return { pid, host, bootId, startToken, nonce };
}

/** Why a holder is taken as alive: each case the dead test cannot call dead. */
export type AliveWhy = 'otherHost' | 'livePid' | 'pidUnknown' | 'unreadable' | 'unparsable';

/** Why a holder is dead: the box restarted, its pid is gone, or its pid is another process's now. */
export type DeadWhy = 'boxRestarted' | 'pidGone' | 'pidReused';

export type Liveness = { kind: 'alive'; why: AliveWhy } | { kind: 'dead'; why: DeadWhy };

/**
 * The dead test, decided without a clock. A record from another host is alive, before any local test. Then the holder
 * is dead when its boot id differs from the box's, when its pid is gone, or when its pid exists with another start
 * token, compared for equality. Anything else is alive: a live pid with its own token, a pid the system will not
 * answer for, an unreadable or unparsable record. Where the system has no boot id or start token, the pid alone decides.
 */
export function judge(record: HolderRecord, here: MachineFacts, probe: ProcessProbe): Liveness {
  if (record.host !== here.host) return { kind: 'alive', why: 'otherHost' };
  if (record.bootId !== null && here.bootId !== null && record.bootId !== here.bootId) return { kind: 'dead', why: 'boxRestarted' };
  const state = probe.pidState(record.pid);
  if (state === 'gone') return { kind: 'dead', why: 'pidGone' };
  if (state === 'refused') return { kind: 'alive', why: 'pidUnknown' };
  const token = probe.startToken(record.pid);
  if (record.startToken !== null && token !== null && token !== record.startToken) return { kind: 'dead', why: 'pidReused' };
  return { kind: 'alive', why: 'livePid' };
}

/** A start that took a dead holder's place: the dead holder's pid and generation, and why it was dead. */
export interface CameBack {
  deadPid: number;
  deadGeneration: number;
  why: DeadWhy;
}

/** The lock's answer: held at a generation, or refused with what decided it. */
export type LockAnswer =
  | { kind: 'held'; folder: string; key: string; generation: number; record: HolderRecord; cameBack: CameBack | null }
  | { kind: 'refused'; folder: string; key: string; reason: 'liveHolder'; generation: number; holder: HolderRecord; why: AliveWhy }
  | { kind: 'refused'; folder: string; key: string; reason: 'holderUnknown'; generation: number; why: AliveWhy; detail: string }
  | { kind: 'refused'; folder: string; key: string; reason: 'linkFailed'; generation: number; code: string | null; detail: string }
  | { kind: 'refused'; folder: string; key: string; reason: 'folderUnusable'; code: string | null; detail: string };

/**
 * Points a test may hold a start at, and the link it may replace with one that fails. The program passes none: each
 * point then returns at once, and the link is `fs.linkSync`.
 */
export interface LockSeams {
  beforeDeadTest?: (generation: number) => void;
  beforeLink?: (generation: number) => void;
  link?: (existing: string, name: string) => void;
}

/** The generations present in a folder for a key, highest first: the names `<key>.<n>`, with n a whole number from 1. */
export function generationsOf(names: readonly string[], key: string): number[] {
  const prefix = `${key}.`;
  return names
    .filter((n) => n.startsWith(prefix) && /^[1-9]\d*$/.test(n.slice(prefix.length)))
    .map((n) => Number(n.slice(prefix.length)))
    .filter((g) => Number.isSafeInteger(g))
    .sort((a, b) => b - a);
}

/** Writes a record to a temporary file in the folder, flushed to disk before it is closed; returns its path. */
function writeTemporary(folder: string, key: string, record: HolderRecord): string {
  const path = join(folder, `${key}.tmp-${record.pid}-${record.nonce}`);
  const fd = openSync(path, 'wx', RECORD_MODE);
  try {
    writeSync(fd, JSON.stringify(record));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return path;
}

/** Removes this start's own temporary file, the one file the lock ever removes. */
export function removeTemporary(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    return;
  }
}

/**
 * Takes a lock: the record written to a temporary file and flushed; the folder listed for its highest generation g;
 * generation 1 if there is none, g + 1 if g's holder is dead, and a refusal if it is alive or cannot be shown dead;
 * then the deciding step, `fs.linkSync` of the record to `<key>.<n>`, which makes the name only if no file has it. A
 * link that finds the name taken lists the folder again. A link that fails for any other reason refuses, and no other
 * way of making the name is tried. A published generation is never removed.
 */
export function takeLock(folder: string, key: string, here: MachineFacts, probe: ProcessProbe, seams: LockSeams = {}): LockAnswer {
  const record = ownRecord(here, probe);
  let temporary: string;
  try {
    mkdirSync(folder, { recursive: true });
    temporary = writeTemporary(folder, key, record);
  } catch (error) {
    return { kind: 'refused', folder, key, reason: 'folderUnusable', code: errorCode(error), detail: `the record could not be written in ${folder}: ${String(error)}` };
  }
  const link = seams.link ?? linkSync;
  for (;;) {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch (error) {
      removeTemporary(temporary);
      return { kind: 'refused', folder, key, reason: 'folderUnusable', code: errorCode(error), detail: `${folder} could not be listed: ${String(error)}` };
    }
    const top = generationsOf(names, key)[0];
    let next = FIRST_GENERATION;
    let cameBack: CameBack | null = null;
    if (top !== undefined) {
      let text: string;
      try {
        text = readFileSync(join(folder, `${key}.${top}`), 'utf8');
      } catch (error) {
        removeTemporary(temporary);
        return { kind: 'refused', folder, key, reason: 'holderUnknown', generation: top, why: 'unreadable', detail: `${key}.${top} could not be read: ${String(error)}` };
      }
      const holder = parseRecord(text);
      if (holder === null) {
        removeTemporary(temporary);
        return { kind: 'refused', folder, key, reason: 'holderUnknown', generation: top, why: 'unparsable', detail: `${key}.${top} is not a holder's record` };
      }
      seams.beforeDeadTest?.(top);
      const liveness = judge(holder, here, probe);
      if (liveness.kind === 'alive') {
        removeTemporary(temporary);
        return { kind: 'refused', folder, key, reason: 'liveHolder', generation: top, holder, why: liveness.why };
      }
      next = top + 1;
      cameBack = { deadPid: holder.pid, deadGeneration: top, why: liveness.why };
    }
    seams.beforeLink?.(next);
    try {
      link(temporary, join(folder, `${key}.${next}`));
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EEXIST') continue;
      removeTemporary(temporary);
      return { kind: 'refused', folder, key, reason: 'linkFailed', generation: next, code, detail: `${key}.${next} could not be linked: ${String(error)}` };
    }
    removeTemporary(temporary);
    return { kind: 'held', folder, key, generation: next, record, cameBack };
  }
}
