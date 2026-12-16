import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KeystoreSigner } from '@ospex/sdk/signers/keystore';
import { getAddress, isHex, keccak256, parseTransaction, recoverTransactionAddress, toHex, type Address, type Hex, type TransactionSerialized } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { BettingSet, BlockRef, HandStepAnswer, StepTransaction } from '../chain/index.js';
import { claimOperation, operationsFolder, readKeptTransaction, readOperation, recordTransaction, type KeptRead } from '../hold/journal.js';
import type { HoldCut } from '../hold/release.js';
import { handSigner, type HandSigner } from '../signer/hand.js';
import { saveState, type MakerState } from '../state/v3/index.js';
import { cancelAllInput } from './build.js';
import { cancelHeld, type HandAnswer, type HandPoint, type HandTransport, type HoldRead } from './cancel-held.js';

// The one key these tests use: anvil's published test mnemonic's first account. No key is written in this file.
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const ANVIL = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 0 });
const ACCOUNT = getAddress(ANVIL.address);
const OTHER = getAddress(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 1 }).address);

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const hashOf = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const MATCHING = addr(4);
const CHAIN_ID = 31337;
const SET: BettingSet = {
  entry: 2n,
  status: 'building',
  chainId: CHAIN_ID,
  core: addr(1),
  markets: addr(2),
  positions: addr(3),
  matching: MATCHING,
  moneyline: addr(5),
  spread: addr(6),
  total: addr(7),
  relay: addr(8),
  coin: addr(9),
  coinDecimals: 6,
  games: addr(10),
  timelock: addr(11),
  sender: addr(12),
  commit: hashOf(13n),
  deployBlock: 1n,
  readAt: { number: 1n, hash: hashOf(1n), parentHash: hashOf(0n), timestamp: 1n },
};

const HOLD = 'ab'.repeat(16);
const NEW_HOLD = 'cd'.repeat(16);
const V = 0x10000000000000002n;
const BLOCK: BlockRef = { number: 500n, hash: hashOf(500n), parentHash: hashOf(499n), timestamp: 1_796_175_000n };
const CUT: HoldCut = { H: { ...BLOCK, number: 510n, hash: hashOf(510n) }, finalTip: { ...BLOCK, number: 505n, hash: hashOf(505n) }, versionAtH: V, versionAtFinalTip: V };

function stateWith(hold: string | null, account: Address = ACCOUNT): MakerState {
  return { account, reservations: [], fills: [], cursor: { next: 1n, day: '2026-12-09' }, finalSeen: null, hold: hold === null ? null : { id: hold, lastRead: null }, capTrip: null, settled: [] };
}

let unlocked: HandSigner;
beforeAll(async () => {
  const key = ANVIL.getHdKey().privateKey;
  if (key === null) throw new Error('the mnemonic gave no key');
  unlocked = await handSigner(KeystoreSigner.fromPrivateKey(toHex(key)), ACCOUNT);
});

const folders: string[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});
function stateFolder(): string {
  const f = mkdtempSync(join(tmpdir(), 'hand-step-'));
  folders.push(f);
  return f;
}

/** The made-up chain: what it answers of the hold, and every broadcast it takes, counted where it receives them. */
class Chain implements HandTransport {
  readonly sent: Hex[] = [];
  answer: 'accepted' | 'refused' | 'unknown' = 'accepted';
  read: (txHash: Hex | null) => HoldRead = () => ({ kind: 'read', cut: CUT, facts: null });
  readHold = async (txHash: Hex | null): Promise<HoldRead> => this.read(txHash);
  sendFacts = async (): Promise<{ kind: 'facts'; facts: { nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } }> => ({
    kind: 'facts',
    facts: { nonce: 3, gas: 60_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n },
  });
  broadcast = async (raw: Hex): Promise<{ kind: 'accepted' } | { kind: 'refused'; detail: string } | { kind: 'unknown'; detail: string }> => {
    this.sent.push(raw);
    return this.answer === 'accepted' ? { kind: 'accepted' } : { kind: this.answer, detail: 'the made-up node' };
  };
}

