import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress, type Hex } from 'viem';
import { afterAll, describe, expect, it } from 'vitest';

import { claimOperation, isHoldId, newHoldId, OPERATION_FORMAT, operationsFolder, readOperation, recordTransaction } from './journal.js';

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
