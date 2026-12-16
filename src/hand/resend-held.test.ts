import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress, keccak256, serializeTransaction, toHex, type Address, type Hex, type TransactionSerializable } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { BettingSet, BlockRef, HandStepAnswer, StepTransaction } from '../chain/index.js';
import { claimOperation, KEPT_FORMAT, operationsFolder, readOperation, recordTransaction, type FlushAnswer } from '../hold/journal.js';
import type { HoldCut } from '../hold/release.js';
import { readMonth, utcDay } from '../records/index.js';
import { loadState, saveState, type MakerState } from '../state/v3/index.js';
import { cancelAllInput } from './build.js';
import type { HoldRead } from './cancel-held.js';
import { REPLAY_REFUSED, refusalRecord, resendHeld, type ReplayAnswer, type ReplayTransport } from './resend-held.js';

/** Each step the replay takes that a case watches, in order; and whether the journal's next flush fails. */
const watched = vi.hoisted(() => ({ steps: [] as string[], failNextFlush: false }));

vi.mock('../hold/journal.js', async (importOriginal) => {
  const journal = await importOriginal<typeof import('../hold/journal.js')>();
  return {
    ...journal,
    flushJournal: (stateDir: string): FlushAnswer => {
      watched.steps.push('flush');
      if (!watched.failNextFlush) return journal.flushJournal(stateDir);
      watched.failNextFlush = false;
      return { kind: 'failed', code: 'EIO', detail: 'the made-up disk could not flush the folder' };
    },
  };
});

/** The test chain's published mnemonic: its first account is the maker's and its second another's. Every signed byte here is made from them at run time. */
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const MAKER = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 0 });
const OTHER = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 1 });
const ACCOUNT = getAddress(MAKER.address);
const OTHER_ACCOUNT = getAddress(OTHER.address);

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const hashOf = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const MATCHING = addr(4);
const CHAIN_ID = 31337;
const OTHER_CHAIN_ID = 137;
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

/** The operation as the hand step builds it: `cancelAll(account)` to the matching contract, on the set's chain, with no value. */
const OPERATION: TransactionSerializable = { type: 'eip1559', chainId: CHAIN_ID, to: MATCHING, data: cancelAllInput(ACCOUNT), value: 0n, nonce: 3, gas: 60_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };

let kept: Hex = '0x';
beforeAll(async () => {
  kept = await MAKER.signTransaction(OPERATION);
});

const folders: string[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
  watched.steps.length = 0;
  watched.failNextFlush = false;
});
function stateFolder(): string {
  const f = mkdtempSync(join(tmpdir(), 'replay-'));
  folders.push(f);
  return f;
}

function stateWith(hold: string | null, account: Address = ACCOUNT): MakerState {
  return { account, reservations: [], fills: [], cursor: { next: 1n, day: '2026-12-09' }, finalSeen: null, hold: hold === null ? null : { id: hold, lastRead: null }, capTrip: null, settled: [] };
}

/** A held state folder whose operation 1 is claimed for the given account, this chain and contract, its signed bytes kept: their hash. */
function heldWith(folder: string, raw: Hex, claimedFor: Address = ACCOUNT): Hex {
  saveState(folder, stateWith(HOLD));
  claimOperation(folder, { holdId: HOLD, n: 1, account: claimedFor, chainId: CHAIN_ID, matching: MATCHING });
  const txHash = keccak256(raw);
  const recorded = recordTransaction(folder, HOLD, 1, txHash, raw);
  if (recorded.kind !== 'made') throw new Error(`the kept transaction was not recorded: ${recorded.kind}`);
  return txHash;
}

/** The made-up chain: what it answers of the hold, by default "not found" for the hash asked, and every broadcast it takes, in the watched steps too. */
class Chain implements ReplayTransport {
  readonly sent: Hex[] = [];
  answer: 'accepted' | 'refused' | 'unknown' = 'accepted';
  read: (txHash: Hex | null) => HoldRead = (txHash) => ({ kind: 'read', cut: CUT, facts: txHash === null ? null : { txHash, answer: { kind: 'notFound' }, finality: null } });
  readHold = async (txHash: Hex | null): Promise<HoldRead> => this.read(txHash);
  broadcast = async (raw: Hex): Promise<{ kind: 'accepted' } | { kind: 'refused'; detail: string } | { kind: 'unknown'; detail: string }> => {
    watched.steps.push('broadcast');
    this.sent.push(raw);
    return this.answer === 'accepted' ? { kind: 'accepted' } : { kind: this.answer, detail: 'the made-up node' };
  };
}