/** The signer, every signature counted. */
function countedSigner(): { signer: HandSigner; signatures: () => number } {
  let n = 0;
  return {
    signer: {
      address: unlocked.address,
      signTransaction: (tx) => {
        n += 1;
        return unlocked.signTransaction(tx);
      },
    },
    signatures: () => n,
  };
}

/** The facts the chain gives of the recorded hash. */
function factsOf(txHash: Hex, answer: HandStepAnswer, final: boolean): HoldRead {
  return { kind: 'read', cut: CUT, facts: { txHash, answer, finality: final ? { kind: 'final' } : { kind: 'notFinal' } } };
}

function txOf(hash: Hex): StepTransaction {
  return { hash, from: ACCOUNT, to: MATCHING, nonce: 3n, input: cancelAllInput(ACCOUNT) };
}

function receiptOf(hash: Hex, status: 0 | 1): { transactionHash: Hex; blockHash: Hex; blockNumber: bigint; status: 0 | 1; logCount: number } {
  return { transactionHash: hash, blockHash: BLOCK.hash, blockNumber: BLOCK.number, status, logCount: status };
}

/** The journal's files and their bytes. */
function journalBytes(folder: string): Record<string, string> {
  const dir = operationsFolder(folder);
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) out[name] = readFileSync(join(dir, name), 'utf8');
  return out;
}

function sentHash(a: HandAnswer): Hex {
  if (a.kind !== 'sent') throw new Error(`not sent: ${a.kind === 'refused' ? `${a.reason}: ${a.detail}` : ''}`);
  return a.txHash;
}

describe('the hand step: no active hold, no signature and no send', () => {
  it('a folder with no records: refused, nothing signed, nothing sent, no journal', async () => {
    const folder = stateFolder();
    const chain = new Chain();
    const c = countedSigner();
    const a = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain });
    expect(a).toMatchObject({ kind: 'refused', reason: 'noState' });
    expect([c.signatures(), chain.sent.length]).toEqual([0, 0]);
    expect(readOperation(folder, HOLD)).toEqual({ kind: 'none' });
  });

  it('records with no hold: refused, nothing signed, nothing sent', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(null));
    const chain = new Chain();
    const c = countedSigner();
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'noHold' });
    expect([c.signatures(), chain.sent.length]).toEqual([0, 0]);
  });

  it("another account's records: refused, nothing signed, nothing sent", async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD, OTHER));
    const chain = new Chain();
    const c = countedSigner();
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'otherAccount' });
    expect([c.signatures(), chain.sent.length]).toEqual([0, 0]);
  });
});

describe('the hand step: a hold with no operation', () => {
  it('signs once, records the hash, then sends once: cancelAll(account) to the matching contract, on the set chain, from the account', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const a = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain });
    expect(a).toMatchObject({ kind: 'sent', holdId: HOLD, n: 1, broadcast: 'accepted' });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 1]);
    const raw = chain.sent[0] as TransactionSerialized;
    expect(sentHash(a)).toBe(keccak256(raw));
    const op = readOperation(folder, HOLD);
    expect(op).toMatchObject({ kind: 'recorded', n: 1, txHash: keccak256(raw) });
    const tx = parseTransaction(raw);
    expect({ to: tx.to, data: tx.data, chainId: tx.chainId, value: tx.value ?? 0n, nonce: tx.nonce }).toEqual({ to: MATCHING, data: cancelAllInput(ACCOUNT), chainId: CHAIN_ID, value: 0n, nonce: 3 });
    expect(await recoverTransactionAddress({ serializedTransaction: raw })).toBe(ACCOUNT);
  });
});

describe('the hand step: the record comes before the broadcast', () => {
  it('a record that fails: nothing sent, and the next run finds the claim and sends nothing either', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const failing: typeof recordTransaction = () => ({ kind: 'failed', code: 'EIO', detail: 'the made-up disk' });
    const a = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain, record: failing });
    expect(a).toMatchObject({ kind: 'refused', reason: 'recordFailed', n: 1 });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 0]);
    expect(readOperation(folder, HOLD)).toMatchObject({ kind: 'claimed', n: 1 });
    const again = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain });
    expect(again).toMatchObject({ kind: 'refused', reason: 'operationOpen' });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 0]);
  });
});

