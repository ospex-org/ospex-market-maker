import { getAddress, isHex, keccak256, type Address, type Hex } from 'viem';

import { readCut, type BettingSet, type ChainNode } from '../chain/index.js';
import { claimOperation, readOperation, recordTransaction } from '../hold/journal.js';
import { judgeHold, type HandStepFacts, type HoldCut } from '../hold/release.js';
import { readHandFacts, readJoinedHeads } from '../loop/reads.js';
import type { HandSigner } from '../signer/hand.js';
import { loadState } from '../state/v3/index.js';
import { buildCancelAll, type SendFacts } from './build.js';

/** The hold's cut as the hand step reads it: the cut, and the current operation's facts where it has a transaction. */
export type HoldRead = { kind: 'read'; cut: HoldCut; facts: HandStepFacts | null } | { kind: 'incomplete'; detail: string };

/**
 * Reads the hold's cut from a node: H walked onto F's chain, the account's version at H and at the final tip, and the
 * operation's transaction, where there is one, by its hash, its block judged against F's chain. The read phase's own
 * reads, called here.
 */
export async function readHoldCut(node: ChainNode, set: BettingSet, account: Address, txHash: Hex | null): Promise<HoldRead> {
  const joined = await readJoinedHeads(node);
  if (joined.kind === 'incomplete') return joined;
  const read = await readCut(node, set, { H: joined.H, finalTip: joined.finalTip }, { account, trackedGames: [], lines: [], signLines: [] });
  if (read.kind === 'incomplete') return read;
  const cut: HoldCut = { H: joined.H, finalTip: joined.finalTip, versionAtH: read.cut.versionAtH, versionAtFinalTip: read.cut.versionAtFinalTip };
  const facts = txHash === null ? null : await readHandFacts(node, set, account, txHash, joined.finalTip, joined.known);
  return { kind: 'read', cut, facts };
}

/** What the hand step asks of the chain: the hold's cut, the facts to build one transaction, and one broadcast. */
export interface HandTransport {
  readHold(txHash: Hex | null): Promise<HoldRead>;
  sendFacts(account: Address): Promise<{ kind: 'facts'; facts: SendFacts } | { kind: 'incomplete'; detail: string }>;
  /** Sends one signed transaction once, with no retry; its answer is the node's. Only `resend-held`, run by hand, sends its kept bytes again. */
  broadcast(raw: Hex): Promise<{ kind: 'accepted' } | { kind: 'refused'; detail: string } | { kind: 'unknown'; detail: string }>;
}

/** Where the hand step may be held by a test: before its claim, after its claim, and before its broadcast. */
export type HandPoint = 'beforeClaim' | 'afterClaim' | 'beforeBroadcast';

/** What the hand step needs: the state folder, the set and account, the signer and transport, and the journal's two writes. */
export interface HandDeps {
  stateDir: string;
  set: BettingSet;
  account: Address;
  signer: HandSigner;
  transport: HandTransport;
  claim?: typeof claimOperation;
  record?: typeof recordTransaction;
  pause?: (at: HandPoint) => Promise<void>;
}

/** Why the hand step sent nothing. */
export type HandRefusal = 'noState' | 'otherAccount' | 'noHold' | 'released' | 'operationOpen' | 'cutIncomplete' | 'claimTaken' | 'claimFailed' | 'holdChanged' | 'buildIncomplete' | 'recordFailed' | 'signedNotHex';

export type HandAnswer =
  | { kind: 'sent'; holdId: string; n: number; txHash: Hex; broadcast: 'accepted' | 'refused' | 'unknown'; detail: string | null }
  | { kind: 'refused'; reason: HandRefusal; holdId: string | null; n: number | null; detail: string };

