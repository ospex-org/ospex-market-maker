/**
 * The account's fills and skips from the matching contract's logs, in ranges
 * of at most LOG_RANGE_BLOCKS blocks, and the hand step: one transaction of the
 * account's, its receipt, and the version its own VersionChanged log set.
 *
 * Every log is held to its emitter, the set's matching contract: a log of the
 * same shape from any other address is not evidence. One failed range makes the
 * whole answer incomplete, and the cursor does not move.
 *
 * The ranges are asked by number, so the answer is tied to H after the whole
 * scan: one more batch reads the header at H's number, which must still be H,
 * and the header at each other number a log came from, which must be that log's
 * block. Otherwise the answer is incomplete, and the cursor does not move. That
 * proves each log is on the node's chain when the check is made, and that the
 * chain holds H then. It does not prove what a range left out: a range answered
 * by a node behind H, or on a branch that is gone again by the time of the
 * check, can lack a log and show nothing of it, an empty range above all. The
 * adapter trusts the node to answer each numbered range from a chain that holds
 * H. One more read in the same batch as the ranges would not close either case:
 * a server may answer a batch's requests in any order, and nothing makes them
 * one view of the chain.
 *
 * The hand step holds each log of the receipt to the receipt: its transaction,
 * its block by hash and by number, and its place, rising through the receipt.
 */

import { decodeEventLog, encodeEventTopics, getAddress, pad, type Address, type Hex } from 'viem';
import { MATCHING_ABI } from './abi.js';
import { hash32, headerByHash, headerByNumber, hexData, quantity, run, type BlockRef } from './calls.js';
import type { ChainNode, RpcAnswer } from './node.js';
import type { BettingSet } from './set.js';

/** The most blocks one eth_getLogs range covers. */
export const LOG_RANGE_BLOCKS = 1_000n;

/** Where the next read of the logs starts: the first block not yet read. */
export interface Cursor {
  next: bigint;
}

export interface LogPlace {
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
}

export interface Fill extends LogPlace {
  orderHash: Hex;
  maker: Address;
  taker: Address;
  gameId: bigint;
  marketId: bigint;
  scorer: Address;
  lineTicks: number;
  makerPositionType: number;
  oddsTick: number;
  makerRisk: bigint;
  takerRisk: bigint;
  orderRiskAmount: bigint;
  nonce: bigint;
  expiry: bigint;
  orderMinFill: bigint;
}

export interface Skip extends LogPlace {
  orderHash: Hex;
  account: Address;
  takingOrderHash: Hex;
  reason: number;
}

export type FillsAnswer = { kind: 'fills'; matched: Fill[]; skipped: Skip[]; cursor: Cursor } | { kind: 'incomplete'; detail: string };

const [MATCHED_TOPIC] = encodeEventTopics({ abi: MATCHING_ABI, eventName: 'OrderMatched' }) as [Hex];
const [SKIPPED_TOPIC] = encodeEventTopics({ abi: MATCHING_ABI, eventName: 'OrderSkipped' }) as [Hex];
const [VERSION_TOPIC] = encodeEventTopics({ abi: MATCHING_ABI, eventName: 'VersionChanged' }) as [Hex];

interface RawLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  transactionHash: Hex;
  logIndex: number;
}

function parseLog(v: unknown): RawLog | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const l = v as Record<string, unknown>;
  if (l.removed === true) return null;
  if (typeof l.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(l.address)) return null;
  if (!Array.isArray(l.topics) || l.topics.some((t) => hash32(t) === null)) return null;
  const data = hexData(l.data);
  const blockNumber = quantity(l.blockNumber);
  const blockHash = hash32(l.blockHash);
  const transactionHash = hash32(l.transactionHash);
  const logIndex = quantity(l.logIndex);
  if (data === null || blockNumber === null || blockHash === null || transactionHash === null || logIndex === null) return null;
  return { address: getAddress(l.address), topics: (l.topics as string[]).map((t) => t.toLowerCase() as Hex), data, blockNumber, blockHash, transactionHash, logIndex: Number(logIndex) };
}

function place(l: RawLog): LogPlace {
  return { blockNumber: l.blockNumber, blockHash: l.blockHash, transactionHash: l.transactionHash, logIndex: l.logIndex };
}