describe('the hand step: a broadcast held or dropped', () => {
  for (const answer of ['unknown', 'refused'] as const) {
    it(`an answer ${answer}: the same recorded operation stays, byte for byte, and another run sends nothing while it is not found`, async () => {
      const folder = stateFolder();
      saveState(folder, stateWith(HOLD));
      const chain = new Chain();
      chain.answer = answer;
      const c = countedSigner();
      const first = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain });
      expect(first).toMatchObject({ kind: 'sent', n: 1, broadcast: answer });
      const before = journalBytes(folder);
      chain.read = (txHash) => factsOf(txHash ?? hashOf(0n), { kind: 'notFound' }, false);
      const again = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain });
      expect(again).toMatchObject({ kind: 'refused', reason: 'operationOpen', n: 1 });
      expect(digestsOf(journalBytes(folder))).toEqual(digestsOf(before));
      expect([c.signatures(), chain.sent.length]).toEqual([1, 1]);
    });
  }

  it('pending, or mined and not yet final: another run sends nothing', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const tx = sentHash(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain }));
    chain.read = () => factsOf(tx, { kind: 'pending', tx: txOf(tx) }, false);
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'operationOpen' });
    chain.read = () => factsOf(tx, { kind: 'step', tx: txOf(tx), receipt: receiptOf(tx, 1), block: BLOCK, versionSet: V }, false);
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'operationOpen' });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 1]);
  });

  it('a read of the cut that does not finish: refused, nothing signed, nothing sent', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain });
    chain.read = () => ({ kind: 'incomplete', detail: 'the made-up node gave no finalized block' });
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'cutIncomplete' });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 1]);
  });
});

describe('the hand step: resolved final', () => {
  it('reverted in a final block: the hold stays, and the next operation, 2, is made, signed and sent once', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const tx = sentHash(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain }));
    chain.read = () => factsOf(tx, { kind: 'failed', tx: txOf(tx), receipt: receiptOf(tx, 0), block: BLOCK }, true);
    const again = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain });
    expect(again).toMatchObject({ kind: 'sent', n: 2, broadcast: 'accepted' });
    expect(readOperation(folder, HOLD)).toMatchObject({ kind: 'recorded', n: 2, txHash: sentHash(again) });
    expect([c.signatures(), chain.sent.length]).toEqual([2, 2]);
  });

  it('the release proven: refused, nothing more signed or sent', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const tx = sentHash(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain }));
    chain.read = () => factsOf(tx, { kind: 'step', tx: txOf(tx), receipt: receiptOf(tx, 1), block: BLOCK, versionSet: V }, true);
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'released', n: 1 });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 1]);
  });
});

