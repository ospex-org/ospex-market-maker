// The hand step on the chain rig: the shared orchestration with anvil's published maker account and the local chain,
// through the production transport and a proxy that counts every send where the node receives it. F comes from the
// proxy's `finalized` answer, set by each test to a header the rig's node gave.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeystoreSigner } from '@ospex/sdk/signers/keystore';
import { bytesToHex, getAddress, type Address } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { BettingSet, ChainNode } from '../../src/chain/index.js';
import { cancelHeld, readHoldCut, type HandTransport } from '../../src/hand/cancel-held.js';
import { refusalRecord, resendHeld } from '../../src/hand/resend-held.js';
import { chainTransport } from '../../src/hand/transport.js';
import { readOperation } from '../../src/hold/journal.js';
import { judgeHold } from '../../src/hold/release.js';
import { handSigner, type HandSigner } from '../../src/signer/hand.js';
import { saveState, type MakerState } from '../../src/state/v3/index.js';
import { nodeFor, rawHeader, receiptOnceMined, setOf } from './chain.js';
import { startRig, type Rig } from './courier.js';
import { startProxy, type Proxy, type RpcCall } from './proxy.js';

// The one key: anvil's published test mnemonic, the rig's maker at index 2. No key is written in this file.
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const MAKER_INDEX = 2;
const HOLD_A = 'a1'.repeat(16);
const HOLD_B = 'b2'.repeat(16);
const HOLD_C = 'c3'.repeat(16);
const PAST_FINAL = 3;

let rig: Rig;
let proxy: Proxy;
let node: ChainNode;
let set: BettingSet;
let account: Address;
let signer: HandSigner;
const folders: string[] = [];

beforeAll(async () => {
  rig = await startRig();
  proxy = await startProxy(rig.url);
  node = nodeFor(proxy.url);
  set = await setOf(rig);
  const hd = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: MAKER_INDEX });
  const key = hd.getHdKey().privateKey;
  if (key === null) throw new Error('the test mnemonic gave no key');
  account = getAddress(hd.address);
  signer = await handSigner(KeystoreSigner.fromPrivateKey(bytesToHex(key)), account);
});

afterAll(async () => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
  await proxy?.close();
  await rig?.close();
});

function heldFolder(hold: string): string {
  const f = mkdtempSync(join(tmpdir(), 'hand-rig-'));
  folders.push(f);
  const state: MakerState = { account, reservations: [], fills: [], cursor: { next: set.deployBlock, day: '2026-12-09' }, finalSeen: null, hold: { id: hold, lastRead: null }, capTrip: null, settled: [] };
  saveState(f, state);
  return f;
}

const isFinalized = (c: RpcCall): boolean => c.method === 'eth_getBlockByNumber' && c.params[0] === 'finalized';
const sendsReceived = (): number => proxy.forwarded.filter((c) => c.method === 'eth_sendRawTransaction').length;

/** The proxy answers `finalized` with the rig's own header at this number. */
async function finalAt(number: bigint): Promise<void> {
  const header = (await rig.rpc('eth_getBlockByNumber', [`0x${number.toString(16)}`, false])) as Record<string, unknown>;
  proxy.rules = { intercept: (c) => (isFinalized(c) ? { result: header } : undefined) };
}