/** The account's OrderMatched (as maker) and OrderSkipped logs from `from.next` through `to`, at most 1,000 blocks a range. */
export async function readFills(node: ChainNode, set: BettingSet, account: Address, from: Cursor, to: BlockRef): Promise<FillsAnswer> {
  const accountTopic = pad(getAddress(account).toLowerCase() as Hex, { size: 32 });
  const ranges: Array<[bigint, bigint]> = [];
  for (let a = from.next; a <= to.number; a += LOG_RANGE_BLOCKS) {
    const b = a + LOG_RANGE_BLOCKS - 1n < to.number ? a + LOG_RANGE_BLOCKS - 1n : to.number;
    ranges.push([a, b]);
  }
  if (ranges.length === 0) return { kind: 'fills', matched: [], skipped: [], cursor: { next: from.next } };
  const answered = await node.batch(
    ranges.map(([a, b]) => ({
      method: 'eth_getLogs',
      params: [{ address: set.matching, topics: [[MATCHED_TOPIC, SKIPPED_TOPIC], null, accountTopic], fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}` }],
    })),
  );
  if (answered.kind === 'failed') return { kind: 'incomplete', detail: answered.detail };

  const matched: Fill[] = [];
  const skipped: Skip[] = [];
  const seen = new Set<string>();
  for (const [i, answer] of answered.value.entries()) {
    const [a, b] = ranges[i] as [bigint, bigint];
    if (answer.kind === 'error') return { kind: 'incomplete', detail: `eth_getLogs ${a} to ${b}: the node refused${answer.error.code === null ? '' : ` (code ${answer.error.code})`}` };
    if (!Array.isArray(answer.result)) return { kind: 'incomplete', detail: `eth_getLogs ${a} to ${b}: the answer is not a list` };
    for (const item of answer.result) {
      const log = parseLog(item);
      if (log === null) return { kind: 'incomplete', detail: `eth_getLogs ${a} to ${b}: a log is malformed` };
      if (log.address !== getAddress(set.matching)) return { kind: 'incomplete', detail: `eth_getLogs ${a} to ${b}: a log from ${log.address}, not the matching contract` };
      if (log.blockNumber < a || log.blockNumber > b) return { kind: 'incomplete', detail: `eth_getLogs ${a} to ${b}: a log of block ${log.blockNumber}` };
      if (log.blockNumber === to.number && log.blockHash !== to.hash) return { kind: 'incomplete', detail: `a log of block ${to.number} is on ${log.blockHash}, not on H` };
      if (log.topics[2] !== accountTopic) return { kind: 'incomplete', detail: `eth_getLogs ${a} to ${b}: a log of another account` };
      const key = `${log.transactionHash}:${log.logIndex}`;
      if (seen.has(key)) return { kind: 'incomplete', detail: `eth_getLogs: log ${key} came twice` };
      seen.add(key);
      let decoded: { eventName: string; args: Record<string, unknown> };
      try {
        decoded = decodeEventLog({ abi: MATCHING_ABI, topics: log.topics as [Hex, ...Hex[]], data: log.data, strict: true }) as never;
      } catch {
        return { kind: 'incomplete', detail: `eth_getLogs: log ${key} does not decode` };
      }
      const x = decoded.args;
      if (decoded.eventName === 'OrderMatched') {
        matched.push({
          ...place(log),
          orderHash: (x.orderHash as Hex).toLowerCase() as Hex,
          maker: getAddress(x.maker as Address),
          taker: getAddress(x.taker as Address),
          gameId: x.gameId as bigint,
          marketId: x.marketId as bigint,
          scorer: getAddress(x.scorer as Address),
          lineTicks: Number(x.lineTicks),
          makerPositionType: Number(x.makerPositionType),
          oddsTick: Number(x.oddsTick),
          makerRisk: x.makerRisk as bigint,
          takerRisk: x.takerRisk as bigint,
          orderRiskAmount: x.orderRiskAmount as bigint,
          nonce: x.nonce as bigint,
          expiry: x.expiry as bigint,
          orderMinFill: x.orderMinFill as bigint,
        });
      } else if (decoded.eventName === 'OrderSkipped') {
        skipped.push({
          ...place(log),
          orderHash: (x.orderHash as Hex).toLowerCase() as Hex,
          account: getAddress(x.account as Address),
          takingOrderHash: (x.takingOrderHash as Hex).toLowerCase() as Hex,
          reason: Number(x.reason),
        });
      } else {
        return { kind: 'incomplete', detail: `eth_getLogs: log ${key} is a ${decoded.eventName}` };
      }
    }
  }

  // The scan, tied to H: the header at H's number, then the header at each other number a log came from.
  const logs: LogPlace[] = [...matched, ...skipped];
  const numbers = [...new Set(logs.map((l) => l.blockNumber))].filter((n) => n !== to.number);
  const checked = await run(node, [headerByNumber(to.number), ...numbers.map((n) => headerByNumber(n))]);
  if (checked.kind === 'failed') return { kind: 'incomplete', detail: checked.detail };
  const onChain = new Map<bigint, Hex>();
  for (const [i, d] of checked.value.entries()) {
    const n = i === 0 ? to.number : (numbers[i - 1] as bigint);
    if (d.kind === 'failed') return { kind: 'incomplete', detail: d.detail };
    if (d.kind !== 'value' || d.value === null) return { kind: 'incomplete', detail: `the node has no block ${n}` };
    onChain.set(n, (d.value as BlockRef).hash);
  }
  if (onChain.get(to.number) !== to.hash) return { kind: 'incomplete', detail: `the node's block ${to.number} is ${String(onChain.get(to.number))}, not H` };
  for (const l of logs) {
    if (l.blockHash !== onChain.get(l.blockNumber)) return { kind: 'incomplete', detail: `a log of block ${l.blockNumber} is on ${l.blockHash}, and the node's block ${l.blockNumber} is ${String(onChain.get(l.blockNumber))}` };
  }

  const order = (p: LogPlace, q: LogPlace) => (p.blockNumber === q.blockNumber ? p.logIndex - q.logIndex : p.blockNumber < q.blockNumber ? -1 : 1);
  matched.sort(order);
  skipped.sort(order);
  return { kind: 'fills', matched, skipped, cursor: { next: to.number + 1n } };
}

/** A start with no records: the same, from the block the set's entry names as its deploy block. */
export async function readColdStart(node: ChainNode, set: BettingSet, account: Address, to: BlockRef): Promise<FillsAnswer> {
  return readFills(node, set, account, { next: set.deployBlock }, to);
}

export interface StepTransaction {
  hash: Hex;
  from: Address;
  to: Address | null;
  nonce: bigint;
  input: Hex;
}

export interface StepReceipt {
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: bigint;
  status: 0 | 1;
  /** The logs the receipt holds, raw: a test or a record may want them. */
  logCount: number;
}

export type HandStepAnswer =
  | { kind: 'step'; tx: StepTransaction; receipt: StepReceipt; block: BlockRef; versionSet: bigint }
  /** The node knows the transaction and holds no receipt for it yet. */
  | { kind: 'pending'; tx: StepTransaction }
  | { kind: 'notFound' }
  | { kind: 'failed'; tx: StepTransaction; receipt: StepReceipt; block: BlockRef }
  | { kind: 'noVersionLog'; tx: StepTransaction; receipt: StepReceipt; block: BlockRef }
  | { kind: 'incomplete'; detail: string };

function parseTransaction(v: unknown): StepTransaction | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const t = v as Record<string, unknown>;
  const hash = hash32(t.hash);
  const nonce = quantity(t.nonce);
  const input = hexData(t.input);
  const from = typeof t.from === 'string' && /^0x[0-9a-fA-F]{40}$/.test(t.from) ? getAddress(t.from) : null;
  const to = t.to === null ? null : typeof t.to === 'string' && /^0x[0-9a-fA-F]{40}$/.test(t.to) ? getAddress(t.to) : undefined;
  if (hash === null || nonce === null || input === null || from === null || to === undefined) return null;
  return { hash, from, to, nonce, input };
}

function parseReceipt(v: unknown): { receipt: StepReceipt; logs: unknown[] } | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const transactionHash = hash32(r.transactionHash);
  const blockHash = hash32(r.blockHash);
  const blockNumber = quantity(r.blockNumber);
  const status = quantity(r.status);
  if (transactionHash === null || blockHash === null || blockNumber === null || (status !== 0n && status !== 1n) || !Array.isArray(r.logs)) return null;
  return { receipt: { transactionHash, blockHash, blockNumber, status: status === 1n ? 1 : 0, logCount: r.logs.length }, logs: r.logs as unknown[] };
}

/**
 * The hand step: the transaction by its hash, its receipt, the receipt's block read by its hash, and the version the
 * matching contract's own VersionChanged log for the account set in it (the last, where there are more).
 */
export async function readHandStep(node: ChainNode, set: BettingSet, account: Address, txHash: Hex): Promise<HandStepAnswer> {
  const want = txHash.toLowerCase() as Hex;
  const answered = await node.batch([
    { method: 'eth_getTransactionByHash', params: [want] },
    { method: 'eth_getTransactionReceipt', params: [want] },
  ]);
  if (answered.kind === 'failed') return { kind: 'incomplete', detail: answered.detail };
  const [txA, receiptA] = answered.value as [RpcAnswer, RpcAnswer];
  if (txA.kind === 'error') return { kind: 'incomplete', detail: 'eth_getTransactionByHash: the node refused' };
  if (receiptA.kind === 'error') return { kind: 'incomplete', detail: 'eth_getTransactionReceipt: the node refused' };
  if (txA.result === null && receiptA.result === null) return { kind: 'notFound' };
  if (txA.result === null) return { kind: 'incomplete', detail: 'the node has a receipt and no transaction' };
  const tx = parseTransaction(txA.result);
  if (tx === null || tx.hash !== want) return { kind: 'incomplete', detail: 'eth_getTransactionByHash: the transaction is malformed or another' };
  if (receiptA.result === null) return { kind: 'pending', tx };
  const parsed = parseReceipt(receiptA.result);
  if (parsed === null || parsed.receipt.transactionHash !== want) return { kind: 'incomplete', detail: 'eth_getTransactionReceipt: the receipt is malformed or another' };
  const { receipt, logs } = parsed;

  const r = await run(node, [headerByHash(receipt.blockHash)]);
  if (r.kind === 'failed') return { kind: 'incomplete', detail: r.detail };
  const d = r.value[0];
  if (d === undefined || d.kind !== 'value') return { kind: 'incomplete', detail: d?.kind === 'failed' ? d.detail : 'eth_getBlockByHash: no answer' };
  if (d.value === null) return { kind: 'incomplete', detail: `the node has no header ${receipt.blockHash}, the receipt's block` };
  const block = d.value as BlockRef;
  if (block.number !== receipt.blockNumber) return { kind: 'incomplete', detail: `the receipt's block ${receipt.blockHash} is numbered ${block.number}, and the receipt says ${receipt.blockNumber}` };

  if (receipt.status === 0) return { kind: 'failed', tx, receipt, block };
  const accountTopic = pad(getAddress(account).toLowerCase() as Hex, { size: 32 });
  let versionSet: bigint | null = null;
  let lastIndex = -1;
  for (const item of logs) {
    const log = parseLog(item);
    if (log === null) return { kind: 'incomplete', detail: 'the receipt holds a malformed log' };
    // Each log is the receipt's own: its transaction, its block by hash and by number; and the logs rise by place, so
    // the last version log is the last by its place in the block.
    if (log.transactionHash !== receipt.transactionHash) return { kind: 'incomplete', detail: `the receipt's log ${log.logIndex} is of transaction ${log.transactionHash}` };
    if (log.blockHash !== receipt.blockHash) return { kind: 'incomplete', detail: `the receipt's log ${log.logIndex} is in block ${log.blockHash}` };
    if (log.blockNumber !== receipt.blockNumber) return { kind: 'incomplete', detail: `the receipt's log ${log.logIndex} is of block ${log.blockNumber}, and the receipt says ${receipt.blockNumber}` };
    if (log.logIndex <= lastIndex) return { kind: 'incomplete', detail: `the receipt's log ${log.logIndex} comes after its log ${lastIndex}` };
    lastIndex = log.logIndex;
    if (log.address !== getAddress(set.matching) || log.topics[0] !== VERSION_TOPIC || log.topics[1] !== accountTopic) continue;
    try {
      const decoded = decodeEventLog({ abi: MATCHING_ABI, eventName: 'VersionChanged', topics: log.topics as [Hex, ...Hex[]], data: log.data, strict: true }) as { args: { next: bigint } };
      versionSet = decoded.args.next;
    } catch {
      return { kind: 'incomplete', detail: 'the matching contract\'s VersionChanged log does not decode' };
    }
  }
  if (versionSet === null) return { kind: 'noVersionLog', tx, receipt, block };
  return { kind: 'step', tx, receipt, block, versionSet };
}
