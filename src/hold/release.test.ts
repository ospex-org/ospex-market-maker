import { getAddress, keccak256, toBytes, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import type { BettingSet, BlockRef, HandStepAnswer, StepReceipt, StepTransaction } from '../chain/index.js';
import { OPERATION_FORMAT, type OperationRead } from './journal.js';
import { cancelAllInput } from '../hand/build.js';
import { judgeHold, type Finality, type HandStepFacts, type HoldCut } from './release.js';

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const hashOf = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const ACCOUNT = addr(0xa1);
const OTHER = addr(0xa2);
const MATCHING = addr(4);
const SET: BettingSet = {
  entry: 2n,
  status: 'live',
  chainId: 137,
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
const B: Hex = `0x${'b'.repeat(64)}`;
const C: Hex = `0x${'c'.repeat(64)}`;
const V = 0x10000000000000002n;

const RECORDED: OperationRead = { kind: 'recorded', n: 1, claim: { format: OPERATION_FORMAT, holdId: HOLD, n: 1, account: ACCOUNT, chainId: 137, matching: MATCHING }, txHash: B };
const TX: StepTransaction = { hash: B, from: ACCOUNT, to: MATCHING, nonce: 7n, input: cancelAllInput(ACCOUNT) };
const BLOCK: BlockRef = { number: 500n, hash: hashOf(500n), parentHash: hashOf(499n), timestamp: 1_796_175_000n };
const RECEIPT: StepReceipt = { transactionHash: B, blockHash: BLOCK.hash, blockNumber: BLOCK.number, status: 1, logCount: 2 };
const STEP: Extract<HandStepAnswer, { kind: 'step' }> = { kind: 'step', tx: TX, receipt: RECEIPT, block: BLOCK, versionSet: V };
const CUT: HoldCut = { H: { ...BLOCK, number: 510n, hash: hashOf(510n) }, finalTip: { ...BLOCK, number: 505n, hash: hashOf(505n) }, versionAtH: V, versionAtFinalTip: V };
const FINAL: Finality = { kind: 'final' };

const facts = (answer: HandStepAnswer, finality: Finality | null = FINAL): HandStepFacts => ({ txHash: B, answer, finality });
const judge = (operation: OperationRead, f: HandStepFacts | null, cut: HoldCut = CUT) => judgeHold(HOLD, operation, f, cut, SET, ACCOUNT);

describe('the hold\'s release', () => {
  it('is released by the whole joined proof: its own recorded cancel, bound, successful, final within the cut, at the version it set', () => {
    expect(judge(RECORDED, facts(STEP))).toEqual({ kind: 'released', n: 1, txHash: B, block: { number: 500n, hash: BLOCK.hash }, versionSet: V });
  });

  it('builds the exact call cancelAll(account), selector and argument', () => {
    const selector = keccak256(toBytes('cancelAll(address)')).slice(0, 10);
    expect(cancelAllInput(ACCOUNT)).toBe(`${selector}${ACCOUNT.slice(2).toLowerCase().padStart(64, '0')}`);
  });

  const cases: Array<[string, OperationRead, HandStepFacts | null, HoldCut, string, RegExp]> = [
    ['no operation yet', { kind: 'none' }, null, CUT, 'noOperation', /no operation yet; the hand step is ospex-mm v3 cancel-held/],
    ['a journal that does not read back', { kind: 'unreadable', detail: 'x.1.claim has an unknown key "chainID"' }, null, CUT, 'reconcile', /the operation journal: /],
    ['a claim with no transaction recorded', { kind: 'claimed', n: 1, claim: RECORDED.claim }, null, CUT, 'reconcile', /claimed with no transaction recorded/],
    ['an operation of another hold', { ...RECORDED, claim: { ...RECORDED.claim, holdId: 'cd'.repeat(16) } }, facts(STEP), CUT, 'reconcile', /bound to hold cdcd/],
    ['an operation for another account', { ...RECORDED, claim: { ...RECORDED.claim, account: OTHER } }, facts(STEP), CUT, 'reconcile', /for the account/],
    ['an operation for another chain', { ...RECORDED, claim: { ...RECORDED.claim, chainId: 1 } }, facts(STEP), CUT, 'reconcile', /for chain 1, not 137/],
    ['an operation for another matching contract', { ...RECORDED, claim: { ...RECORDED.claim, matching: OTHER } }, facts(STEP), CUT, 'reconcile', /for the matching contract/],
    ['facts not read at this cut', RECORDED, null, CUT, 'notResolved', /was not read at this cut/],
    ['a read that did not finish', RECORDED, facts({ kind: 'incomplete', detail: 'the node refused' }, null), CUT, 'notResolved', /the node refused/],
    ['a hash not found', RECORDED, facts({ kind: 'notFound' }, null), CUT, 'notResolved', /is not found/],
    ['pending, bound', RECORDED, facts({ kind: 'pending', tx: TX }, null), CUT, 'notResolved', /is pending/],
    ['pending, from another account', RECORDED, facts({ kind: 'pending', tx: { ...TX, from: OTHER } }, null), CUT, 'reconcile', /sent from/],
    ['pending, another call', RECORDED, facts({ kind: 'pending', tx: { ...TX, input: '0x12345678' } }, null), CUT, 'reconcile', /call is not cancelAll/],
    ['pending, cancelAll of another account', RECORDED, facts({ kind: 'pending', tx: { ...TX, input: cancelAllInput(OTHER) } }, null), CUT, 'reconcile', /call is not cancelAll/],
    ['pending, to another contract', RECORDED, facts({ kind: 'pending', tx: { ...TX, to: OTHER } }, null), CUT, 'reconcile', /not the matching contract/],
    ['historical C offered for B', RECORDED, facts({ ...STEP, tx: { ...TX, hash: C } }), CUT, 'reconcile', /the transaction read is 0xcccc/],
    ['reverted, final', RECORDED, facts({ kind: 'failed', tx: TX, receipt: { ...RECEIPT, status: 0 }, block: BLOCK }), CUT, 'runAgain', /reverted in final block 500/],
    ['reverted, not yet final', RECORDED, facts({ kind: 'failed', tx: TX, receipt: { ...RECEIPT, status: 0 }, block: BLOCK }, { kind: 'notFinal' }), CUT, 'notResolved', /above the final tip/],
    ['reverted, from another account', RECORDED, facts({ kind: 'failed', tx: { ...TX, from: OTHER }, receipt: { ...RECEIPT, status: 0 }, block: BLOCK }), CUT, 'reconcile', /sent from/],
    ['success with no version log', RECORDED, facts({ kind: 'noVersionLog', tx: TX, receipt: RECEIPT, block: BLOCK }), CUT, 'reconcile', /no VersionChanged/],
    ['success above the final tip', RECORDED, facts(STEP, { kind: 'notFinal' }), CUT, 'notResolved', /above the final tip/],
    ['success off F\'s chain', RECORDED, facts(STEP, { kind: 'offChain' }), CUT, 'notResolved', /is not on F's chain/],
    ['success, its walk unfinished', RECORDED, facts(STEP, { kind: 'unread', detail: 'missing header' }), CUT, 'notResolved', /the walk to the receipt's block 500: missing header/],
    ['success, its block not judged', RECORDED, facts(STEP, null), CUT, 'notResolved', /was not judged/],
    ['success, the version at H not final', RECORDED, facts(STEP), { ...CUT, versionAtH: V + 9n }, 'notResolved', /is not the final/],
    ['success, the version at the cut another', RECORDED, facts(STEP), { ...CUT, versionAtH: V + 9n, versionAtFinalTip: V + 9n }, 'runAgain', /not 18446744073709551618, the one/],
  ];

  it.each(cases)('stays held on %s', (_name, operation, f, cut, branch, reason) => {
    const verdict = judge(operation, f, cut);
    expect(verdict.kind).toBe('held');
    if (verdict.kind !== 'held') return;
    expect(verdict.branch).toBe(branch);
    expect(verdict.reason).toMatch(reason);
  });
});
