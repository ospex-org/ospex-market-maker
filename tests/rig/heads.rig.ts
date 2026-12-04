// The heads and the walk against the courier's chain rig, through the production transport. F comes from the node's
// `finalized` tag only; the walk joins H and F only by hash. Every expected header is a raw read of the rig's node.

import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readHeads, readLatestNumber, walk, type BlockRef } from '../../src/chain/index.js';
import { startRig, type Rig } from './courier.js';
import { nodeFor, rawHeader } from './chain.js';
import { startProxy, type Proxy, type RpcCall } from './proxy.js';

let rig: Rig;
let proxy: Proxy;

beforeAll(async () => {
  rig = await startRig();
  // Enough blocks for walks of some length.
  await rig.mine(12);
  proxy = await startProxy(rig.url);
});
afterAll(async () => {
  await proxy?.close();
  await rig?.close();
});

const viaProxy = () => nodeFor(proxy.url);
const isFinalized = (c: RpcCall) => c.method === 'eth_getBlockByNumber' && c.params[0] === 'finalized';

describe('readHeads', () => {
  it('finalized answered: H the latest header and F the finalized one, each as the node gives it', async () => {
    const a = await readHeads(nodeFor(rig.url));
    const latest = await rawHeader(rig, 'latest');
    const finalized = await rawHeader(rig, 'finalized');
    expect(a).toEqual({ kind: 'heads', H: latest, F: finalized });
  });

  it('finalized three blocks behind the latest, as a chain whose final block lags its head: H the latest header and F the earlier one, each its own', async () => {
    const latest = await rawHeader(rig, 'latest');
    const earlier = (await rig.rpc('eth_getBlockByNumber', [`0x${(latest.number - 3n).toString(16)}`, false])) as Record<string, unknown>;
    proxy.rules = { intercept: (c) => (isFinalized(c) ? { result: earlier } : undefined) };
    const a = await readHeads(viaProxy());
    proxy.rules = {};
    // The control: the two are apart, by number and by hash.
    const F = await rawHeader(rig, latest.number - 3n);
    expect(F.hash).not.toBe(latest.hash);
    expect(a).toEqual({ kind: 'heads', H: latest, F });
  });

  it('finalized refused by the node: F is null, never the latest block; H as the node gives it', async () => {
    proxy.rules = { intercept: (c) => (isFinalized(c) ? { error: { code: -32000, message: 'made-up refusal' } } : undefined) };
    const a = await readHeads(viaProxy());
    proxy.rules = {};
    expect(a).toEqual({ kind: 'heads', H: await rawHeader(rig, 'latest'), F: null });
  });

  it('finalized answered with no block, or with a malformed header: F is null', async () => {
    proxy.rules = { intercept: (c) => (isFinalized(c) ? { result: null } : undefined) };
    const none = await readHeads(viaProxy());
    proxy.rules = { rewrite: (c, a) => (isFinalized(c) ? { ...a, result: { ...(a.result as object), hash: '0x1234' } } : a) };
    const malformed = await readHeads(viaProxy());
    proxy.rules = {};
    expect(none).toMatchObject({ kind: 'heads', F: null });
    expect(malformed).toMatchObject({ kind: 'heads', F: null });
  });

  it('latest refused: incomplete, never heads', async () => {
    proxy.rules = { intercept: (c) => (c.method === 'eth_getBlockByNumber' && c.params[0] === 'latest' ? { error: { code: -32000, message: 'made-up refusal' } } : undefined) };
    const a = await readHeads(viaProxy());
    proxy.rules = {};
    expect(a.kind).toBe('incomplete');
  });

  it('the probe pair: the headers with their keys in another order give the same heads; a field renamed gives no H', async () => {
    proxy.rules = { reorderKeys: true };
    const reordered = await readHeads(viaProxy());
    proxy.rules = {
      rewrite: (c, a) => {
        if (c.method !== 'eth_getBlockByNumber' || c.params[0] !== 'latest') return a;
        const { timestamp, ...rest } = a.result as Record<string, unknown>;
        return { ...a, result: { ...rest, timeStamp: timestamp } };
      },
    };
    const renamed = await readHeads(viaProxy());
    proxy.rules = {};
    expect(reordered).toEqual({ kind: 'heads', H: await rawHeader(rig, 'latest'), F: await rawHeader(rig, 'finalized') });
    expect(renamed.kind).toBe('incomplete');
  });

  it('readLatestNumber: the latest number, and null when the node refuses', async () => {
    expect(await readLatestNumber(nodeFor(rig.url))).toBe((await rawHeader(rig, 'latest')).number);
    proxy.rules = { intercept: (c) => (c.method === 'eth_blockNumber' ? { error: { code: -32000, message: 'made-up refusal' } } : undefined) };
    const refused = await readLatestNumber(viaProxy());
    proxy.rules = {};
    expect(refused).toBeNull();
  });
});

