import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytesToHex, getAddress, hexToBytes, keccak256, type Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { claimOperation, isHoldId, KEPT_FORMAT, newHoldId, OPERATION_FORMAT, operationsFolder, readKeptTransaction, readOperation, recordTransaction, type KeptRead } from './journal.js';

/** The file calls a case may make fail, each once at its next call; every other call is the real one. */
type FaultAt = 'writeSync' | 'fsyncSync' | 'closeSync' | 'unlinkSync';

/** The faults armed for the next file calls, each taken out as it fires; and how many bytes a failing write still writes. */
const faults = vi.hoisted(() => ({ armed: new Set<FaultAt>(), writtenBeforeFault: 16 }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const fault = (at: FaultAt): Error => Object.assign(new Error(`the made-up disk failed at ${at}`), { code: 'EIO' });
  return {
    ...fs,
    writeSync: (fd: number, buffer: Uint8Array, offset?: number, length?: number): number => {
      if (!faults.armed.delete('writeSync')) return fs.writeSync(fd, buffer, offset, length);
      fs.writeSync(fd, buffer, offset, Math.min(length ?? buffer.length, faults.writtenBeforeFault));
      throw fault('writeSync');
    },
    fsyncSync: (fd: number): void => {
      if (faults.armed.delete('fsyncSync')) throw fault('fsyncSync');
      fs.fsyncSync(fd);
    },
    closeSync: (fd: number): void => {
      fs.closeSync(fd);
      if (faults.armed.delete('closeSync')) throw fault('closeSync');
    },
    unlinkSync: (file: string): void => {
      if (faults.armed.delete('unlinkSync')) throw fault('unlinkSync');
      fs.unlinkSync(file);
    },
  };
});
afterEach(() => faults.armed.clear());

const ACCOUNT = getAddress('0x00000000000000000000000000000000000000a1');
const MATCHING = getAddress('0x0000000000000000000000000000000000000004');
const TX_B: Hex = `0x${'b'.repeat(64)}`;
const TX_C: Hex = `0x${'c'.repeat(64)}`;

const folders: string[] = [];
function stateDir(): string {
  const folder = mkdtempSync(join(tmpdir(), 'hold-journal-'));
  folders.push(folder);
  return folder;
}
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

const claimOf = (holdId: string, n: number) => ({ holdId, n, account: ACCOUNT, chainId: 137, matching: MATCHING });

