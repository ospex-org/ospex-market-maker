// The walk against a scripted node (simulated: made-up headers served through the real transport), for the shapes a
// local chain cannot hold at the moment of a read: two sibling blocks of one parent, H on one and F on the other.

import { keccak256, toBytes, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { Url } from '../settings/index.js';
import type { BlockRef } from './calls.js';
import { walk } from './heads.js';
import { ChainNode } from './node.js';

const h = (label: string): Hex => keccak256(toBytes(label));

// G at 100; branch A: A1 at 101, A2 at 102; branch B: B1 at 101. A1 and B1 are siblings, both children of G.
const G: BlockRef = { number: 100n, hash: h('G'), parentHash: h('before G'), timestamp: 1_000n };
const A1: BlockRef = { number: 101n, hash: h('A1'), parentHash: G.hash, timestamp: 1_002n };
const A2: BlockRef = { number: 102n, hash: h('A2'), parentHash: A1.hash, timestamp: 1_004n };
const B1: BlockRef = { number: 101n, hash: h('B1'), parentHash: G.hash, timestamp: 1_003n };

type Shape = 'plain' | 'reordered' | 'renamed';

function wire(b: BlockRef, shape: Shape): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    number: `0x${b.number.toString(16)}`,
    hash: b.hash,
    parentHash: b.parentHash,
    timestamp: `0x${b.timestamp.toString(16)}`,
    miner: '0x0000000000000000000000000000000000000000',
  };
  if (shape === 'reordered') return Object.fromEntries(Object.entries(fields).reverse());
  if (shape === 'renamed') {
    const { parentHash, ...rest } = fields;
    return { ...rest, parent_hash: parentHash };
  }
  return fields;
}

/** A scripted node: it answers eth_getBlockByHash from the headers above, and counts the requests. */
function scripted(shape: Shape = 'plain'): { node: ChainNode; asked: Hex[] } {
  const known = new Map([G, A1, A2, B1].map((b) => [b.hash, b]));
  const asked: Hex[] = [];
  const fetch = (async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Array<{ id: number; method: string; params: [Hex] }>;
    const out = body.map((r) => {
      if (r.method !== 'eth_getBlockByHash') return { jsonrpc: '2.0', id: r.id, error: { code: -32601, message: 'not scripted' } };
      asked.push(r.params[0]);
      const b = known.get(r.params[0]);
      return { jsonrpc: '2.0', id: r.id, result: b === undefined ? null : wire(b, shape) };
    });
    return new Response(JSON.stringify(out), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { node: new ChainNode({ url: new Url('http://made-up.invalid/rpc'), timeoutMs: 1_000, batchSize: 10, fetch }), asked };
}

describe('walk on a scripted fork (simulated)', () => {
  it('H and F two sibling blocks of one parent, at one number: apart, with no read', async () => {
    const s = scripted();
    expect(await walk(s.node, A1, B1)).toEqual({ kind: 'apart', at: 101n, found: B1 });
    expect(s.asked).toEqual([]);
  });

  it('H on branch A above F on branch B: the walk reaches F\'s number on A\'s block, apart', async () => {
    const s = scripted();
    expect(await walk(s.node, A2, B1)).toEqual({ kind: 'apart', at: 101n, found: A1 });
    expect(s.asked).toEqual([A1.hash]);
  });

  it('the controls: F on H\'s own branch joins, finalTip F; F the common parent joins too', async () => {
    expect(await walk(scripted().node, A2, A1)).toEqual({ kind: 'joined', finalTip: A1, headers: [A2, A1] });
    expect(await walk(scripted().node, A2, G)).toEqual({ kind: 'joined', finalTip: G, headers: [A2, A1, G] });
  });

  it('the probe pair: headers with their keys in another order give the same answer; a renamed parent hash is incomplete', async () => {
    expect(await walk(scripted('reordered').node, A2, B1)).toEqual({ kind: 'apart', at: 101n, found: A1 });
    expect(await walk(scripted('reordered').node, A2, G)).toMatchObject({ kind: 'joined', finalTip: G });
    expect(await walk(scripted('renamed').node, A2, G)).toEqual({ kind: 'incomplete', detail: 'eth_getBlockByHash: the header is malformed' });
  });
});
