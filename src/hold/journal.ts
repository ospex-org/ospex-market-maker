import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hex } from 'viem';

import { errorCode, removeTemporary } from '../locks/index.js';
import { FILE_MODE, writeAllAndFlush } from '../records/durable.js';
import { decodeShape, encodeShape, type Shape, type Spec } from '../state/v3/index.js';

/** The operation journal's folder in the state folder: written by the hand step alone, and only read by the maker. */
export const OPERATIONS_FOLDER = 'operations';

/** The format written first in each of the journal's records. */
export const OPERATION_FORMAT = 'ospex-mm-v3-operation-1';

/** Random bytes in a hold's id. */
const HOLD_ID_BYTES = 16;

/** A hold's id: its random bytes as lowercase hex. */
const HOLD_ID = /^[0-9a-f]{32}$/;

/** A record's name: the hold's id, the operation's number under it from 1, and the part. */
const RECORD_NAME = /^([0-9a-f]{32})\.([1-9]\d*)\.(claim|sent)$/;

/** Random bytes in a temporary file's name. */
const TEMPORARY_BYTES = 8;

/** An operation's claim: the hold it is bound to, its number under that hold, and the account, chain and contract it acts on. */
const CLAIM_SPEC = { format: 'text', holdId: 'text', n: 'int', account: 'address', chainId: 'int', matching: 'address' } as const satisfies Spec;

/** An operation's transaction, recorded before it is sent: its hash. */
const SENT_SPEC = { format: 'text', holdId: 'text', n: 'int', txHash: 'hex' } as const satisfies Spec;

export type Claim = Shape<typeof CLAIM_SPEC>;

/** What the journal holds for a hold: no operation, the current one claimed with no transaction yet, or with its transaction. */
export type OperationRead =
  | { kind: 'none' }
  | { kind: 'claimed'; n: number; claim: Claim }
  | { kind: 'recorded'; n: number; claim: Claim; txHash: Hex }
  | { kind: 'unreadable'; detail: string };

/** A new hold's id. */
export function newHoldId(): string {
  return randomBytes(HOLD_ID_BYTES).toString('hex');
}

export function isHoldId(value: string): boolean {
  return HOLD_ID.test(value);
}

export function operationsFolder(stateDir: string): string {
  return join(stateDir, OPERATIONS_FOLDER);
}

function recordName(holdId: string, n: number, part: 'claim' | 'sent'): string {
  return `${holdId}.${n}.${part}`;
}

/** One record read back by its spec: every key known and present, in any order, its format, hold and number its own. */
function readRecord<S extends Spec & { format: 'text'; holdId: 'text'; n: 'int' }>(spec: S, folder: string, name: string, holdId: string, n: number): Shape<S> | string {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(folder, name), 'utf8'));
  } catch (error) {
    return `${name} could not be read as JSON: ${errorCode(error) ?? 'not JSON'}`;
  }
  const record = decodeShape(spec, raw, name);
  if (typeof record === 'string') return record;
  if (record.format !== OPERATION_FORMAT) return `${name}'s format is ${JSON.stringify(record.format)}, not ${OPERATION_FORMAT}`;
  if (record.holdId !== holdId || record.n !== n) return `${name} names hold ${record.holdId} and operation ${record.n}`;
  return record;
}

/**
 * A hold's current operation: its highest-numbered claim, with its transaction where one is recorded. A transaction
 * with no claim, or a record that does not read back whole, makes the journal unreadable for the hold.
 */
export function readOperation(stateDir: string, holdId: string): OperationRead {
  const folder = operationsFolder(stateDir);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { kind: 'none' };
    return { kind: 'unreadable', detail: `${folder} could not be listed: ${errorCode(error) ?? String(error)}` };
  }
  const claims = new Set<number>();
  const sent = new Set<number>();
  for (const name of names) {
    const m = RECORD_NAME.exec(name);
    if (m === null || m[1] !== holdId) continue;
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n)) continue;
    (m[3] === 'claim' ? claims : sent).add(n);
  }
  for (const n of sent) if (!claims.has(n)) return { kind: 'unreadable', detail: `${recordName(holdId, n, 'sent')} has no claim` };
  if (claims.size === 0) return { kind: 'none' };
  const n = Math.max(...claims);
  const claim = readRecord(CLAIM_SPEC, folder, recordName(holdId, n, 'claim'), holdId, n);
  if (typeof claim === 'string') return { kind: 'unreadable', detail: claim };
  if (!sent.has(n)) return { kind: 'claimed', n, claim };
  const tx = readRecord(SENT_SPEC, folder, recordName(holdId, n, 'sent'), holdId, n);
  if (typeof tx === 'string') return { kind: 'unreadable', detail: tx };
  return { kind: 'recorded', n, claim, txHash: tx.txHash };
}

/** What linking a record to its name did: made it, found the name taken, or failed. */
export type LinkAnswer = { kind: 'made' } | { kind: 'taken' } | { kind: 'failed'; code: string | null; detail: string };

/**
 * Writes a record whole to a temporary file in the folder, flushed, then links it to its name with `fs.linkSync`,
 * which makes the name only if no file has it; then removes the temporary file. A name is never written over.
 */
function linkOnce(folder: string, name: string, text: string): LinkAnswer {
  const temporary = join(folder, `${name}.tmp-${process.pid}-${randomBytes(TEMPORARY_BYTES).toString('hex')}`);
  try {
    mkdirSync(folder, { recursive: true });
    const fd = openSync(temporary, 'wx', FILE_MODE);
    try {
      writeAllAndFlush(fd, text);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return { kind: 'failed', code: errorCode(error), detail: `${name} could not be written in ${folder}` };
  }
  try {
    linkSync(temporary, join(folder, name));
    return { kind: 'made' };
  } catch (error) {
    const code = errorCode(error);
    return code === 'EEXIST' ? { kind: 'taken' } : { kind: 'failed', code, detail: `${name} could not be linked in ${folder}` };
  } finally {
    removeTemporary(temporary);
  }
}

/**
 * Claims operation n under a hold: the one exclusive transition. Of any number of claims of the same n, exactly one
 * makes the record; each other finds it taken. Which n may be claimed is the caller's to judge.
 */
export function claimOperation(stateDir: string, claim: Omit<Claim, 'format'>): LinkAnswer {
  const record = encodeShape(CLAIM_SPEC, { format: OPERATION_FORMAT, ...claim });
  return linkOnce(operationsFolder(stateDir), recordName(claim.holdId, claim.n, 'claim'), JSON.stringify(record));
}

/** Records operation n's transaction hash, once, before the transaction is sent. */
export function recordTransaction(stateDir: string, holdId: string, n: number, txHash: Hex): LinkAnswer {
  const record = encodeShape(SENT_SPEC, { format: OPERATION_FORMAT, holdId, n, txHash });
  return linkOnce(operationsFolder(stateDir), recordName(holdId, n, 'sent'), JSON.stringify(record));
}