describe('the operation journal', () => {
  it('reads no operation where the folder is absent, and where it holds only another hold\'s records', () => {
    const dir = stateDir();
    const hold = newHoldId();
    expect(readOperation(dir, hold)).toEqual({ kind: 'none' });
    expect(claimOperation(dir, claimOf(newHoldId(), 1))).toEqual({ kind: 'made' });
    expect(readOperation(dir, hold)).toEqual({ kind: 'none' });
  });

  it('reads a claim with no transaction as claimed, then with its transaction as recorded', () => {
    const dir = stateDir();
    const hold = newHoldId();
    expect(claimOperation(dir, claimOf(hold, 1))).toEqual({ kind: 'made' });
    expect(readOperation(dir, hold)).toEqual({ kind: 'claimed', n: 1, claim: { format: OPERATION_FORMAT, ...claimOf(hold, 1) } });
    expect(recordTransaction(dir, hold, 1, TX_B)).toEqual({ kind: 'made' });
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'recorded', n: 1, txHash: TX_B });
  });

  it('makes a claim of one number once: the second finds it taken, and the first stands', () => {
    const dir = stateDir();
    const hold = newHoldId();
    expect(claimOperation(dir, claimOf(hold, 1))).toEqual({ kind: 'made' });
    expect(claimOperation(dir, { ...claimOf(hold, 1), chainId: 1 })).toEqual({ kind: 'taken' });
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'claimed', n: 1, claim: { chainId: 137 } });
  });

  it('never writes over a recorded transaction: a second record finds it taken, and the first hash stands', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    expect(recordTransaction(dir, hold, 1, TX_B)).toEqual({ kind: 'made' });
    expect(recordTransaction(dir, hold, 1, TX_C)).toEqual({ kind: 'taken' });
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'recorded', txHash: TX_B });
  });

  it('reads the highest-numbered claim as the current operation', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    recordTransaction(dir, hold, 1, TX_B);
    claimOperation(dir, claimOf(hold, 2));
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'claimed', n: 2 });
  });

  it('refuses a transaction with no claim, and leaves no temporary file behind', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    recordTransaction(dir, hold, 2, TX_B);
    expect(readOperation(dir, hold)).toEqual({ kind: 'unreadable', detail: `${hold}.2.sent has no claim` });
    expect(readdirSync(operationsFolder(dir)).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  it('refuses a record with a wrong name for a key, and reads one whose keys are only reordered', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    const path = join(operationsFolder(dir), `${hold}.1.claim`);
    const record = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(record).reverse());
    writeFileSync(path, JSON.stringify(reordered));
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'claimed', n: 1, claim: { chainId: 137 } });
    const { chainId, ...rest } = record;
    writeFileSync(path, JSON.stringify({ ...rest, chainID: chainId }));
    expect(readOperation(dir, hold)).toEqual({ kind: 'unreadable', detail: `${hold}.1.claim has an unknown key "chainID"` });
  });

  it('refuses a record that names another hold or number than its name', () => {
    const dir = stateDir();
    const hold = newHoldId();
    const other = newHoldId();
    mkdirSync(operationsFolder(dir), { recursive: true });
    writeFileSync(join(operationsFolder(dir), `${hold}.1.claim`), JSON.stringify({ format: OPERATION_FORMAT, ...claimOf(other, 1) }));
    expect(readOperation(dir, hold)).toEqual({ kind: 'unreadable', detail: `${hold}.1.claim names hold ${other} and operation 1` });
  });

  it('makes hold ids of sixteen random bytes, and knows one', () => {
    const a = newHoldId();
    expect(isHoldId(a)).toBe(true);
    expect(a).not.toBe(newHoldId());
    expect(isHoldId(`${a}0`)).toBe(false);
    expect(isHoldId('AB'.repeat(16))).toBe(false);
  });
});

/** The test chain's published mnemonic: its first account signs, at run time, the one transaction these cases keep. */
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
/** The bit a changed byte has flipped. */
const FLIPPED_BIT = 1;

