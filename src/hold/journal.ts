import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { bytesToHex, hexToBytes, isHex, keccak256, type Hex } from 'viem';

import { isHash } from '../courier/read.js';
import { errorCode, removeTemporary } from '../locks/index.js';
import { FILE_MODE, writeAllAndFlush } from '../records/durable.js';
import { isPlainObject } from '../records/wire.js';
import { decodeShape, encodeShape, type Shape, type Spec } from '../state/v3/index.js';

/** The operation journal's folder in the state folder: written by the hand step alone, and only read by the maker. */
export const OPERATIONS_FOLDER = 'operations';

/** The format written first in each claim, and in a transaction's record that holds its hash alone. */
export const OPERATION_FORMAT = 'ospex-mm-v3-operation-1';

/** The format written first in a transaction's record that holds its signed bytes with their hash. */
export const KEPT_FORMAT = 'ospex-mm-v3-operation-2';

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

/** An operation's transaction, recorded before it is sent: its hash and its signed bytes. */
const KEPT_SPEC = { ...SENT_SPEC, raw: 'hex' } as const satisfies Spec;

export type Claim = Shape<typeof CLAIM_SPEC>;

/** What the journal holds for a hold: no operation, the current one claimed with no transaction yet, or with its transaction. */
export type OperationRead =
  | { kind: 'none' }
  | { kind: 'claimed'; n: number; claim: Claim }
  | { kind: 'recorded'; n: number; claim: Claim; txHash: Hex }
  | { kind: 'unreadable'; detail: string };

/**
 * What the journal holds of an operation's signed transaction: its signed bytes with their hash, its hash alone, or a
 * record that does not read back or whose bytes do not hash to its hash.
 */
export type KeptRead = { kind: 'kept'; txHash: Hex; raw: Hex } | { kind: 'hashOnly'; txHash: Hex } | { kind: 'unreadable'; detail: string };

/** A transaction's record as its format has it: the hash alone, or the hash with the signed bytes. */
type SentRecord = { format: typeof OPERATION_FORMAT; txHash: Hex } | { format: typeof KEPT_FORMAT; txHash: Hex; raw: Hex };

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

/** A record's JSON as read from its file, or why it could not be read. */
function readJson(folder: string, name: string): { json: unknown } | string {
  try {
    return { json: JSON.parse(readFileSync(join(folder, name), 'utf8')) };
  } catch (error) {
    return `${name} could not be read as JSON: ${errorCode(error) ?? 'not JSON'}`;
  }
}

/**
 * A record's JSON decoded by its spec, or why not, naming the record's file and the field that failed and never a value
 * the record holds: a key that its spec does not know is reported as there, never by its name.
 */
function decodeFields<S extends Spec>(spec: S, json: unknown, name: string): Shape<S> | string {
  const decoded = decodeShape(spec, json, name);
  if (typeof decoded !== 'string' || !isPlainObject(json)) return decoded;
  const fields = decodeShape(spec, Object.fromEntries(Object.keys(spec).filter((key) => Object.hasOwn(json, key)).map((key) => [key, json[key]])), name);
  return typeof fields === 'string' ? fields : `${name} has an unknown key`;
}

/**
 * One record decoded by its spec: every key known and present, in any order, its format the given one, its hold and
 * number its own; or why not, naming the record's file and the field that failed and never a value the record holds.
 */
function decodeRecord<S extends Spec & { format: 'text'; holdId: 'text'; n: 'int' }>(spec: S, format: string, json: unknown, name: string, holdId: string, n: number): Shape<S> | string {
  const record = decodeFields(spec, json, name);
  if (typeof record === 'string') return record;
  if (record.format !== format) return `${name}.format is not ${format}`;
  if (record.holdId !== holdId) return `${name}.holdId is not the hold in its name`;
  if (record.n !== n) return `${name}.n is not the number in its name`;
  return record;
}

/** Why a record's hash is not exactly 32 bytes of hex, naming its field and never its value; null where it is a hash. */
function notAHash(name: string, txHash: string): string | null {
  return isHash(txHash) ? null : `${name}.txHash is not a hash`;
}

/** The format a record's JSON names, read before the record is decoded, or undefined where it names none. */
function formatOf(json: unknown): unknown {
  return typeof json === 'object' && json !== null && 'format' in json ? json.format : undefined;
}

/**
 * Operation n's transaction record, decoded by the spec of the format it names: a record of `KEPT_FORMAT` must hold
 * the signed bytes, and any other is decoded as a record of `OPERATION_FORMAT`, which holds the hash alone. In either,
 * the hash is exactly 32 bytes of hex, or the record does not read.
 */