function answering(txHash: Hex, answer: HandStepAnswer, final: boolean): () => HoldRead {
  return () => ({ kind: 'read', cut: CUT, facts: { txHash, answer, finality: final ? { kind: 'final' } : { kind: 'notFinal' } } });
}

function txOf(hash: Hex): StepTransaction {
  return { hash, from: ACCOUNT, to: MATCHING, nonce: 3n, input: cancelAllInput(ACCOUNT) };
}

function receiptOf(hash: Hex, status: 0 | 1): { transactionHash: Hex; blockHash: Hex; blockNumber: bigint; status: 0 | 1; logCount: number } {
  return { transactionHash: hash, blockHash: BLOCK.hash, blockNumber: BLOCK.number, status, logCount: status };
}

function replay(folder: string, chain: Chain): Promise<ReplayAnswer> {
  return resendHeld({ stateDir: folder, set: SET, account: ACCOUNT, transport: chain, recordRefusal: refusalRecord(folder) });
}

/** Each journal file by the hash of its bytes, so that two journals compare byte for byte and a failure prints no signed bytes. */
function journalDigests(folder: string): Record<string, Hex> {
  const dir = operationsFolder(folder);
  return Object.fromEntries(readdirSync(dir).sort().map((name) => [name, keccak256(toHex(readFileSync(join(dir, name))))]));
}

/** A replay's answer as a case compares it: its kind, its reason or the node's answer, and its recorded hash. */
function seen(a: ReplayAnswer): { kind: string; reason: string; txHash: Hex | null } {
  return a.kind === 'sent' ? { kind: a.kind, reason: a.broadcast, txHash: a.txHash } : { kind: a.kind, reason: a.reason, txHash: a.txHash };
}

/** The length of a UTC month's name, YYYY-MM. */
const MONTH_LENGTH = 7;

/** The refused replays this month's event log in a state folder records, by hash and reason. */
function refusalLines(folder: string): { txHash: unknown; reason: unknown }[] {
  return readMonth(folder, utcDay(new Date()).slice(0, MONTH_LENGTH)).lines.flatMap((line) => (line.kind === 'event' && line.event.kind === 'holdOperationRead' && line.event['tag'] === REPLAY_REFUSED ? [{ txHash: line.event['txHash'], reason: line.event['reason'] }] : []));
}

/** The files under a folder, outside the journal's, whose text holds the given bytes, by their paths in it, so that a failure prints names alone. */
function filesHoldingOutsideJournal(folder: string, bytes: Hex): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => {
    if (name.startsWith('operations')) return false;
    try {
      return readFileSync(join(folder, name), 'utf8').includes(bytes.slice(2));
    } catch {
      return false;
    }
  });
}

/** What a refused replay holds, by whether its text holds the given bytes. */
function namesBytes(a: ReplayAnswer, bytes: Hex): boolean {
  return JSON.stringify(a).includes(bytes.slice(2));
}