describe('walk', () => {
  it('F below H on H\'s chain: joined, finalTip F, every header between read by its hash', async () => {
    const H = await rawHeader(rig, 'latest');
    const F = await rawHeader(rig, H.number - 5n);
    proxy.forwarded = [];
    const a = await walk(viaProxy(), H, F);
    expect(a.kind).toBe('joined');
    if (a.kind !== 'joined') return;
    expect(a.finalTip).toEqual(F);
    expect(a.headers.map((h) => h.number)).toEqual([0n, 1n, 2n, 3n, 4n, 5n].map((d) => H.number - d));
    // One request a link, each by the hash its child names: five parents, five dependent rounds.
    expect(proxy.forwarded.map((c) => [c.method, c.params[0]])).toEqual(
      await Promise.all([1n, 2n, 3n, 4n, 5n].map(async (d) => ['eth_getBlockByHash', (await rawHeader(rig, H.number - d)).hash])),
    );
  });

  it('F above H on H\'s chain: joined, finalTip H', async () => {
    const F = await rawHeader(rig, 'latest');
    const H = await rawHeader(rig, F.number - 4n);
    const a = await walk(viaProxy(), H, F);
    expect(a).toMatchObject({ kind: 'joined', finalTip: H });
  });

  it('F at H: joined with no read, finalTip H', async () => {
    const H = await rawHeader(rig, 'latest');
    proxy.forwarded = [];
    const a = await walk(viaProxy(), H, H);
    expect(a).toMatchObject({ kind: 'joined', finalTip: H });
    expect(proxy.forwarded).toEqual([]);
  });

  it('headers already verified are used, not read again', async () => {
    const H = await rawHeader(rig, 'latest');
    const F = await rawHeader(rig, H.number - 6n);
    const first = await walk(viaProxy(), H, F);
    if (first.kind !== 'joined') throw new Error('the first walk did not join');
    proxy.forwarded = [];
    const again = await walk(viaProxy(), H, F, first.headers);
    expect(again).toMatchObject({ kind: 'joined', finalTip: F });
    expect(proxy.forwarded).toEqual([]);
  });

  it('H read, the chain reorganised, F read on the new branch above H\'s number: apart, never joined', async () => {
    const snap = (await rig.rpc('evm_snapshot', [])) as string;
    await rig.mine(1);
    const H = await rawHeader(rig, 'latest');
    await rig.rpc('evm_revert', [snap]);
    await rig.increaseTime(9n); // another block at H's number, at another time
    await rig.mine(1);
    const F = await rawHeader(rig, 'latest');
    const sibling = await rawHeader(rig, H.number);
    expect(F.number).toBe(H.number + 1n);
    expect(sibling.hash).not.toBe(H.hash);
    const a = await walk(viaProxy(), H, F);
    expect(a).toEqual({ kind: 'apart', at: H.number, found: sibling });
  });

  describe('a bad link', () => {
    // Block X's header is served by its own hash, as asked, with its parent hash rewritten to X's grandparent's: the
    // transport's identity check passes (the header carries the hash asked for), and only the walk's link check can
    // see that the parent it names is two below it.
    it('a header naming a parent that is not its parent: incomplete, the inconsistent link named; the same walk unaltered joins', async () => {
      const H = await rawHeader(rig, 'latest');
      const F = await rawHeader(rig, H.number - 6n);
      const X = await rawHeader(rig, H.number - 2n);
      const grandparent = await rawHeader(rig, H.number - 4n);
      const control = await walk(viaProxy(), H, F);
      proxy.rules = {
        rewrite: (c, a) =>
          c.method === 'eth_getBlockByHash' && c.params[0] === X.hash ? { ...a, result: { ...(a.result as object), parentHash: grandparent.hash } } : a,
      };
      const a = await walk(viaProxy(), H, F);
      proxy.rules = {};
      expect(control).toMatchObject({ kind: 'joined', finalTip: F });
      expect(a).toEqual({
        kind: 'incomplete',
        detail: `inconsistent link: block ${X.number} (${X.hash}) names parent ${grandparent.hash}, and that header is number ${grandparent.number}, hash ${grandparent.hash}, parent ${grandparent.parentHash}`,
      });
    });

    it('a parent the node has no header for: incomplete, the missing header named', async () => {
      const H = await rawHeader(rig, 'latest');
      const F = await rawHeader(rig, H.number - 3n);
      const parent = await rawHeader(rig, H.number - 1n);
      proxy.rules = { intercept: (c) => (c.method === 'eth_getBlockByHash' && c.params[0] === parent.hash ? { result: null } : undefined) };
      const a = await walk(viaProxy(), H, F);
      proxy.rules = {};
      expect(a).toEqual({ kind: 'incomplete', detail: `missing header: the node has no header ${parent.hash}, the parent of block ${H.number} (${H.hash})` });
    });

    it('a parent answered with another block\'s header: incomplete, refused by the transport\'s identity check', async () => {
      const H = await rawHeader(rig, 'latest');
      const F = await rawHeader(rig, H.number - 3n);
      const parent = await rawHeader(rig, H.number - 1n);
      const other = (await rig.rpc('eth_getBlockByNumber', [`0x${(H.number - 2n).toString(16)}`, false])) as Record<string, unknown>;
      proxy.rules = { intercept: (c) => (c.method === 'eth_getBlockByHash' && c.params[0] === parent.hash ? { result: other } : undefined) };
      const a = await walk(viaProxy(), H, F);
      proxy.rules = {};
      expect(a).toEqual({ kind: 'incomplete', detail: `eth_getBlockByHash: asked for ${parent.hash} and answered ${(other.hash as string).toLowerCase()}` });
    });

    it('the probe pair: headers with their keys in another order join; a parent header with a field renamed is incomplete', async () => {
      const H = await rawHeader(rig, 'latest');
      const F = await rawHeader(rig, H.number - 3n);
      proxy.rules = { reorderKeys: true };
      const reordered = await walk(viaProxy(), H, F);
      proxy.rules = {
        rewrite: (c, a) => {
          if (c.method !== 'eth_getBlockByHash') return a;
          const { parentHash, ...rest } = a.result as Record<string, unknown>;
          return { ...a, result: { ...rest, parent: parentHash } };
        },
      };
      const renamed = await walk(viaProxy(), H, F);
      proxy.rules = {};
      expect(reordered).toMatchObject({ kind: 'joined', finalTip: F });
      expect(renamed).toEqual({ kind: 'incomplete', detail: 'eth_getBlockByHash: the header is malformed' });
    });
  });
});

export type { BlockRef, Hex };
