// Fills, skips and the hand step against the courier's chain rig: a real Cross sent through the relay by the test
// with the rig's sender key, a real cancelAll, a real reverted transaction. Every expected value is a literal from
// the orders the test signed, or a raw read of the rig's node.

import { encodeEventTopics, encodeFunctionData, getAddress, keccak256, toBytes, type Abi, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LOG_RANGE_BLOCKS, readColdStart, readFills, readHandStep, type BettingSet, type BlockRef } from '../../src/chain/index.js';
import { contractHash, cross, nodeFor, orders, quoteAndBet, rawCall, rawHeader, rawHeaderByHash, rawReceipt, setOf, type Orders, type Signed } from './chain.js';
import { startRig, type Rig } from './courier.js';
import { startProxy, type Proxy, type RpcCall } from './proxy.js';

let rig: Rig;
let o: Orders;
let set: BettingSet;
let proxy: Proxy;

beforeAll(async () => {
  rig = await startRig();
  o = await orders();
  set = await setOf(rig);
  proxy = await startProxy(rig.url);
});
afterAll(async () => {
  await proxy?.close();
  await rig?.close();
});

const viaProxy = () => nodeFor(proxy.url);
const topicOf = (eventName: string) => (encodeEventTopics({ abi: rig.abis.OspexMatching as Abi, eventName } as never) as Hex[])[0] as Hex;
const isLogs = (c: RpcCall) => c.method === 'eth_getLogs';