describe('the hand step: one writer of the operation', () => {
  it('two runs at once, both past their look at the journal: one signs and sends, the other finds the claim taken', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    let arrived = 0;
    let open: () => void = () => undefined;
    const bothThere = new Promise<void>((resolve) => (open = resolve));
    const pause = async (at: HandPoint): Promise<void> => {
      if (at !== 'beforeClaim') return;
      arrived += 1;
      if (arrived === 2) open();
      await bothThere;
    };
    const run = (): Promise<HandAnswer> => cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain, pause });
    const answers = await Promise.all([run(), run()]);
    expect(answers.map((a) => (a.kind === 'sent' ? 'sent' : a.reason)).sort()).toEqual(['claimTaken', 'sent']);
    expect([c.signatures(), chain.sent.length]).toEqual([1, 1]);
  });

  it("the maker's whole-state write with an earlier snapshot, between the record and the broadcast: the operation stays", async () => {
    const folder = stateFolder();
    const snapshot = stateWith(HOLD);
    saveState(folder, snapshot);
    const chain = new Chain();
    const c = countedSigner();
    const pause = async (at: HandPoint): Promise<void> => {
      if (at === 'beforeBroadcast') saveState(folder, snapshot);
    };
    const first = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain, pause });
    expect(readOperation(folder, HOLD)).toMatchObject({ kind: 'recorded', n: 1, txHash: sentHash(first) });
    chain.read = (txHash) => factsOf(txHash ?? hashOf(0n), { kind: 'notFound' }, false);
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'operationOpen' });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 1]);
  });

  it('the hold replaced after the claim: refused under the claim, nothing signed, nothing sent', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const pause = async (at: HandPoint): Promise<void> => {
      if (at === 'afterClaim') saveState(folder, stateWith(NEW_HOLD));
    };
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain, pause })).toMatchObject({ kind: 'refused', reason: 'holdChanged' });
    expect([c.signatures(), chain.sent.length]).toEqual([0, 0]);
  });

  it('a claim already made by another run: refused, nothing signed, nothing sent', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const taken: typeof claimOperation = () => ({ kind: 'taken' });
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: c.signer, transport: chain, claim: taken })).toMatchObject({ kind: 'refused', reason: 'claimTaken' });
    expect([c.signatures(), chain.sent.length]).toEqual([0, 0]);
  });
});

describe('the hand step: the signed bytes kept with their hash before the broadcast', () => {
  it('at the pause before the broadcast, the journal on disk holds the signed bytes: their hash is the recorded hash, and they are the bytes the signer returned', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const returned: Hex[] = [];
    const signer: HandSigner = {
      address: c.signer.address,
      signTransaction: async (tx) => {
        const raw = await c.signer.signTransaction(tx);
        returned.push(raw);
        return raw;
      },
    };
    let atPause: Record<string, string> = {};
    const pause = async (at: HandPoint): Promise<void> => {
      if (at === 'beforeBroadcast') atPause = journalBytes(folder);
    };
    const a = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer, transport: chain, pause });
    expect([c.signatures(), returned.length, chain.sent.length]).toEqual([1, 1, 1]);
    const record = JSON.parse(atPause[`${HOLD}.1.sent`] ?? '{}') as Record<string, unknown>;
    const kept = typeof record['raw'] === 'string' && isHex(record['raw']) ? record['raw'] : null;
    expect({ keptHash: kept === null ? null : keccak256(kept), recorded: record['txHash'], signerReturned: kept === returned[0] }).toEqual({ keptHash: sentHash(a), recorded: sentHash(a), signerReturned: true });
  });

  it('a process stop before the broadcast: the complete record of the signed bytes and their hash stays, nothing is sent, and a second run signs nothing', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const keeping = keepingSigner(c.signer);
    const stop = async (at: HandPoint): Promise<void> => {
      if (at === 'beforeBroadcast') throw new Error('the made-up stop before the broadcast');
    };
    await expect(cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: keeping.signer, transport: chain, pause: stop })).rejects.toThrow('the made-up stop before the broadcast');
    expect([c.signatures(), keeping.returned.length, chain.sent.length]).toEqual([1, 1, 0]);
    const signed = keeping.returned[0];
    if (signed === undefined) return;
    expect(keptOf(readKeptTransaction(folder, HOLD, 1), signed)).toEqual({ kind: 'kept', txHash: keccak256(signed), bytesHash: keccak256(signed), signerReturned: true });
    expect(readOperation(folder, HOLD)).toMatchObject({ kind: 'recorded', n: 1, txHash: keccak256(signed) });
    expect(Object.keys(journalBytes(folder))).toEqual([`${HOLD}.1.claim`, `${HOLD}.1.sent`]);
    const before = digestsOf(journalBytes(folder));
    chain.read = (txHash) => factsOf(txHash ?? hashOf(0n), { kind: 'notFound' }, false);
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: keeping.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'operationOpen', n: 1 });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 0]);
    expect(digestsOf(journalBytes(folder))).toEqual(before);
  });

  it('a record the journal cannot make: refused before the broadcast, its detail and every file of the state folder without the signed bytes, and the next run signs nothing', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const c = countedSigner();
    const keeping = keepingSigner(c.signer);
    const operations = operationsFolder(folder);
    const aside = join(folder, 'operations-aside');
    const block = async (at: HandPoint): Promise<void> => {
      if (at !== 'afterClaim') return;
      renameSync(operations, aside);
      writeFileSync(operations, 'a file where the journal folder was');
    };
    const a = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: keeping.signer, transport: chain, pause: block });
    expect(a).toMatchObject({ kind: 'refused', reason: 'recordFailed', n: 1 });
    expect([c.signatures(), keeping.returned.length, chain.sent.length]).toEqual([1, 1, 0]);
    const signed = keeping.returned[0];
    if (signed === undefined) return;
    expect({ inDetail: a.kind === 'refused' && a.detail.includes(signed), files: filesHolding(folder, signed) }).toEqual({ inDetail: false, files: [] });
    rmSync(operations);
    renameSync(aside, operations);
    expect(readOperation(folder, HOLD)).toMatchObject({ kind: 'claimed', n: 1 });
    expect(await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer: keeping.signer, transport: chain })).toMatchObject({ kind: 'refused', reason: 'operationOpen' });
    expect([c.signatures(), chain.sent.length]).toEqual([1, 0]);
  });
});