function readSent(folder: string, holdId: string, n: number): SentRecord | string {
  const name = recordName(holdId, n, 'sent');
  const read = readJson(folder, name);
  if (typeof read === 'string') return read;
  if (formatOf(read.json) === KEPT_FORMAT) {
    const kept = decodeRecord(KEPT_SPEC, KEPT_FORMAT, read.json, name, holdId, n);
    return typeof kept === 'string' ? kept : (notAHash(name, kept.txHash) ?? { format: KEPT_FORMAT, txHash: kept.txHash, raw: kept.raw });
  }
  const sent = decodeRecord(SENT_SPEC, OPERATION_FORMAT, read.json, name, holdId, n);
  return typeof sent === 'string' ? sent : (notAHash(name, sent.txHash) ?? { format: OPERATION_FORMAT, txHash: sent.txHash });
}

/**
 * Why signed bytes are not the transaction of a hash: text that is not hex of whole bytes, or bytes that hash to another hash.
 * The hash must already have passed `notAHash`: it names the two hashes and never the bytes; null where they are its transaction.
 */
function bytesUnbound(name: string, raw: Hex, txHash: Hex): string | null {
  if (!isHex(raw, { strict: true })) return `${name}'s bytes are not hex`;
  const bytes = hexToBytes(raw);
  if (bytesToHex(bytes) !== raw.toLowerCase()) return `${name}'s bytes are not whole bytes`;
  const hash = keccak256(bytes);
  return hash === txHash.toLowerCase() ? null : `${name}'s bytes hash to ${hash}, not ${txHash}`;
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
  const claimName = recordName(holdId, n, 'claim');
  const read = readJson(folder, claimName);
  const claim = typeof read === 'string' ? read : decodeRecord(CLAIM_SPEC, OPERATION_FORMAT, read.json, claimName, holdId, n);
  if (typeof claim === 'string') return { kind: 'unreadable', detail: claim };
  if (!sent.has(n)) return { kind: 'claimed', n, claim };
  const tx = readSent(folder, holdId, n);
  if (typeof tx === 'string') return { kind: 'unreadable', detail: tx };
  return { kind: 'recorded', n, claim, txHash: tx.txHash };
}

/**
 * Operation n's transaction as the journal keeps it: its signed bytes with their hash where they hash to it, its hash
 * alone where its record holds no bytes, and unreadable otherwise, naming hashes and never the bytes.
 */
export function readKeptTransaction(stateDir: string, holdId: string, n: number): KeptRead {
  const tx = readSent(operationsFolder(stateDir), holdId, n);
  if (typeof tx === 'string') return { kind: 'unreadable', detail: tx };
  if (tx.format === OPERATION_FORMAT) return { kind: 'hashOnly', txHash: tx.txHash };
  const unbound = bytesUnbound(recordName(holdId, n, 'sent'), tx.raw, tx.txHash);
  return unbound === null ? { kind: 'kept', txHash: tx.txHash, raw: tx.raw } : { kind: 'unreadable', detail: unbound };
}

/** What linking a record to its name did: made it, found the name taken, or failed. */
export type LinkAnswer = { kind: 'made' } | { kind: 'taken' } | { kind: 'failed'; code: string | null; detail: string };

/**
 * Writes a record whole to a temporary file in the folder, flushed, then links it to its name with `fs.linkSync`,
 * which makes the name only if no file has it; then removes the temporary file. A name is never written over. A write,
 * flush or close that fails removes the temporary file it made, and its answer names the file where it is still there.
 */
function linkOnce(folder: string, name: string, text: string): LinkAnswer {
  const temporary = join(folder, `${name}.tmp-${process.pid}-${randomBytes(TEMPORARY_BYTES).toString('hex')}`);
  let opened = false;
  try {
    mkdirSync(folder, { recursive: true });
    const fd = openSync(temporary, 'wx', FILE_MODE);
    opened = true;
    try {
      writeAllAndFlush(fd, text);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (opened) removeTemporary(temporary);
    const left = opened && existsSync(temporary) ? `; its temporary file ${basename(temporary)} could not be removed` : '';
    return { kind: 'failed', code: errorCode(error), detail: `${name} could not be written in ${folder}${left}` };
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

/**
 * Records operation n's transaction, once, before it is sent. A hash that is not exactly 32 bytes of hex is refused with
 * nothing written. With its signed bytes, the record is of `KEPT_FORMAT`, and bytes that do not hash to the hash are
 * refused with nothing written; without them, it holds the hash alone.
 */
export function recordTransaction(stateDir: string, holdId: string, n: number, txHash: Hex, raw?: Hex): LinkAnswer {
  const name = recordName(holdId, n, 'sent');
  const unhashed = notAHash(name, txHash);
  if (unhashed !== null) return { kind: 'failed', code: null, detail: unhashed };
  if (raw === undefined) return linkOnce(operationsFolder(stateDir), name, JSON.stringify(encodeShape(SENT_SPEC, { format: OPERATION_FORMAT, holdId, n, txHash })));
  const unbound = bytesUnbound(name, raw, txHash);
  if (unbound !== null) return { kind: 'failed', code: null, detail: unbound };
  return linkOnce(operationsFolder(stateDir), name, JSON.stringify(encodeShape(KEPT_SPEC, { format: KEPT_FORMAT, holdId, n, txHash, raw })));
}
