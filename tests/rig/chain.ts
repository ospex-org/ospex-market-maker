// What the chain's rig tests share: raw reads of the rig's node that none of the code under test touches
// (headers by tag, number or hash; view calls decoded with the compiled artifacts' ABIs), the betting set written
// from the rig's own addresses, and the courier checkout's order helpers for a real Cross.

import { decodeFunctionResult, encodeFunctionData, getAddress, type Abi, type Address, type Hex } from 'viem';

import { ChainNode, type BettingSet, type BlockRef } from '../../src/chain/index.js';
import { Url } from '../../src/settings/index.js';
import { courierModule, type Rig, type RigAccount, type RigOrder } from './courier.js';

export function nodeFor(url: string): ChainNode {
  return new ChainNode({ url: new Url(url), timeoutMs: 20_000, batchSize: 100 });
}

interface RawBlock {
  number: string;
  hash: string;
  parentHash: string;
  timestamp: string;
}

function toRef(b: RawBlock): BlockRef {
  return { number: BigInt(b.number), hash: b.hash.toLowerCase() as Hex, parentHash: b.parentHash.toLowerCase() as Hex, timestamp: BigInt(b.timestamp) };
}

/** A header read raw, by tag or number. */
export async function rawHeader(rig: Rig, at: 'latest' | 'finalized' | bigint): Promise<BlockRef> {
  const b = (await rig.rpc('eth_getBlockByNumber', [typeof at === 'bigint' ? `0x${at.toString(16)}` : at, false])) as RawBlock | null;
  if (b === null) throw new Error(`the rig has no block ${String(at)}`);
  return toRef(b);
}

export async function rawHeaderByHash(rig: Rig, hash: Hex): Promise<BlockRef | null> {
  const b = (await rig.rpc('eth_getBlockByHash', [hash, false])) as RawBlock | null;
  return b === null ? null : toRef(b);
}

/** A view call read raw at a block number, decoded with the compiled artifact's ABI. */
export async function rawCall<T>(rig: Rig, to: Address, artifact: string, functionName: string, args: readonly unknown[], block: bigint): Promise<T> {
  const abi = rig.abis[artifact] as Abi;
  const data = encodeFunctionData({ abi, functionName, args } as never);
  const out = (await rig.rpc('eth_call', [{ to, data }, `0x${block.toString(16)}`])) as Hex;
  return decodeFunctionResult({ abi, functionName, data: out } as never) as T;
}

/** The betting set as the rig deployed it, every address the rig's own; the deploy block and commit read raw. */
export async function setOf(rig: Rig): Promise<BettingSet> {
  const head = await rawHeader(rig, 'latest');
  const entry = await rawCall<{ deployBlock: bigint; commit: Hex }>(rig, rig.addresses.signpost, 'OspexSignpost', 'getEntry', [rig.bettingEntryId], head.number);
  const a = rig.addresses;
  return {
    entry: rig.bettingEntryId,
    status: 'building',
    chainId: 31337,
    core: getAddress(a.core),
    markets: getAddress(a.markets),
    positions: getAddress(a.positions),
    matching: getAddress(a.matching),
    moneyline: getAddress(a.moneyline),
    spread: getAddress(a.spread),
    total: getAddress(a.total),
    relay: getAddress(a.relay),
    coin: getAddress(a.coin),
    coinDecimals: 6,
    games: getAddress(a.games),
    timelock: getAddress(a.timelock),
    sender: getAddress(rig.accounts.sender.address),
    commit: entry.commit.toLowerCase() as Hex,
    deployBlock: entry.deployBlock,
    readAt: head,
  };
}

export interface Orders {
  sign(who: RigAccount, order: RigOrder, chainId: number, matching: Address): Promise<Hex>;
  orderOn(rig: Rig, who: RigAccount, fields: Partial<RigOrder> & { expiry: bigint }): RigOrder;
  nonceOf(version: bigint, grantNumber: number, orderNumber: bigint): bigint;
}

export function orders(): Promise<Orders> {
  return courierModule<Orders>('tests/support/orders.ts');
}

export interface Signed {
  order: RigOrder;
  signature: Hex;
}

/** One Cross through the rig's relay, sent by the test with the relay's sender key. Returns its transaction hash. */
export async function cross(rig: Rig, taking: Signed, resting: Signed[]): Promise<Hex> {
  return rig.write(rig.accounts.sender, rig.addresses.relay, rig.abis.OspexCourierRelay as Abi, 'cross', [taking, resting]);
}

/** A quote by `maker` and a bet by `taker` that cross whole on the rig's game: both 10,000 units at tick 200. */
export async function quoteAndBet(rig: Rig, o: Orders, maker: RigAccount, taker: RigAccount, fields: Partial<RigOrder> = {}): Promise<{ quote: Signed; bet: Signed }> {
  const T = await rig.time();
  const quote = o.orderOn(rig, maker, { expiry: T + 600n, oddsTick: 200, riskAmount: 10_000n, ...fields });
  const bet: RigOrder = { ...o.orderOn(rig, taker, { expiry: T + 20n, oddsTick: 200, riskAmount: 10_000n, ...fields }), positionType: 1 };
  return {
    quote: { order: quote, signature: await o.sign(maker, quote, 31337, rig.addresses.matching) },
    bet: { order: bet, signature: await o.sign(taker, bet, 31337, rig.addresses.matching) },
  };
}

export interface RawReceipt {
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: string;
  status: string;
  logs: Array<{ address: string; topics: string[]; logIndex: string }>;
}

export async function rawReceipt(rig: Rig, hash: Hex): Promise<RawReceipt> {
  return (await rig.rpc('eth_getTransactionReceipt', [hash])) as RawReceipt;
}

/** The most reads `receiptOnceMined` makes of one receipt. */
const RECEIPT_READS = 200;
/** The wait between two of those reads, in milliseconds. */
const RECEIPT_READ_GAP_MS = 10;

/**
 * A sent transaction's receipt, once the node has mined it. A send can be answered before the node has the
 * transaction's receipt: read it until it is there, at most `RECEIPT_READS` reads `RECEIPT_READ_GAP_MS` apart, then fail
 * naming the hash.
 */
export async function receiptOnceMined(rig: Rig, hash: Hex): Promise<RawReceipt> {
  for (let i = 0; i < RECEIPT_READS; i++) {
    const receipt = (await rig.rpc('eth_getTransactionReceipt', [hash])) as RawReceipt | null;
    if (receipt !== null) return receipt;
    await new Promise((resolve) => setTimeout(resolve, RECEIPT_READ_GAP_MS));
  }
  throw new Error(`no receipt for ${hash} after ${RECEIPT_READS} reads`);
}

/** The contract's own hash of an order, read raw. */
export async function contractHash(rig: Rig, order: RigOrder, block: bigint): Promise<Hex> {
  return ((await rawCall<Hex>(rig, rig.addresses.matching, 'OspexMatching', 'getOrderHash', [order], block)) as string).toLowerCase() as Hex;
}
