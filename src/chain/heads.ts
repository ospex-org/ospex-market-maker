/**
 * The two heads of a pass and the proof that they are on one chain.
 *
 * H is the latest header; F is the node's `finalized` block and nothing else:
 * an unanswered, refused or malformed `finalized` read is F = null, never the
 * latest block. The walk follows parent hashes, each header read by its hash,
 * from the higher of H and F down to the lower one's number, and says `joined`
 * only when it reaches the lower one's hash. A number alone proves nothing.
 */

import { headerByHash, headerByNumber, quantity, run, type BlockRef } from './calls.js';
import type { ChainNode } from './node.js';

export type HeadsAnswer = { kind: 'heads'; H: BlockRef; F: BlockRef | null } | { kind: 'incomplete'; detail: string };

export type WalkAnswer =
  /** H is on F's chain. finalTip is H when F is at or above H, else F. `headers` are the ones the walk verified. */
  | { kind: 'joined'; finalTip: BlockRef; headers: BlockRef[] }
  /** The walk reached the lower one's number on another hash: H and F are on two branches. */
  | { kind: 'apart'; at: bigint; found: BlockRef }
  | { kind: 'incomplete'; detail: string };

/** H and F, read in one batch. */
export async function readHeads(node: ChainNode): Promise<HeadsAnswer> {
  const r = await run(node, [headerByNumber('latest'), headerByNumber('finalized')]);
  if (r.kind === 'failed') return { kind: 'incomplete', detail: r.detail };
  const [h, f] = r.value;
  if (h === undefined || h.kind !== 'value' || h.value === null) return { kind: 'incomplete', detail: h?.kind === 'failed' ? h.detail : 'eth_getBlockByNumber(latest): no header' };
  const F = f !== undefined && f.kind === 'value' ? (f.value as BlockRef | null) : null;
  return { kind: 'heads', H: h.value as BlockRef, F };
}

/**
 * Walks from the higher of H and F down to the lower one's number. Every link is checked: the header read for a
 * parent hash must carry that hash and the number one below its child's. `known` are headers already verified;
 * one is used in place of a read only where its hash and number are the ones the link needs. Each unknown parent is
 * one dependent request.
 */
export async function walk(node: ChainNode, H: BlockRef, F: BlockRef, known: readonly BlockRef[] = []): Promise<WalkAnswer> {
  const fAbove = F.number >= H.number;
  const top = fAbove ? F : H;
  const bottom = fAbove ? H : F;
  const finalTip = fAbove ? H : F;
  const byHash = new Map(known.map((k) => [k.hash.toLowerCase(), k]));
  const headers: BlockRef[] = [top];
  let cur = top;
  while (cur.number > bottom.number) {
    const want = cur.parentHash.toLowerCase();
    let parent = byHash.get(want);
    if (parent === undefined) {
      const r = await run(node, [headerByHash(cur.parentHash)]);
      if (r.kind === 'failed') return { kind: 'incomplete', detail: r.detail };
      const d = r.value[0];
      if (d === undefined || d.kind === 'reverted') return { kind: 'incomplete', detail: 'eth_getBlockByHash: no answer' };
      if (d.kind === 'failed') return { kind: 'incomplete', detail: d.detail };
      if (d.value === null) return { kind: 'incomplete', detail: `missing header: the node has no header ${want}, the parent of block ${cur.number} (${cur.hash})` };
      parent = d.value as BlockRef;
    }
    // The link: the header read for the child's parent hash carries that hash, and is numbered one below the child.
    if (parent.hash.toLowerCase() !== want) return { kind: 'incomplete', detail: `wrong header: asked for ${want}, the parent of block ${cur.number}, and given ${parent.hash}` };
    if (parent.number !== cur.number - 1n) {
      return {
        kind: 'incomplete',
        detail: `inconsistent link: block ${cur.number} (${cur.hash}) names parent ${want}, and that header is number ${parent.number}, hash ${parent.hash}, parent ${parent.parentHash}`,
      };
    }
    headers.push(parent);
    cur = parent;
  }
  if (cur.hash.toLowerCase() !== bottom.hash.toLowerCase()) return { kind: 'apart', at: bottom.number, found: cur };
  return { kind: 'joined', finalTip, headers };
}

/** The latest block's number, for the pass that follows a replacement's stops. Null on any failure. */
export async function readLatestNumber(node: ChainNode): Promise<bigint | null> {
  const r = await node.one({ method: 'eth_blockNumber', params: [] });
  if (r.kind === 'failed' || r.value.kind !== 'result') return null;
  return quantity(r.value.result);
}
