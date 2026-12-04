// The header reads' own checks, on answers made by hand (simulated: no node is involved). A header asked by number
// must carry that number, and one asked by hash must carry that hash; the same header asked as it is passes.

import { describe, expect, it } from 'vitest';

import { headerByHash, headerByNumber } from './calls.js';

const hashOf = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
const wire = (n: number) => ({ number: `0x${n.toString(16)}`, hash: hashOf(n), parentHash: hashOf(n - 1), timestamp: '0x6553f100' });
const read = (n: number) => ({ number: BigInt(n), hash: hashOf(n), parentHash: hashOf(n - 1), timestamp: 0x6553f100n });

describe('the header reads', () => {
  it('asked by number and answered with another block: failed, naming both numbers; answered with its own: the header', () => {
    expect(headerByNumber(5n).decode({ kind: 'result', result: wire(6) })).toEqual({ kind: 'failed', detail: 'eth_getBlockByNumber(5): answered block 6' });
    expect(headerByNumber(6n).decode({ kind: 'result', result: wire(6) })).toEqual({ kind: 'value', value: read(6) });
  });

  it('asked by hash and answered with another block: failed, naming both hashes; answered with its own: the header', () => {
    expect(headerByHash(hashOf(5)).decode({ kind: 'result', result: wire(6) })).toEqual({ kind: 'failed', detail: `eth_getBlockByHash: asked for ${hashOf(5)} and answered ${hashOf(6)}` });
    expect(headerByHash(hashOf(6)).decode({ kind: 'result', result: wire(6) })).toEqual({ kind: 'value', value: read(6) });
  });

  it('the probe pair: the header with its keys in another order reads the same; with a field renamed it is malformed', () => {
    const reordered = Object.fromEntries(Object.entries(wire(6)).reverse());
    expect(headerByNumber(6n).decode({ kind: 'result', result: reordered })).toEqual({ kind: 'value', value: read(6) });
    const { parentHash, ...rest } = wire(6);
    expect(headerByNumber(6n).decode({ kind: 'result', result: { ...rest, parent_hash: parentHash } })).toEqual({ kind: 'failed', detail: 'eth_getBlockByNumber(6): the header is malformed' });
  });
});