describe('the replay: the kept bytes sent again, once, on a bound "not found"', () => {
  for (const answer of ['accepted', 'refused', 'unknown'] as const) {
    it(`the node answers ${answer}: those bytes sent once and its answer given; the journal the same byte for byte, and no refusal recorded`, async () => {
      const folder = stateFolder();
      const txHash = heldWith(folder, kept);
      const before = journalDigests(folder);
      const chain = new Chain();
      chain.answer = answer;
      const a = await replay(folder, chain);
      expect({ ...seen(a), sends: chain.sent.length, sameBytes: chain.sent[0] === kept }).toEqual({ kind: 'sent', reason: answer, txHash, sends: 1, sameBytes: true });
      expect(journalDigests(folder)).toEqual(before);
      expect(refusalLines(folder)).toEqual([]);
    });
  }

  it("the node's acceptance ends nothing: the hold stays, and its operation reads as recorded with the same hash", async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    await replay(folder, new Chain());
    const state = loadState(folder);
    expect({ hold: state.kind === 'state' ? state.state.hold?.id : null, operation: readOperation(folder, HOLD) }).toMatchObject({ hold: HOLD, operation: { kind: 'recorded', n: 1, txHash } });
  });

  it('the journal flushed before the broadcast; a flush that fails sends nothing, and is recorded once by its hash', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    const chain = new Chain();
    expect(seen(await replay(folder, chain))).toEqual({ kind: 'sent', reason: 'accepted', txHash });
    expect(watched.steps).toEqual(['flush', 'broadcast']);
    watched.failNextFlush = true;
    expect({ ...seen(await replay(folder, chain)), sends: chain.sent.length }).toEqual({ kind: 'refused', reason: 'flushFailed', txHash, sends: 1 });
    expect(watched.steps).toEqual(['flush', 'broadcast', 'flush']);
    expect(refusalLines(folder)).toEqual([{ txHash, reason: 'flushFailed' }]);
  });
});