/**
 * The hand step, shared by the command and the rig: the hold rechecked; its current operation, if any, judged from
 * the hand step's own read, so that a new operation is made only for no operation yet or one resolved final that did
 * not end the hold; the exclusive claim of the next operation's number, which one caller alone makes; the hold
 * rechecked under that claim; the `cancelAll` built, signed, and its signed bytes recorded with their hash in the journal; and only then the
 * one broadcast. A failed record sends nothing. A broadcast whose answer is unknown or refused leaves the same
 * recorded operation, and a second run refuses while it is not resolved.
 */
export async function cancelHeld(deps: HandDeps): Promise<HandAnswer> {
  const { stateDir, set, account, signer, transport } = deps;
  const claim = deps.claim ?? claimOperation;
  const record = deps.record ?? recordTransaction;
  const pause = deps.pause ?? (async (): Promise<void> => undefined);
  const refuse = (reason: HandRefusal, holdId: string | null, n: number | null, detail: string): HandAnswer => ({ kind: 'refused', reason, holdId, n, detail });

  const loaded = loadState(stateDir);
  if (loaded.kind !== 'state') return refuse('noState', null, null, loaded.kind === 'none' ? `no records in ${stateDir}` : loaded.detail);
  if (getAddress(loaded.state.account) !== getAddress(account)) return refuse('otherAccount', null, null, `the records are of ${loaded.state.account}, not ${account}`);
  const hold = loaded.state.hold;
  if (hold === null) return refuse('noHold', null, null, 'no active hold; nothing to send');

  const operation = readOperation(stateDir, hold.id);
  let n = 1;
  if (operation.kind !== 'none') {
    const read = await transport.readHold(operation.kind === 'recorded' ? operation.txHash : null);
    if (read.kind === 'incomplete') return refuse('cutIncomplete', hold.id, null, read.detail);
    const verdict = judgeHold(hold.id, operation, read.facts, read.cut, set, account);
    if (verdict.kind === 'released') return refuse('released', hold.id, verdict.n, `operation ${verdict.n}, ${verdict.txHash}, ends the hold; the maker resumes at its next pass`);
    if (verdict.branch !== 'runAgain' || operation.kind !== 'recorded') return refuse('operationOpen', hold.id, verdict.n, `${verdict.branch}: ${verdict.reason}`);
    n = operation.n + 1;
  }

  await pause('beforeClaim');
  const claimed = claim(stateDir, { holdId: hold.id, n, account: getAddress(account), chainId: set.chainId, matching: getAddress(set.matching) });
  if (claimed.kind === 'taken') return refuse('claimTaken', hold.id, n, `operation ${n} of hold ${hold.id} is claimed by another run`);
  if (claimed.kind === 'failed') return refuse('claimFailed', hold.id, n, `${claimed.detail} (${claimed.code ?? 'no code'})`);
  await pause('afterClaim');
  const again = loadState(stateDir);
  if (again.kind !== 'state' || again.state.hold?.id !== hold.id) return refuse('holdChanged', hold.id, n, `the hold is no longer ${hold.id}`);

  const facts = await transport.sendFacts(account);
  if (facts.kind === 'incomplete') return refuse('buildIncomplete', hold.id, n, facts.detail);
  const raw = await signer.signTransaction(buildCancelAll(set, account, facts.facts));
  if (!isHex(raw, { strict: true })) return refuse('signedNotHex', hold.id, n, 'the signer answered with text that is not hex; nothing is recorded or sent');
  const txHash = keccak256(raw);
  const recorded = record(stateDir, hold.id, n, txHash, raw);
  if (recorded.kind !== 'made') return refuse('recordFailed', hold.id, n, recorded.kind === 'taken' ? `operation ${n}'s transaction is already recorded` : `${recorded.detail} (${recorded.code ?? 'no code'})`);

  await pause('beforeBroadcast');
  const sent = await transport.broadcast(raw);
  return { kind: 'sent', holdId: hold.id, n, txHash, broadcast: sent.kind, detail: sent.kind === 'accepted' ? null : sent.detail };
}