describe('readFills', () => {
  let before: BlockRef;
  let H: BlockRef;
  let fillHash: Hex;
  let quote: Signed;
  let cancelled: Signed;
  let bet: Signed;

  beforeAll(async () => {
    before = await rawHeader(rig, 'latest');
    const maker = rig.accounts.maker;
    const pair = await quoteAndBet(rig, o, maker, rig.accounts.taker);
    quote = pair.quote;
    bet = pair.bet;
    // A second quote of the maker's, cancelled on chain before the Cross: the contract skips it, reason 1.
    const T = await rig.time();
    const c = o.orderOn(rig, maker, { expiry: T + 600n, oddsTick: 200, riskAmount: 10_000n });
    cancelled = { order: c, signature: await o.sign(maker, c, 31337, rig.addresses.matching) };
    await rig.write(maker, rig.addresses.matching, rig.abis.OspexMatching as Abi, 'cancelOrder', [c]);
    fillHash = await cross(rig, bet, [cancelled, quote]);
    await rig.mine(1);
    H = await rawHeader(rig, 'latest');
  });

  it('a real fill and a real skip: each with its literal fields, its block, transaction and place in the block', async () => {
    const receipt = await rawReceipt(rig, fillHash);
    const at = BigInt(receipt.blockNumber);
    const logIndexOf = (topic: Hex) => {
      const l = (receipt.logs as Array<{ address: string; topics: string[]; logIndex: string }>).find(
        (x) => x.address.toLowerCase() === rig.addresses.matching.toLowerCase() && x.topics[0]?.toLowerCase() === topic,
      );
      if (l === undefined) throw new Error('no such log in the receipt');
      return Number(BigInt(l.logIndex));
    };
    const place = { blockNumber: at, blockHash: receipt.blockHash.toLowerCase(), transactionHash: fillHash.toLowerCase() };
    const a = await readFills(nodeFor(rig.url), set, rig.accounts.maker.address, { next: before.number + 1n }, H);
    expect(a).toEqual({
      kind: 'fills',
      matched: [
        {
          ...place,
          logIndex: logIndexOf(topicOf('OrderMatched')),
          orderHash: await contractHash(rig, quote.order, at),
          maker: getAddress(rig.accounts.maker.address),
          taker: getAddress(rig.accounts.taker.address),
          gameId: rig.gameId,
          marketId: 1n,
          scorer: getAddress(rig.addresses.moneyline),
          lineTicks: 0,
          makerPositionType: 0,
          oddsTick: 200,
          makerRisk: 10_000n,
          takerRisk: 10_000n,
          orderRiskAmount: 10_000n,
          nonce: quote.order.nonce,
          expiry: quote.order.expiry,
          orderMinFill: 0n,
        },
      ],
      skipped: [
        {
          ...place,
          logIndex: logIndexOf(topicOf('OrderSkipped')),
          orderHash: await contractHash(rig, cancelled.order, at),
          account: getAddress(rig.accounts.maker.address),
          takingOrderHash: await contractHash(rig, bet.order, at),
          reason: 1,
        },
      ],
      cursor: { next: H.number + 1n },
    });
  });

  it('the taker reads neither: it is no maker in the fill and was not skipped', async () => {
    const a = await readFills(nodeFor(rig.url), set, rig.accounts.taker.address, { next: before.number + 1n }, H);
    expect(a).toEqual({ kind: 'fills', matched: [], skipped: [], cursor: { next: H.number + 1n } });
  });

  it('the cold start, from the deploy block the entry names, finds the same fill', async () => {
    const entry = await rawCall<{ deployBlock: bigint }>(rig, rig.addresses.signpost, 'OspexSignpost', 'getEntry', [rig.bettingEntryId], H.number);
    expect(set.deployBlock).toBe(entry.deployBlock);
    proxy.forwarded = [];
    const a = await readColdStart(viaProxy(), set, rig.accounts.maker.address, H);
    expect(a.kind).toBe('fills');
    if (a.kind === 'fills') expect(a.matched.map((m) => m.transactionHash)).toEqual([fillHash.toLowerCase()]);
    const ranges = proxy.forwarded.filter(isLogs).map((c) => c.params[0] as { fromBlock: string; toBlock: string });
    expect(BigInt(ranges[0]?.fromBlock ?? '0x0')).toBe(entry.deployBlock);
  });

  describe('in ranges of at most 1,000 blocks', () => {
    let far: BlockRef;
    beforeAll(async () => {
      await rig.mine(2_500);
      far = await rawHeader(rig, 'latest');
    });

    it('the ranges join end to end from the cursor to H, none above 1,000 blocks, every one on the matching contract for the account', async () => {
      expect(LOG_RANGE_BLOCKS).toBe(1_000n);
      proxy.forwarded = [];
      const a = await readFills(viaProxy(), set, rig.accounts.maker.address, { next: before.number + 1n }, far);
      expect(a).toMatchObject({ kind: 'fills', cursor: { next: far.number + 1n } });
      if (a.kind === 'fills') expect(a.matched).toHaveLength(1);
      const filters = proxy.forwarded.filter(isLogs).map((c) => c.params[0] as { address: string; topics: unknown[]; fromBlock: string; toBlock: string });
      expect(filters.length).toBe(Math.ceil(Number(far.number - before.number) / 1000));
      let next = before.number + 1n;
      for (const f of filters) {
        const from = BigInt(f.fromBlock);
        const to = BigInt(f.toBlock);
        expect(from).toBe(next);
        expect(to - from + 1n).toBeLessThanOrEqual(1_000n);
        expect(f.address.toLowerCase()).toBe(rig.addresses.matching.toLowerCase());
        expect(f.topics).toEqual([[topicOf('OrderMatched'), topicOf('OrderSkipped')], null, `0x${'0'.repeat(24)}${rig.accounts.maker.address.slice(2).toLowerCase()}`]);
        next = to + 1n;
      }
      expect(next).toBe(far.number + 1n);
    });

    it('one range refused by the node: incomplete, that range named, the cursor not moved', async () => {
      const second = before.number + 1n + 1_000n;
      proxy.rules = {
        intercept: (c) => (isLogs(c) && BigInt((c.params[0] as { fromBlock: string }).fromBlock) === second ? { error: { code: -32005, message: 'made-up refusal' } } : undefined),
      };
      const from = { next: before.number + 1n };
      const a = await readFills(viaProxy(), set, rig.accounts.maker.address, from, far);
      proxy.rules = {};
      expect(a).toEqual({ kind: 'incomplete', detail: `eth_getLogs ${second} to ${second + 999n}: the node refused (code -32005)` });
      expect(from).toEqual({ next: before.number + 1n });
    });
  });

  it('a log from another address than the matching contract, or of another account: incomplete, never a fill', async () => {
    const rewriteLogs = (change: (l: Record<string, unknown>) => Record<string, unknown>) => {
      proxy.rules = { rewrite: (c, a) => (isLogs(c) && Array.isArray(a.result) ? { ...a, result: (a.result as Array<Record<string, unknown>>).map(change) } : a) };
    };
    rewriteLogs((l) => ({ ...l, address: rig.addresses.otherRelay }));
    const foreign = await readFills(viaProxy(), set, rig.accounts.maker.address, { next: before.number + 1n }, H);
    rewriteLogs((l) => ({ ...l, topics: (l.topics as string[]).map((t, i) => (i === 2 ? `0x${'0'.repeat(24)}${rig.accounts.stranger.address.slice(2).toLowerCase()}` : t)) }));
    const another = await readFills(viaProxy(), set, rig.accounts.maker.address, { next: before.number + 1n }, H);
    proxy.rules = {};
    expect(foreign).toMatchObject({ kind: 'incomplete' });
    if (foreign.kind === 'incomplete') expect(foreign.detail).toContain(`a log from ${getAddress(rig.addresses.otherRelay)}, not the matching contract`);
    expect(another).toMatchObject({ kind: 'incomplete' });
    if (another.kind === 'incomplete') expect(another.detail).toContain('a log of another account');
  });

  it("a log outside its range, a log of H's number on another block, and one log twice: incomplete each time, never a fill", async () => {
    const rewriteLogs = (change: (logs: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) => {
      proxy.rules = { rewrite: (c, a) => (isLogs(c) && Array.isArray(a.result) ? { ...a, result: change(a.result as Array<Record<string, unknown>>) } : a) };
    };
    const read = () => readFills(viaProxy(), set, rig.accounts.maker.address, { next: before.number + 1n }, H);
    const hex = (n: bigint) => `0x${n.toString(16)}`;
    rewriteLogs((logs) => logs.map((l) => ({ ...l, blockNumber: hex(H.number + 1n) })));
    const outside = await read();
    rewriteLogs((logs) => logs.map((l) => ({ ...l, blockNumber: hex(H.number), blockHash: before.hash })));
    const otherBlock = await read();
    let first: Record<string, unknown> = {};
    rewriteLogs((logs) => {
      first = logs[0] ?? {};
      return [...logs, first];
    });
    const twice = await read();
    // The control: the same rewrite, changing nothing, gives the fills the node gives.
    rewriteLogs((logs) => logs);
    const same = await read();
    proxy.rules = {};
    expect(outside).toEqual({ kind: 'incomplete', detail: `eth_getLogs ${before.number + 1n} to ${H.number}: a log of block ${H.number + 1n}` });
    expect(otherBlock).toEqual({ kind: 'incomplete', detail: `a log of block ${H.number} is on ${before.hash}, not on H` });
    expect(twice).toEqual({ kind: 'incomplete', detail: `eth_getLogs: log ${String(first.transactionHash)}:${BigInt(first.logIndex as string)} came twice` });
    expect(same.kind).toBe('fills');
    expect(same).toEqual(await readFills(nodeFor(rig.url), set, rig.accounts.maker.address, { next: before.number + 1n }, H));
  });

  it('the probe pair: logs with their keys in another order give the same fills; a log with a field renamed is incomplete', async () => {
    const plain = await readFills(nodeFor(rig.url), set, rig.accounts.maker.address, { next: before.number + 1n }, H);
    proxy.rules = { reorderKeys: true };
    const reordered = await readFills(viaProxy(), set, rig.accounts.maker.address, { next: before.number + 1n }, H);
    proxy.rules = {
      rewrite: (c, a) =>
        isLogs(c) && Array.isArray(a.result)
          ? {
              ...a,
              result: (a.result as Array<Record<string, unknown>>).map(({ logIndex, ...rest }) => ({ ...rest, log_index: logIndex })),
            }
          : a,
    };
    const renamed = await readFills(viaProxy(), set, rig.accounts.maker.address, { next: before.number + 1n }, H);
    proxy.rules = {};
    expect(reordered).toEqual(plain);
    expect(renamed).toMatchObject({ kind: 'incomplete' });
    if (renamed.kind === 'incomplete') expect(renamed.detail).toContain('a log is malformed');
  });
});

describe('readHandStep', () => {
  const matchingAbi = () => rig.abis.OspexMatching as Abi;

  it("the account's own cancelAll: step, the version it set equal to the raw read, its block read by its hash", async () => {
    const hash = await rig.write(rig.accounts.maker, rig.addresses.matching, matchingAbi(), 'cancelAll', [rig.accounts.maker.address]);
    const receipt = await rawReceipt(rig, hash);
    const at = BigInt(receipt.blockNumber);
    const version = await rawCall<bigint>(rig, rig.addresses.matching, 'OspexMatching', 's_version', [rig.accounts.maker.address], at);
    const before = await rawCall<bigint>(rig, rig.addresses.matching, 'OspexMatching', 's_version', [rig.accounts.maker.address], at - 1n);
    expect(version).not.toBe(before);
    const a = await readHandStep(nodeFor(rig.url), set, rig.accounts.maker.address, hash);
    expect(a).toMatchObject({
      kind: 'step',
      versionSet: version,
      block: await rawHeaderByHash(rig, receipt.blockHash),
      receipt: { transactionHash: hash.toLowerCase(), blockHash: receipt.blockHash.toLowerCase(), blockNumber: at, status: 1 },
      tx: { hash: hash.toLowerCase(), from: getAddress(rig.accounts.maker.address), to: getAddress(rig.addresses.matching) },
    });
    // The same transaction read for another account: its log is not that account's.
    expect((await readHandStep(nodeFor(rig.url), set, rig.accounts.taker.address, hash)).kind).toBe('noVersionLog');
  });

  it('a reverted transaction: failed, never step', async () => {
    const data = encodeFunctionData({ abi: matchingAbi(), functionName: 'cancelAll', args: [rig.accounts.maker.address] } as never);
    // The stranger may not cancel the maker's orders: sent with its gas given, it is mined and reverts.
    const hash = await rig.wallet(rig.accounts.stranger).sendTransaction({ to: rig.addresses.matching, data, gas: 300_000n });
    const receipt = await receiptOnceMined(hash);
    expect(receipt.status).toBe('0x0');
    const a = await readHandStep(nodeFor(rig.url), set, rig.accounts.maker.address, hash);
    expect(a).toMatchObject({ kind: 'failed', receipt: { status: 0, transactionHash: hash.toLowerCase() } });
  });

  it('a hash the node does not know: notFound', async () => {
    expect(await readHandStep(nodeFor(rig.url), set, rig.accounts.maker.address, keccak256(toBytes('made-up transaction')))).toEqual({ kind: 'notFound' });
  });

  it('a transaction sent and not yet mined: pending; once mined: step', async () => {
    await rig.rpc('evm_setAutomine', [false]);
    let hash = '0x' as Hex;
    try {
      const data = encodeFunctionData({ abi: matchingAbi(), functionName: 'cancelAll', args: [rig.accounts.taker.address] } as never);
      hash = await rig.wallet(rig.accounts.taker).sendTransaction({ to: rig.addresses.matching, data, gas: 300_000n });
      const a = await readHandStep(nodeFor(rig.url), set, rig.accounts.taker.address, hash);
      expect(a).toMatchObject({ kind: 'pending', tx: { hash: hash.toLowerCase(), from: getAddress(rig.accounts.taker.address) } });
      await rig.mine(1);
    } finally {
      await rig.rpc('evm_setAutomine', [true]);
    }
    expect((await readHandStep(nodeFor(rig.url), set, rig.accounts.taker.address, hash)).kind).toBe('step');
  });

  it('a successful transaction with no version log: noVersionLog', async () => {
    const hash = await rig.write(rig.accounts.maker, rig.addresses.coin, rig.abis.TestCoin as Abi, 'approve', [rig.addresses.positions, 1n]);
    expect(await readHandStep(nodeFor(rig.url), set, rig.accounts.maker.address, hash)).toMatchObject({ kind: 'noVersionLog', receipt: { status: 1 } });
  });

  it('a VersionChanged log from another address than the matching contract: not evidence, noVersionLog', async () => {
    const hash = await rig.write(rig.accounts.maker, rig.addresses.matching, matchingAbi(), 'cancelAll', [rig.accounts.maker.address]);
    proxy.rules = {
      rewrite: (c, a) =>
        c.method === 'eth_getTransactionReceipt' && a.result !== null
          ? { ...a, result: { ...(a.result as object), logs: ((a.result as { logs: Array<Record<string, unknown>> }).logs).map((l) => ({ ...l, address: rig.addresses.otherRelay })) } }
          : a,
    };
    const a = await readHandStep(viaProxy(), set, rig.accounts.maker.address, hash);
    proxy.rules = {};
    expect(a.kind).toBe('noVersionLog');
  });

  it("a transaction answered for another hash, a receipt with no transaction or for another transaction, and a receipt whose block the node does not have or numbers otherwise: incomplete each time", async () => {
    const hash = await rig.write(rig.accounts.maker, rig.addresses.matching, matchingAbi(), 'cancelAll', [rig.accounts.maker.address]);
    const raw = await rawReceipt(rig, hash);
    const n = BigInt(raw.blockNumber);
    const other = `0x${'ab'.repeat(32)}`;
    const rewrite = (method: string, change: (r: Record<string, unknown>) => unknown) => {
      proxy.rules = { rewrite: (c, a) => (c.method === method && a.result !== null ? { ...a, result: change(a.result as Record<string, unknown>) } : a) };
    };
    const read = () => readHandStep(viaProxy(), set, rig.accounts.maker.address, hash);
    rewrite('eth_getTransactionByHash', (t) => ({ ...t, hash: other }));
    const txOther = await read();
    rewrite('eth_getTransactionByHash', () => null);
    const noTx = await read();
    rewrite('eth_getTransactionReceipt', (r) => ({ ...r, transactionHash: other }));
    const receiptOther = await read();
    rewrite('eth_getTransactionReceipt', (r) => ({ ...r, blockHash: other }));
    const noHeader = await read();
    rewrite('eth_getTransactionReceipt', (r) => ({ ...r, blockNumber: `0x${(n + 1n).toString(16)}` }));
    const numbered = await read();
    // The control: the same rewrite, changing nothing, gives the step the node gives.
    rewrite('eth_getTransactionReceipt', (r) => r);
    const same = await read();
    proxy.rules = {};
    expect(txOther).toEqual({ kind: 'incomplete', detail: 'eth_getTransactionByHash: the transaction is malformed or another' });
    expect(noTx).toEqual({ kind: 'incomplete', detail: 'the node has a receipt and no transaction' });
    expect(receiptOther).toEqual({ kind: 'incomplete', detail: 'eth_getTransactionReceipt: the receipt is malformed or another' });
    expect(noHeader).toEqual({ kind: 'incomplete', detail: `the node has no header ${other}, the receipt's block` });
    expect(numbered).toEqual({ kind: 'incomplete', detail: `the receipt's block ${raw.blockHash} is numbered ${n}, and the receipt says ${n + 1n}` });
    expect(same.kind).toBe('step');
    expect(same).toEqual(await readHandStep(nodeFor(rig.url), set, rig.accounts.maker.address, hash));
  });

  it('the probe pair: the transaction and receipt with their keys in another order give the same step; a receipt field renamed is incomplete', async () => {
    const hash = await rig.write(rig.accounts.maker, rig.addresses.matching, matchingAbi(), 'cancelAll', [rig.accounts.maker.address]);
    const plain = await readHandStep(nodeFor(rig.url), set, rig.accounts.maker.address, hash);
    proxy.rules = { reorderKeys: true, reverse: true };
    const reordered = await readHandStep(viaProxy(), set, rig.accounts.maker.address, hash);
    proxy.rules = {
      rewrite: (c, a) => {
        if (c.method !== 'eth_getTransactionReceipt' || a.result === null) return a;
        const { blockHash, ...rest } = a.result as Record<string, unknown>;
        return { ...a, result: { ...rest, block_hash: blockHash } };
      },
    };
    const renamed = await readHandStep(viaProxy(), set, rig.accounts.maker.address, hash);
    proxy.rules = {};
    expect(plain.kind).toBe('step');
    expect(reordered).toEqual(plain);
    expect(renamed).toEqual({ kind: 'incomplete', detail: 'eth_getTransactionReceipt: the receipt is malformed or another' });
  });
});

/**
 * The wallet's send can return before the node has the transaction's receipt: read the receipt until it is there, at
 * most 200 reads 10 ms apart, then fail naming the hash.
 */
async function receiptOnceMined(hash: Hex): Promise<Awaited<ReturnType<typeof rawReceipt>>> {
  for (let i = 0; i < 200; i++) {
    const receipt = (await rawReceipt(rig, hash)) as Awaited<ReturnType<typeof rawReceipt>> | null;
    if (receipt !== null) return receipt;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no receipt for ${hash} after 200 reads`);
}