describe('the replay: each refusal sends nothing', () => {
  it("a folder with no records, another account's records, and records with no hold: refused with no hash, and nothing recorded", async () => {
    const empty = stateFolder();
    const other = stateFolder();
    saveState(other, stateWith(HOLD, OTHER_ACCOUNT));
    const none = stateFolder();
    saveState(none, stateWith(null));
    const chain = new Chain();
    const answers = [await replay(empty, chain), await replay(other, chain), await replay(none, chain)];
    expect({ answers: answers.map(seen), records: answers.map((a) => (a.kind === 'refused' ? a.record : 'sent')), sends: chain.sent.length }).toEqual({
      answers: [
        { kind: 'refused', reason: 'noState', txHash: null },
        { kind: 'refused', reason: 'otherAccount', txHash: null },
        { kind: 'refused', reason: 'noHold', txHash: null },
      ],
      records: [null, null, null],
      sends: 0,
    });
    expect([readdirSync(empty), [other, none].map(refusalLines)]).toEqual([[], [[], []]]);
  });

  it('a hold with no operation, and one claimed with no transaction: refused with no hash, and nothing recorded', async () => {
    const bare = stateFolder();
    saveState(bare, stateWith(HOLD));
    const claimed = stateFolder();
    saveState(claimed, stateWith(HOLD));
    claimOperation(claimed, { holdId: HOLD, n: 1, account: ACCOUNT, chainId: CHAIN_ID, matching: MATCHING });
    const chain = new Chain();
    const answers = [await replay(bare, chain), await replay(claimed, chain)];
    expect({ answers: answers.map(seen), sends: chain.sent.length }).toEqual({
      answers: [
        { kind: 'refused', reason: 'noOperation', txHash: null },
        { kind: 'refused', reason: 'reconcile', txHash: null },
      ],
      sends: 0,
    });
    expect([bare, claimed].map(refusalLines)).toEqual([[], []]);
  });

  it('a hold already released: its receipt final with the version it set; refused, nothing sent', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    const chain = new Chain();
    chain.read = answering(txHash, { kind: 'step', tx: txOf(txHash), receipt: receiptOf(txHash, 1), block: BLOCK, versionSet: V }, true);
    expect({ ...seen(await replay(folder, chain)), sends: chain.sent.length }).toEqual({ kind: 'refused', reason: 'released', txHash, sends: 0 });
  });

  it('a transaction the node holds as pending: refused, nothing sent', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    const chain = new Chain();
    chain.read = answering(txHash, { kind: 'pending', tx: txOf(txHash) }, false);
    expect({ ...seen(await replay(folder, chain)), sends: chain.sent.length }).toEqual({ kind: 'refused', reason: 'pending', txHash, sends: 0 });
  });

  it('a transaction found: mined above the final tip, and reverted in a final block; refused, nothing sent', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    const chain = new Chain();
    chain.read = answering(txHash, { kind: 'step', tx: txOf(txHash), receipt: receiptOf(txHash, 1), block: BLOCK, versionSet: V }, false);
    const mined = await replay(folder, chain);
    chain.read = answering(txHash, { kind: 'failed', tx: txOf(txHash), receipt: receiptOf(txHash, 0), block: BLOCK }, true);
    const reverted = await replay(folder, chain);
    expect({ answers: [mined, reverted].map(seen), sends: chain.sent.length }).toEqual({
      answers: [
        { kind: 'refused', reason: 'found', txHash },
        { kind: 'refused', reason: 'found', txHash },
      ],
      sends: 0,
    });
  });

  it('a read that does not finish, of the cut and of the hash, and facts of another hash: refused, nothing sent', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    const chain = new Chain();
    chain.read = () => ({ kind: 'incomplete', detail: 'the made-up node gave no finalized block' });
    const cut = await replay(folder, chain);
    chain.read = answering(txHash, { kind: 'incomplete', detail: 'the made-up node timed out' }, false);
    const hash = await replay(folder, chain);
    chain.read = answering(hashOf(7n), { kind: 'notFound' }, false);
    const another = await replay(folder, chain);
    const refused = { kind: 'refused', reason: 'readIncomplete', txHash };
    expect({ answers: [cut, hash, another].map(seen), sends: chain.sent.length }).toEqual({ answers: [refused, refused, refused], sends: 0 });
  });

  it("a claim bound to another account: the reconcile branch; refused, nothing sent", async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept, OTHER_ACCOUNT);
    const chain = new Chain();
    expect({ ...seen(await replay(folder, chain)), sends: chain.sent.length }).toEqual({ kind: 'refused', reason: 'reconcile', txHash, sends: 0 });
  });

  it('a record that holds its hash alone: refused as hash only, nothing sent', async () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    claimOperation(folder, { holdId: HOLD, n: 1, account: ACCOUNT, chainId: CHAIN_ID, matching: MATCHING });
    const txHash = keccak256(kept);
    recordTransaction(folder, HOLD, 1, txHash);
    const chain = new Chain();
    expect({ ...seen(await replay(folder, chain)), sends: chain.sent.length }).toEqual({ kind: 'refused', reason: 'hashOnly', txHash, sends: 0 });
  });

  it('kept bytes that do not hash to the recorded hash: unreadable, nothing sent, and neither the answer nor any file outside the journal names them', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    const other = await MAKER.signTransaction({ ...OPERATION, nonce: 4 });
    writeFileSync(join(operationsFolder(folder), `${HOLD}.1.sent`), JSON.stringify({ format: KEPT_FORMAT, holdId: HOLD, n: 1, txHash, raw: other }));
    const chain = new Chain();
    const a = await replay(folder, chain);
    expect({ ...seen(a), sends: chain.sent.length, bytesNamed: namesBytes(a, other) }).toEqual({ kind: 'refused', reason: 'unreadable', txHash, sends: 0, bytesNamed: false });
    expect(filesHoldingOutsideJournal(folder, other)).toEqual([]);
  });

  it('the hold replaced while the replay reads the chain: refused under the read again, nothing sent', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    const chain = new Chain();
    const read = chain.read;
    chain.read = (asked) => {
      saveState(folder, stateWith(NEW_HOLD));
      return read(asked);
    };
    expect({ ...seen(await replay(folder, chain)), sends: chain.sent.length }).toEqual({ kind: 'refused', reason: 'holdChanged', txHash, sends: 0 });
  });
});