/** A signer that keeps each signed transaction it returns, so that a case can compare the journal's bytes with them. */
function keepingSigner(signer: HandSigner): { signer: HandSigner; returned: Hex[] } {
  const returned: Hex[] = [];
  const signTransaction: HandSigner['signTransaction'] = async (tx) => {
    const raw = await signer.signTransaction(tx);
    returned.push(raw);
    return raw;
  };
  return { signer: { address: signer.address, signTransaction }, returned };
}

/** Each journal file's bytes by their hash, so that two journals compare byte for byte and a failure prints no signed bytes. */
function digestsOf(files: Record<string, string>): Record<string, Hex> {
  return Object.fromEntries(Object.entries(files).map(([name, text]) => [name, keccak256(toHex(text))]));
}

/** A kept transaction's read, its bytes given by their hash and by whether they are the signer's, so that no failure prints them. */
function keptOf(read: KeptRead, signed: Hex): Exclude<KeptRead, { kind: 'kept' }> | { kind: 'kept'; txHash: Hex; bytesHash: Hex; signerReturned: boolean } {
  return read.kind === 'kept' ? { kind: 'kept', txHash: read.txHash, bytesHash: keccak256(read.raw), signerReturned: read.raw === signed } : read;
}

/** The files under a folder whose text holds the given signed bytes, by their path in it, so that a failure prints names alone. */
function filesHolding(folder: string, signed: Hex): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => statSync(join(folder, name)).isFile() && readFileSync(join(folder, name), 'utf8').includes(signed));
}

/** What a broken signer answers in place of a signed transaction: text after the prefix that is not hex. */
const NOT_HEX: Hex = '0xnot-a-signed-transaction';

describe('the hand step: a signer that answers with text that is not hex', () => {
  it('refused after the claim and before any record: no transaction recorded, nothing sent, and neither the answer nor any file holds that text', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const chain = new Chain();
    const signer: HandSigner = { address: unlocked.address, signTransaction: async () => NOT_HEX };
    const a = await cancelHeld({ stateDir: folder, set: SET, account: ACCOUNT, signer, transport: chain });
    expect(a).toMatchObject({ kind: 'refused', reason: 'signedNotHex', holdId: HOLD, n: 1 });
    expect({ sends: chain.sent.length, journal: readdirSync(operationsFolder(folder)), operation: readOperation(folder, HOLD).kind }).toEqual({ sends: 0, journal: [`${HOLD}.1.claim`], operation: 'claimed' });
    expect({ inAnswer: JSON.stringify(a).includes(NOT_HEX.slice(2)), files: filesHolding(folder, NOT_HEX) }).toEqual({ inAnswer: false, files: [] });
  });
});