describe('the hand step on the local chain', () => {
  it('records, sends once, and is mined; held while its block is not final; released once it is, and then refused', async () => {
    const folder = heldFolder(HOLD_A);
    const head = await rawHeader(rig, 'latest');
    await finalAt(head.number);
    const sendsBefore = sendsReceived();
    const first = await cancelHeld({ stateDir: folder, set, account, signer, transport: chainTransport(node, set, account) });
    expect(first).toMatchObject({ kind: 'sent', holdId: HOLD_A, n: 1, broadcast: 'accepted' });
    if (first.kind !== 'sent') return;
    expect(sendsReceived() - sendsBefore).toBe(1);
    expect(readOperation(folder, HOLD_A)).toMatchObject({ kind: 'recorded', n: 1, txHash: first.txHash });
    const receipt = await receiptOnceMined(rig, first.txHash);
    expect(receipt.status).toBe('0x1');
    const mined = BigInt(receipt.blockNumber);

    await finalAt(mined - 1n);
    const notFinal = await cancelHeld({ stateDir: folder, set, account, signer, transport: chainTransport(node, set, account) });
    expect(notFinal).toMatchObject({ kind: 'refused', reason: 'operationOpen', n: 1 });

    await rig.mine(PAST_FINAL);
    await finalAt(mined + BigInt(PAST_FINAL));
    const read = await readHoldCut(node, set, account, first.txHash);
    expect(read.kind).toBe('read');
    if (read.kind !== 'read') return;
    expect(judgeHold(HOLD_A, readOperation(folder, HOLD_A), read.facts, read.cut, set, account)).toMatchObject({ kind: 'released', n: 1, txHash: first.txHash, block: { number: mined } });
    const after = await cancelHeld({ stateDir: folder, set, account, signer, transport: chainTransport(node, set, account) });
    expect(after).toMatchObject({ kind: 'refused', reason: 'released', n: 1 });
    expect(sendsReceived() - sendsBefore).toBe(1);
    proxy.rules = {};
  });

  it('a broadcast dropped before the node: the node never has it, the same operation stays, and no number of blocks lets a second one go', async () => {
    const folder = heldFolder(HOLD_B);
    const live = chainTransport(node, set, account);
    const dropping: HandTransport = { ...live, broadcast: async () => ({ kind: 'unknown', detail: 'dropped by the test before the node' }) };
    const sendsBefore = sendsReceived();
    const first = await cancelHeld({ stateDir: folder, set, account, signer, transport: dropping });
    expect(first).toMatchObject({ kind: 'sent', n: 1, broadcast: 'unknown' });
    if (first.kind !== 'sent') return;
    const recorded = readOperation(folder, HOLD_B);
    expect(await rig.rpc('eth_getTransactionByHash', [first.txHash])).toBeNull();
    for (const blocks of [0, 70]) {
      if (blocks > 0) await rig.mine(blocks);
      const head = await rawHeader(rig, 'latest');
      await finalAt(head.number);
      const again = await cancelHeld({ stateDir: folder, set, account, signer, transport: live });
      expect(again).toMatchObject({ kind: 'refused', reason: 'operationOpen', n: 1 });
      expect(readOperation(folder, HOLD_B)).toEqual(recorded);
    }
    expect(sendsReceived() - sendsBefore).toBe(0);
    proxy.rules = {};
  });

  it('a broadcast dropped before the node, then the replay given the hold read and the broadcast alone: the kept bytes reach the node once, nothing is signed again, the journal stays, and once final the hold is released at operation 1; a replay then is refused', async () => {
    const folder = heldFolder(HOLD_C);
    const live = chainTransport(node, set, account);
    const dropping: HandTransport = { ...live, broadcast: async () => ({ kind: 'unknown', detail: 'dropped by the test before the node' }) };
    let signatures = 0;
    const counted: HandSigner = {
      address: signer.address,
      signTransaction: async (tx) => {
        signatures += 1;
        return signer.signTransaction(tx);
      },
    };
    const replay = () => resendHeld({ stateDir: folder, set, account, transport: { readHold: live.readHold, broadcast: live.broadcast }, recordRefusal: refusalRecord(folder) });
    const head = await rawHeader(rig, 'latest');
    await finalAt(head.number);
    const sendsBefore = sendsReceived();
    const first = await cancelHeld({ stateDir: folder, set, account, signer: counted, transport: dropping });
    expect(first).toMatchObject({ kind: 'sent', holdId: HOLD_C, n: 1, broadcast: 'unknown' });
    if (first.kind !== 'sent') return;
    expect(await rig.rpc('eth_getTransactionByHash', [first.txHash])).toBeNull();
    const recorded = readOperation(folder, HOLD_C);
    expect(await replay()).toMatchObject({ kind: 'sent', holdId: HOLD_C, n: 1, txHash: first.txHash, broadcast: 'accepted' });
    expect([sendsReceived() - sendsBefore, signatures]).toEqual([1, 1]);
    expect(readOperation(folder, HOLD_C)).toEqual(recorded);
    const receipt = await receiptOnceMined(rig, first.txHash);
    expect(receipt.status).toBe('0x1');
    const mined = BigInt(receipt.blockNumber);

    await rig.mine(PAST_FINAL);
    await finalAt(mined + BigInt(PAST_FINAL));
    const read = await readHoldCut(node, set, account, first.txHash);
    expect(read.kind).toBe('read');
    if (read.kind !== 'read') return;
    expect(judgeHold(HOLD_C, readOperation(folder, HOLD_C), read.facts, read.cut, set, account)).toMatchObject({ kind: 'released', n: 1, txHash: first.txHash, block: { number: mined } });
    expect(await replay()).toMatchObject({ kind: 'refused', reason: 'released', n: 1, txHash: first.txHash });
    expect([sendsReceived() - sendsBefore, signatures]).toEqual([1, 1]);
    proxy.rules = {};
  });
});