let signed: Hex = '0x';
let signedHash: Hex = '0x';
beforeAll(async () => {
  signed = await mnemonicToAccount(ANVIL_MNEMONIC).signTransaction({ chainId: 31337, to: MATCHING, nonce: 3, gas: 60_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
  signedHash = keccak256(signed);
});

/** A kept transaction's read, its bytes given by their hash and by whether they are the signed bytes, so that no failure prints them. */
function keptOf(read: KeptRead): Exclude<KeptRead, { kind: 'kept' }> | { kind: 'kept'; txHash: Hex; bytesHash: Hex; same: boolean } {
  return read.kind === 'kept' ? { kind: 'kept', txHash: read.txHash, bytesHash: keccak256(read.raw), same: read.raw === signed } : read;
}

function sentPath(dir: string, hold: string): string {
  return join(operationsFolder(dir), `${hold}.1.sent`);
}

/** Operation 1's transaction record of the second format, the signed bytes with their hash, written by hand with the given fields changed. */
function writeKept(dir: string, hold: string, fields: Record<string, unknown>): void {
  writeFileSync(sentPath(dir, hold), JSON.stringify({ format: KEPT_FORMAT, holdId: hold, n: 1, txHash: signedHash, raw: signed, ...fields }));
}

describe('the operation journal: the signed bytes kept with their hash', () => {
  it('records the signed bytes with their hash in one record of the second format, once, and reads them back kept; the operation reads as recorded with that hash', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    expect(recordTransaction(dir, hold, 1, signedHash, signed)).toEqual({ kind: 'made' });
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'kept', txHash: signedHash, bytesHash: signedHash, same: true });
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'recorded', n: 1, txHash: signedHash });
    const record = JSON.parse(readFileSync(sentPath(dir, hold), 'utf8')) as Record<string, unknown>;
    expect({ format: record['format'], keys: Object.keys(record).sort() }).toEqual({ format: KEPT_FORMAT, keys: ['format', 'holdId', 'n', 'raw', 'txHash'] });
    expect(recordTransaction(dir, hold, 1, signedHash, signed)).toEqual({ kind: 'taken' });
    expect(readdirSync(operationsFolder(dir)).sort()).toEqual([`${hold}.1.claim`, `${hold}.1.sent`]);
  });

  it('reads an older record, its hash alone, as it reads today: hash only, recorded with that hash, and its file left as it was', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    expect(recordTransaction(dir, hold, 1, TX_B)).toEqual({ kind: 'made' });
    const before = readFileSync(sentPath(dir, hold), 'utf8');
    expect(JSON.parse(before)).toEqual({ format: OPERATION_FORMAT, holdId: hold, n: 1, txHash: TX_B });
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'hashOnly', txHash: TX_B });
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'recorded', n: 1, txHash: TX_B });
    expect(readFileSync(sentPath(dir, hold), 'utf8')).toBe(before);
  });

  it("refuses to record bytes that are not the hash's transaction: nothing written, and the claim stands alone; their own hash is recorded", () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    expect(recordTransaction(dir, hold, 1, TX_B, signed)).toEqual({ kind: 'failed', code: null, detail: `${hold}.1.sent's bytes hash to ${signedHash}, not ${TX_B}` });
    expect(readdirSync(operationsFolder(dir))).toEqual([`${hold}.1.claim`]);
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'claimed', n: 1 });
    expect(recordTransaction(dir, hold, 1, signedHash, signed)).toEqual({ kind: 'made' });
  });

  it("refuses bytes that do not hash to the recorded hash, at every byte changed and at one byte fewer or more: unreadable, naming the two hashes and never the bytes, while the operation reads as recorded with its hash", () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    const bytes = hexToBytes(signed);
    const changed = Array.from(bytes, (_, i) => bytesToHex(bytes.map((b, j) => (j === i ? b ^ FLIPPED_BIT : b))));
    const others = [...changed, bytesToHex(bytes.subarray(0, -1)), bytesToHex(Uint8Array.of(...bytes, 0))];
    const seen = others.map((raw) => {
      writeKept(dir, hold, { raw });
      const read = readKeptTransaction(dir, hold, 1);
      const operation = readOperation(dir, hold);
      return {
        unreadable: read.kind === 'unreadable' && read.detail === `${hold}.1.sent's bytes hash to ${keccak256(raw)}, not ${signedHash}`,
        recorded: operation.kind === 'recorded' && operation.txHash === signedHash,
        bytesNamed: read.kind !== 'kept' && JSON.stringify(read).includes(raw),
      };
    });
    const count = (pick: (s: (typeof seen)[number]) => boolean): number => seen.filter(pick).length;
    expect({ cases: seen.length, unreadable: count((s) => s.unreadable), recorded: count((s) => s.recorded), bytesNamed: count((s) => s.bytesNamed) }).toEqual({ cases: others.length, unreadable: others.length, recorded: others.length, bytesNamed: 0 });
    writeKept(dir, hold, {});
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'kept', txHash: signedHash, bytesHash: signedHash, same: true });
  });

  it('refuses kept text that is not hex, and hex that is not whole bytes', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    writeKept(dir, hold, { raw: `${signed}zz` });
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent.raw is not hex` });
    expect(readOperation(dir, hold)).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent.raw is not hex` });
    writeKept(dir, hold, { raw: signed.slice(0, -1) });
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent's bytes are not whole bytes` });
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'recorded', n: 1, txHash: signedHash });
  });

  it('refuses a record cut short, at every length: unreadable, and so is the operation, naming no bytes', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    recordTransaction(dir, hold, 1, signedHash, signed);
    const whole = readFileSync(sentPath(dir, hold), 'utf8');
    const seen = Array.from({ length: whole.length }, (_, length) => {
      writeFileSync(sentPath(dir, hold), whole.slice(0, length));
      const read = readKeptTransaction(dir, hold, 1);
      const operation = readOperation(dir, hold);
      return { read: read.kind === 'kept' ? 'kept' : JSON.stringify(read), operation: JSON.stringify(operation), bytesNamed: read.kind !== 'kept' && JSON.stringify(read).includes(signed) };
    });
    const detail = JSON.stringify({ kind: 'unreadable', detail: `${hold}.1.sent could not be read as JSON: not JSON` });
    expect({ lengths: seen.length, read: [...new Set(seen.map((s) => s.read))], operation: [...new Set(seen.map((s) => s.operation))], bytesNamed: seen.filter((s) => s.bytesNamed).length }).toEqual({ lengths: whole.length, read: [detail], operation: [detail], bytesNamed: 0 });
    writeFileSync(sentPath(dir, hold), whole);
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'kept', txHash: signedHash, bytesHash: signedHash, same: true });
  });

  it('never reads a record of the second format without its bytes as an older one, nor an older one that holds bytes', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    writeKept(dir, hold, { raw: undefined });
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent lacks "raw"` });
    expect(readOperation(dir, hold)).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent lacks "raw"` });
    writeKept(dir, hold, { format: OPERATION_FORMAT });
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent has an unknown key "raw"` });
    expect(readOperation(dir, hold)).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent has an unknown key "raw"` });
  });

  it('reads a temporary file that a stop before the link left as no record: the operation stays claimed', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    writeFileSync(join(operationsFolder(dir), `${hold}.1.sent.tmp-1-0123456789abcdef`), JSON.stringify({ format: KEPT_FORMAT, holdId: hold, n: 1, txHash: signedHash, raw: signed }));
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'claimed', n: 1 });
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent could not be read as JSON: ENOENT` });
  });
});

describe('the operation journal: a write that fails leaves no temporary file behind', () => {
  for (const at of ['writeSync', 'fsyncSync', 'closeSync'] as const) {
    it(`a failure at ${at}: the record is not made, its answer names no bytes, and the folder holds the claim alone`, () => {
      const dir = stateDir();
      const hold = newHoldId();
      claimOperation(dir, claimOf(hold, 1));
      faults.armed.add(at);
      const answer = recordTransaction(dir, hold, 1, signedHash, signed);
      expect({ answer, armed: faults.armed.size, files: readdirSync(operationsFolder(dir)) }).toEqual({
        answer: { kind: 'failed', code: 'EIO', detail: `${hold}.1.sent could not be written in ${operationsFolder(dir)}` },
        armed: 0,
        files: [`${hold}.1.claim`],
      });
      expect(readOperation(dir, hold)).toMatchObject({ kind: 'claimed', n: 1 });
      expect(recordTransaction(dir, hold, 1, signedHash, signed)).toEqual({ kind: 'made' });
    });
  }

  it('a temporary file that cannot be removed after a failed flush: the record is not made, and the answer names the file and not its bytes; the reader takes it for no record', () => {
    const dir = stateDir();
    const hold = newHoldId();
    claimOperation(dir, claimOf(hold, 1));
    faults.armed.add('fsyncSync');
    faults.armed.add('unlinkSync');
    const answer = recordTransaction(dir, hold, 1, signedHash, signed);
    const left = readdirSync(operationsFolder(dir)).filter((name) => name !== `${hold}.1.claim`);
    expect({ answer, armed: faults.armed.size, left: left.map((name) => name.startsWith(`${hold}.1.sent.tmp-`)) }).toEqual({
      answer: { kind: 'failed', code: 'EIO', detail: `${hold}.1.sent could not be written in ${operationsFolder(dir)}; its temporary file ${left[0]} could not be removed` },
      armed: 0,
      left: [true],
    });
    expect(readOperation(dir, hold)).toMatchObject({ kind: 'claimed', n: 1 });
    expect(keptOf(readKeptTransaction(dir, hold, 1))).toEqual({ kind: 'unreadable', detail: `${hold}.1.sent could not be read as JSON: ENOENT` });
  });
});
