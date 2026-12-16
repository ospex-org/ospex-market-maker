import { getAddress, getSerializedTransactionType, keccak256, parseTransaction, recoverTransactionAddress, type Address, type Hex, type TransactionSerializableEIP1559, type TransactionSerializedEIP1559 } from 'viem';

import type { BettingSet, HandStepAnswer } from '../chain/index.js';
import { flushJournal, markReplayRefusal, readKeptTransaction, readOperation, type LinkAnswer } from '../hold/journal.js';
import { judgeHold, transactionUnbound, type HoldBranch } from '../hold/release.js';
import { EventWriter } from '../records/index.js';
import { loadState } from '../state/v3/index.js';
import type { HandTransport } from './cancel-held.js';

/** What the replay asks of the chain: the hold's cut with the operation's facts, and one broadcast. No signer, count or fee. */
export type ReplayTransport = Pick<HandTransport, 'readHold' | 'broadcast'>;

/** Why the replay sent nothing. */
export type ReplayRefusal =
  | 'noState'
  | 'otherAccount'
  | 'noHold'
  | 'noOperation'
  | 'released'
  | 'reconcile'
  | 'found'
  | 'pending'
  | 'readIncomplete'
  | 'hashOnly'
  | 'unreadable'
  | 'unbound'
  | 'holdChanged'
  | 'flushFailed';

/** A refused replay: its reason, the hold, operation and recorded hash where it has them, and what decided it, never the bytes. */
export interface ReplayRefused {
  kind: 'refused';
  reason: ReplayRefusal;
  holdId: string | null;
  n: number | null;
  txHash: Hex | null;
  detail: string;
}

/** A refused replay with a hold and a recorded hash: the one kind that is recorded. */
export type RecordedRefusal = ReplayRefused & { holdId: string; txHash: Hex };

export type ReplayAnswer =
  | { kind: 'sent'; holdId: string; n: number; txHash: Hex; broadcast: 'accepted' | 'refused' | 'unknown'; detail: string | null }
  | (ReplayRefused & { record: LinkAnswer | null });

/** What the replay needs: the state folder, the set and account, the hold's read and the broadcast, and the refusal's record. */
export interface ReplayDeps {
  stateDir: string;
  set: BettingSet;
  account: Address;
  transport: ReplayTransport;
  recordRefusal: (refusal: RecordedRefusal) => LinkAnswer;
}

/** The tag of a `holdOperationRead` line that records a refused replay. */
export const REPLAY_REFUSED = 'replayRefused';

/** The refusal for each held branch of `judgeHold` but the one the replay may send on. */
const BRANCH_REFUSAL: Record<Exclude<HoldBranch, 'notResolved'>, ReplayRefusal> = { noOperation: 'noOperation', reconcile: 'reconcile', runAgain: 'found' };

/** The refusal for each answer of the node for the operation's hash but "not found". */
const ANSWER_REFUSAL: Record<Exclude<HandStepAnswer['kind'], 'notFound'>, ReplayRefusal> = { pending: 'pending', incomplete: 'readIncomplete', step: 'found', failed: 'found', noVersionLog: 'found' };

/** Why kept bytes do not decode as one signed EIP-1559 transaction; fixed, so that no decoder's text, which may hold the bytes, is passed on. */
const NOT_SIGNED_FEE_MARKET = 'the kept bytes do not decode as one signed EIP-1559 transaction';

/** Whether serialized bytes are of the EIP-1559 type, the one envelope the hand step signs, by the client library's reading; it throws on bytes of no type. */
function isFeeMarket(raw: Hex): raw is TransactionSerializedEIP1559 {
  return getSerializedTransactionType(raw) === 'eip1559';
}

/** One signed EIP-1559 transaction decoded with the address that signed it, or null where the bytes are not one. */
async function decodeSigned(raw: Hex): Promise<{ tx: TransactionSerializableEIP1559; from: Address } | null> {
  try {
    if (!isFeeMarket(raw)) return null;
    const tx = parseTransaction(raw);
    if (tx.r === undefined || tx.s === undefined || tx.yParity === undefined) return null;
    return { tx, from: await recoverTransactionAddress({ serializedTransaction: raw }) };
  } catch {
    return null;
  }
}

/**
 * Why kept bytes are not this operation's transaction, or null where they are: one signed EIP-1559 transaction whose
 * hash is the recorded one, signed by the account, to the matching contract with exactly `cancelAll(account)`, on the
 * set's chain, with no value. A reason names hashes, addresses and numbers, never the bytes.
 */
async function keptUnbound(raw: Hex, txHash: Hex, set: BettingSet, account: Address): Promise<string | null> {
  const decoded = await decodeSigned(raw);
  if (decoded === null) return NOT_SIGNED_FEE_MARKET;
  const { tx, from } = decoded;
  const unbound = transactionUnbound({ hash: keccak256(raw), from, to: tx.to ?? null, nonce: BigInt(tx.nonce ?? 0), input: tx.data ?? '0x' }, txHash, set, account);
  if (unbound !== null) return unbound;
  if (tx.chainId !== set.chainId) return `the kept transaction is for chain ${tx.chainId}, not ${set.chainId}`;
  if ((tx.value ?? 0n) !== 0n) return `the kept transaction carries a value of ${tx.value}`;
  return null;
}

