import { encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem';

import type { BettingSet, BlockRef, HandStepAnswer, StepTransaction } from '../chain/index.js';
import type { OperationRead } from './journal.js';

/** The one call a hold's operation makes: `cancelAll` of the held account, to the matching contract. */
export const CANCEL_ALL_ABI = parseAbi(['function cancelAll(address account)']);

/** The command that ends a hold, as the reports name it. */
export const HAND_STEP = 'ospex-mm v3 cancel-held';

/** Where the operation's receipt block stands against F's chain at the cut: at or below the final tip and on it, above it, or off it. */
export type Finality = { kind: 'final' } | { kind: 'notFinal' } | { kind: 'offChain' } | { kind: 'unread'; detail: string };

/**
 * The hand step's facts at one cut, as the read phase returns them: M3's answer for the recorded hash, and, where the
 * answer names a block, where that block stands. This is where the maker takes in what the node says of the operation.
 */
export interface HandStepFacts {
  txHash: Hex;
  answer: HandStepAnswer;
  finality: Finality | null;
}

/** The cut the release is judged at: H, the final tip, and the account's version at each. */
export interface HoldCut {
  H: BlockRef;
  finalTip: BlockRef;
  versionAtH: bigint;
  versionAtFinalTip: bigint;
}

/**
 * Why a hold stays: no operation yet; an operation not yet resolved (pending, not found, not final, or a read that did
 * not finish); one resolved final that did not end the hold, so the hand step may run again; or evidence that does not
 * bind or contradicts itself, which needs reconciliation and permits no second operation.
 */
export type HoldBranch = 'noOperation' | 'notResolved' | 'runAgain' | 'reconcile';

export type HoldVerdict =
  | { kind: 'released'; n: number; txHash: Hex; block: { number: bigint; hash: Hex }; versionSet: bigint }
  | { kind: 'held'; branch: HoldBranch; n: number | null; reason: string };

/** The exact input of `cancelAll(account)`. */
export function cancelAllInput(account: Address): Hex {
  return encodeFunctionData({ abi: CANCEL_ALL_ABI, functionName: 'cancelAll', args: [getAddress(account)] });
}

/** Why a transaction is not this operation's call, or null where it is: its hash, its sender, its target and its input. */
export function transactionUnbound(tx: StepTransaction, txHash: Hex, set: BettingSet, account: Address): string | null {
  if (tx.hash.toLowerCase() !== txHash.toLowerCase()) return `the transaction read is ${tx.hash}, not the operation's ${txHash}`;
  if (getAddress(tx.from) !== getAddress(account)) return `the transaction is sent from ${tx.from}, not the account ${account}`;
  if (tx.to === null || getAddress(tx.to) !== getAddress(set.matching)) return `the transaction is sent to ${tx.to ?? 'no contract'}, not the matching contract ${set.matching}`;
  if (tx.input.toLowerCase() !== cancelAllInput(account).toLowerCase()) return `the transaction's call is not cancelAll(${account})`;
  return null;
}

/** Why a claim is not bound to this hold, account, chain and matching contract, or null where it is. */
function claimUnbound(operation: Extract<OperationRead, { kind: 'claimed' | 'recorded' }>, holdId: string, set: BettingSet, account: Address): string | null {
  const c = operation.claim;
  if (c.holdId !== holdId) return `operation ${operation.n} is bound to hold ${c.holdId}, not ${holdId}`;
  if (getAddress(c.account) !== getAddress(account)) return `operation ${operation.n} is for the account ${c.account}, not ${account}`;
  if (c.chainId !== set.chainId) return `operation ${operation.n} is for chain ${c.chainId}, not ${set.chainId}`;
  if (getAddress(c.matching) !== getAddress(set.matching)) return `operation ${operation.n} is for the matching contract ${c.matching}, not ${set.matching}`;
  return null;
}

/** Why a block is not yet a final block of this cut, or null where it is. */
function notFinal(finality: Finality | null, block: BlockRef): string | null {
  if (finality === null) return `the receipt's block ${block.number} was not judged against F's chain`;
  if (finality.kind === 'unread') return `the walk to the receipt's block ${block.number}: ${finality.detail}`;
  if (finality.kind === 'notFinal') return `the receipt's block ${block.number} is above the final tip`;
  if (finality.kind === 'offChain') return `the receipt's block ${block.number} (${block.hash}) is not on F's chain`;
  return null;
}

/**
 * Judges a hold at one cut, from its current operation in the journal and the hand step's facts read at that cut. Every
 * answer M3 gives maps to a held branch unless the whole joined proof holds: the operation is this hold's, for this
 * account, chain and matching contract; the transaction read is the recorded hash, sent from the account to the
 * matching contract with exactly `cancelAll(account)`; its receipt succeeded with the matching contract's own
 * VersionChanged for the account; the receipt's block is on F's chain at or below the final tip, which is at or below
 * H, so H's cut holds it; and the version is final at the cut and is the operation's next version. A transaction's
 * binding is checked before it is called merely pending.
 */
export function judgeHold(holdId: string, operation: OperationRead, facts: HandStepFacts | null, cut: HoldCut, set: BettingSet, account: Address): HoldVerdict {
  const held = (branch: HoldBranch, n: number | null, reason: string): HoldVerdict => ({ kind: 'held', branch, n, reason });
  if (operation.kind === 'none') return held('noOperation', null, `no operation yet; the hand step is ${HAND_STEP}`);
  if (operation.kind === 'unreadable') return held('reconcile', null, `the operation journal: ${operation.detail}`);
  const n = operation.n;
  const claim = claimUnbound(operation, holdId, set, account);
  if (claim !== null) return held('reconcile', n, claim);
  if (operation.kind === 'claimed') return held('reconcile', n, `operation ${n} is claimed with no transaction recorded`);
  if (facts === null || facts.txHash.toLowerCase() !== operation.txHash.toLowerCase()) return held('notResolved', n, `operation ${n}'s transaction ${operation.txHash} was not read at this cut`);
  const a = facts.answer;
  if (a.kind === 'incomplete') return held('notResolved', n, `the read of ${operation.txHash}: ${a.detail}`);
  if (a.kind === 'notFound') return held('notResolved', n, `${operation.txHash} is not found`);
  const unbound = transactionUnbound(a.tx, operation.txHash, set, account);
  if (unbound !== null) return held('reconcile', n, unbound);
  if (a.kind === 'pending') return held('notResolved', n, `${operation.txHash} is pending`);
  if (a.kind === 'noVersionLog') return held('reconcile', n, `${operation.txHash} succeeded in block ${a.block.number} with no VersionChanged from the matching contract for the account`);
  const waiting = notFinal(facts.finality, a.block);
  if (waiting !== null) return held('notResolved', n, waiting);
  if (a.kind === 'failed') return held('runAgain', n, `${operation.txHash} reverted in final block ${a.block.number}`);
  if (cut.versionAtH !== cut.versionAtFinalTip) return held('notResolved', n, `the version at H, ${cut.versionAtH}, is not the final ${cut.versionAtFinalTip}`);
  if (cut.versionAtFinalTip !== a.versionSet) return held('runAgain', n, `the version at the cut is ${cut.versionAtFinalTip}, not ${a.versionSet}, the one ${operation.txHash} set`);
  return { kind: 'released', n, txHash: operation.txHash, block: { number: a.block.number, hash: a.block.hash }, versionSet: a.versionSet };
}