describe('the replay: the kept bytes bound to the operation before the send', () => {
  it('signed by another published account, their hash right: refused as unbound, nothing sent', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, await OTHER.signTransaction(OPERATION));
    const chain = new Chain();
    const a = await replay(folder, chain);
    expect({ ...seen(a), sends: chain.sent.length, detail: a.kind === 'refused' ? a.detail : null }).toEqual({ kind: 'refused', reason: 'unbound', txHash, sends: 0, detail: `the transaction is sent from ${OTHER_ACCOUNT}, not the account ${ACCOUNT}` });
  });

  const mismatches: [string, TransactionSerializable][] = [
    ['for another chain', { ...OPERATION, chainId: OTHER_CHAIN_ID }],
    ['to another contract', { ...OPERATION, to: addr(99) }],
    ['with another call', { ...OPERATION, data: cancelAllInput(OTHER_ACCOUNT) }],
    ['with a value', { ...OPERATION, value: 1n }],
    ['in another envelope', { type: 'eip2930', chainId: CHAIN_ID, to: MATCHING, data: cancelAllInput(ACCOUNT), value: 0n, nonce: 3, gas: 60_000n, gasPrice: 2_000_000_000n }],
  ];
  for (const [what, tx] of mismatches) {
    it(`signed by the account, ${what}: refused as unbound, nothing sent, and no bytes named`, async () => {
      const folder = stateFolder();
      const raw = await MAKER.signTransaction(tx);
      const txHash = heldWith(folder, raw);
      const chain = new Chain();
      const a = await replay(folder, chain);
      expect({ ...seen(a), sends: chain.sent.length, bytesNamed: namesBytes(a, raw) }).toEqual({ kind: 'refused', reason: 'unbound', txHash, sends: 0, bytesNamed: false });
    });
  }

  it('the operation with no signature: refused as unbound with the fixed reason, nothing sent', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, serializeTransaction(OPERATION));
    const chain = new Chain();
    const a = await replay(folder, chain);
    expect({ ...seen(a), sends: chain.sent.length, detail: a.kind === 'refused' ? a.detail : null }).toEqual({ kind: 'refused', reason: 'unbound', txHash, sends: 0, detail: 'the kept bytes do not decode as one signed EIP-1559 transaction' });
  });

  it('bytes of the fee-market type that do not decode: refused as unbound with the fixed reason, nothing sent, and no decoder text', async () => {
    const folder = stateFolder();
    const raw: Hex = `0x${kept.slice(2, -2)}`;
    const txHash = heldWith(folder, raw);
    const chain = new Chain();
    const a = await replay(folder, chain);
    expect({ ...seen(a), sends: chain.sent.length, detail: a.kind === 'refused' ? a.detail : null }).toEqual({ kind: 'refused', reason: 'unbound', txHash, sends: 0, detail: 'the kept bytes do not decode as one signed EIP-1559 transaction' });
  });
});

describe('the replay: a refused replay recorded once, by its hash and reason, with no bytes', () => {
  it('two runs refused for the same hash and reason write one line; another reason writes one more; no file outside the journal holds the bytes', async () => {
    const folder = stateFolder();
    const txHash = heldWith(folder, kept);
    const chain = new Chain();
    chain.read = answering(txHash, { kind: 'pending', tx: txOf(txHash) }, false);
    const first = await replay(folder, chain);
    const second = await replay(folder, chain);
    chain.read = () => ({ kind: 'incomplete', detail: 'the made-up node gave no finalized block' });
    const third = await replay(folder, chain);
    expect([first, second, third].map((a) => (a.kind === 'refused' ? a.record?.kind : a.kind))).toEqual(['made', 'taken', 'made']);
    expect(refusalLines(folder)).toEqual([
      { txHash, reason: 'pending' },
      { txHash, reason: 'readIncomplete' },
    ]);
    expect(filesHoldingOutsideJournal(folder, kept)).toEqual([]);
    expect(chain.sent).toHaveLength(0);
  });

  it('the hash recorded in lowercase: a refusal of the same hash written in capitals finds the mark taken', () => {
    const folder = stateFolder();
    saveState(folder, stateWith(HOLD));
    const record = refusalRecord(folder);
    const lower = hashOf(0xabcdefn);
    const upper: Hex = `0x${lower.slice(2).toUpperCase()}`;
    const refused = { kind: 'refused', reason: 'pending', holdId: HOLD, n: 1, detail: 'the made-up node' } as const;
    expect([record({ ...refused, txHash: upper }).kind, record({ ...refused, txHash: lower }).kind]).toEqual(['made', 'taken']);
    expect(refusalLines(folder)).toEqual([{ txHash: lower, reason: 'pending' }]);
  });
});