/**
 * Sends the held operation's kept transaction again, once. It sends only where the hold is judged held and not
 * resolved, the facts read are of the operation's hash, and the node answers "not found" for it; the operation is
 * recorded under a claim bound to this hold, the journal keeps its signed bytes, and those bytes are bound to the
 * account, chain, contract, call and value. After every read, the hold and its operation are read again, and the
 * journal's folders flushed, before the one broadcast. It signs nothing, reads no count or fee, makes no claim or
 * operation, and changes no record. Whatever the node answers, the hold stays until its receipt is final. A refusal
 * with a recorded hash is given to the refusal's record.
 */
export async function resendHeld(deps: ReplayDeps): Promise<ReplayAnswer> {
  const { stateDir, set, account, transport } = deps;
  const refuse = (reason: ReplayRefusal, holdId: string | null, n: number | null, txHash: Hex | null, detail: string): ReplayAnswer => {
    const refused: ReplayRefused = { kind: 'refused', reason, holdId, n, txHash, detail };
    return { ...refused, record: holdId === null || txHash === null ? null : deps.recordRefusal({ ...refused, holdId, txHash }) };
  };

  const loaded = loadState(stateDir);
  if (loaded.kind !== 'state') return refuse('noState', null, null, null, loaded.kind === 'none' ? `no records in ${stateDir}` : loaded.detail);
  if (getAddress(loaded.state.account) !== getAddress(account)) return refuse('otherAccount', null, null, null, `the records are of ${loaded.state.account}, not ${account}`);
  const hold = loaded.state.hold;
  if (hold === null) return refuse('noHold', null, null, null, 'no active hold; nothing to send');

  const operation = readOperation(stateDir, hold.id);
  const recorded = operation.kind === 'recorded' ? operation : null;
  const read = await transport.readHold(recorded === null ? null : recorded.txHash);
  if (read.kind === 'incomplete') return refuse('readIncomplete', hold.id, recorded?.n ?? null, recorded?.txHash ?? null, read.detail);
  const verdict = judgeHold(hold.id, operation, read.facts, read.cut, set, account);
  if (verdict.kind === 'released') return refuse('released', hold.id, verdict.n, verdict.txHash, `operation ${verdict.n}, ${verdict.txHash}, ends the hold; the maker resumes at its next pass`);
  if (verdict.branch !== 'notResolved') return refuse(BRANCH_REFUSAL[verdict.branch], hold.id, verdict.n, recorded?.txHash ?? null, `${verdict.branch}: ${verdict.reason}`);
  if (recorded === null || read.facts === null || read.facts.txHash.toLowerCase() !== recorded.txHash.toLowerCase()) return refuse('readIncomplete', hold.id, verdict.n, recorded?.txHash ?? null, `${verdict.branch}: ${verdict.reason}`);
  const answer = read.facts.answer;
  if (answer.kind !== 'notFound') return refuse(ANSWER_REFUSAL[answer.kind], hold.id, recorded.n, recorded.txHash, `${verdict.branch}: ${verdict.reason}`);

  const kept = readKeptTransaction(stateDir, hold.id, recorded.n);
  if (kept.kind === 'hashOnly') return refuse('hashOnly', hold.id, recorded.n, recorded.txHash, `operation ${recorded.n}'s record holds its hash alone, with no bytes to send`);
  if (kept.kind === 'unreadable') return refuse('unreadable', hold.id, recorded.n, recorded.txHash, kept.detail);
  const unbound = await keptUnbound(kept.raw, recorded.txHash, set, account);
  if (unbound !== null) return refuse('unbound', hold.id, recorded.n, recorded.txHash, unbound);

  const again = loadState(stateDir);
  const current = readOperation(stateDir, hold.id);
  const same = again.kind === 'state' && again.state.hold?.id === hold.id && current.kind === 'recorded' && current.n === recorded.n && current.txHash.toLowerCase() === recorded.txHash.toLowerCase();
  if (!same) return refuse('holdChanged', hold.id, recorded.n, recorded.txHash, `the hold or its operation is no longer hold ${hold.id}'s operation ${recorded.n}`);
  const flushed = flushJournal(stateDir);
  if (flushed.kind === 'failed') return refuse('flushFailed', hold.id, recorded.n, recorded.txHash, `${flushed.detail} (${flushed.code ?? 'no code'})`);

  const sent = await transport.broadcast(kept.raw);
  return { kind: 'sent', holdId: hold.id, n: recorded.n, txHash: recorded.txHash, broadcast: sent.kind, detail: sent.kind === 'accepted' ? null : sent.detail };
}

/**
 * The refusal's record in a state folder: the run that first refuses a hash for a reason marks it, then writes one
 * `holdOperationRead` line tagged as a refused replay, with its hash, reason and what decided it, and no bytes. Every
 * later refusal of the same hash and reason finds the mark taken and writes nothing. Its answer is the mark's.
 */
export function refusalRecord(stateDir: string): (refusal: RecordedRefusal) => LinkAnswer {
  return (refusal) => {
    const mark = markReplayRefusal(stateDir, refusal.txHash, refusal.reason);
    if (mark.kind === 'made') new EventWriter(stateDir).write('holdOperationRead', { holdId: refusal.holdId, n: refusal.n, txHash: refusal.txHash.toLowerCase(), tag: REPLAY_REFUSED, reason: refusal.reason, detail: refusal.detail });
    return mark;
  };
}
