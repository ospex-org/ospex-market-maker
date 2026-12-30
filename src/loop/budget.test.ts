import { createServer } from 'node:http';
import { getAddress, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import type { BettingSet } from '../chain/index.js';
import { isWorkerInput, readWorkerFile, runReadPhase, type WorkerInput } from './budget.js';

const fixture = (name: string): URL => new URL(`../../tests/workers/${name}.mjs`, import.meta.url);
const hashOf = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const addr = getAddress('0x0000000000000000000000000000000000000001');

const SET: BettingSet = {
  entry: 2n,
  status: 'live',
  chainId: 31337,
  core: addr,
  markets: addr,
  positions: addr,
  matching: addr,
  moneyline: addr,
  spread: addr,
  total: addr,
  relay: addr,
  coin: addr,
  coinDecimals: 6,
  games: addr,
  timelock: addr,
  sender: addr,
  commit: hashOf(1),
  deployBlock: 1n,
  readAt: { number: 1n, hash: hashOf(1), parentHash: hashOf(0), timestamp: 1n },
};

const input = (passId: number): WorkerInput => ({
  input: { passId, set: SET, account: addr, cursorNext: 1n, finalSeen: null, trackedGames: [], heldLines: [], pricedLines: [], openFillBlocks: [], identities: [], published: [], marginBps: 200, holdTx: null, handOffTxs: [], settling: [] },
  nodeUrl: 'https://made-up-node.invalid/made-up-key-not-real',
  feedUrl: 'https://made-up-feed.invalid/made-up-key-not-real',
});

const realClock = { now: () => performance.now() };

describe('the read budget', () => {
  it('takes an answer for its own pass inside the budget', async () => {
    const started = realClock.now();
    const out = await runReadPhase(input(7), { budgetMs: 10_000, started, now: realClock.now, workerFile: fixture('answers') });
    expect(out.kind).toBe('read');
    if (out.kind === 'read') expect(out.result.passId).toBe(7);
  });

  it('ends a worker that never answers at the budget, waits for its end, and calls the phase incomplete', async () => {
    const started = realClock.now();
    const out = await runReadPhase(input(8), { budgetMs: 300, started, now: realClock.now, workerFile: fixture('hangs') });
    expect(out).toMatchObject({ kind: 'incomplete', cause: 'budget' });
    expect(out.elapsedMs).toBeGreaterThanOrEqual(300);
  });

  it('refuses an answer for another pass', async () => {
    const out = await runReadPhase(input(9), { budgetMs: 10_000, started: realClock.now(), now: realClock.now, workerFile: fixture('other-pass') });
    expect(out).toMatchObject({ kind: 'incomplete', cause: 'otherPass' });
  });

  it('refuses an answer read after the budget by the controller clock, though the worker answered', async () => {
    let calls = 0;
    const now = (): number => (calls++ === 0 ? 0 : 10_001);
    const out = await runReadPhase(input(10), { budgetMs: 10_000, started: 0, now, workerFile: fixture('answers') });
    expect(out).toMatchObject({ kind: 'incomplete', cause: 'late', elapsedMs: 10_001 });
  });

  it('starts no worker when the budget is spent before the phase', async () => {
    const out = await runReadPhase(input(11), { budgetMs: 10_000, started: 0, now: () => 10_000, workerFile: fixture('hangs') });
    expect(out).toMatchObject({ kind: 'incomplete', cause: 'budget', elapsedMs: 10_000 });
  });

  it('calls a failed worker incomplete and shows no part of its message', async () => {
    const out = await runReadPhase(input(12), { budgetMs: 10_000, started: realClock.now(), now: realClock.now, workerFile: fixture('throws') });
    expect(out).toMatchObject({ kind: 'incomplete', cause: 'worker' });
    if (out.kind === 'incomplete') expect(out.detail).not.toMatch(/made-up|fetch failed/);
  });

  it('ends a worker that passes its memory bound and calls the phase incomplete', async () => {
    const out = await runReadPhase(input(13), { budgetMs: 20_000, started: realClock.now(), now: realClock.now, workerFile: fixture('grows'), heapMb: 32 });
    expect(out).toMatchObject({ kind: 'incomplete', cause: 'worker', detail: 'the read worker failed: ERR_WORKER_OUT_OF_MEMORY' });
  });

  it('knows a worker input, and refuses one without a pass or an address', () => {
    expect(isWorkerInput(input(1))).toBe(true);
    expect(isWorkerInput({ ...input(1), nodeUrl: 1 })).toBe(false);
    expect(isWorkerInput({ ...input(1), input: {} })).toBe(false);
    expect(isWorkerInput(null)).toBe(false);
  });

  it('names the read worker beside its own module, in the form the module runs in', () => {
    expect(readWorkerFile().pathname).toMatch(/\/src\/loop\/read-worker\.ts$/);
  });

  it('runs the real read worker, which answers incomplete for its pass when the node refuses every call', async () => {
    const refusing = createServer((_req, res) => {
      res.statusCode = 503;
      res.end();
    });
    await new Promise<void>((resolve) => refusing.listen(0, '127.0.0.1', resolve));
    const address = refusing.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const data = { ...input(14), nodeUrl: `http://127.0.0.1:${port}/`, feedUrl: `http://127.0.0.1:${port}/` };
      const out = await runReadPhase(data, { budgetMs: 30_000, started: realClock.now(), now: realClock.now });
      expect(out).toMatchObject({ kind: 'incomplete', cause: 'read' });
    } finally {
      await new Promise<void>((resolve) => refusing.close(() => resolve()));
    }
  }, 40_000);
});

describe('the odds a read worker hands over before it ends', () => {
  it('come with a phase that ends at the budget: only this pass’s own, in the order they were read', async () => {
    const out = await runReadPhase(input(21), { budgetMs: 2_000, started: realClock.now(), now: realClock.now, workerFile: fixture('odds-then-hangs') });
    expect(out).toMatchObject({ kind: 'incomplete', cause: 'budget' });
    if (out.kind === 'incomplete') expect(out.odds).toEqual([{ gameId: 1n, answer: { kind: 'notFound', status: 404 } }, { gameId: 2n, answer: { kind: 'notFound', status: 404 } }]);
  });

  it('do not end the phase, and are not its result: the answer after them is taken whole', async () => {
    const out = await runReadPhase(input(22), { budgetMs: 10_000, started: realClock.now(), now: realClock.now, workerFile: fixture('odds-then-answers') });
    expect(out).toMatchObject({ kind: 'read', result: { passId: 22 } });
  });

  it('are none where the phase never began', async () => {
    const out = await runReadPhase(input(23), { budgetMs: 10_000, started: 0, now: () => 10_000, workerFile: fixture('odds-then-hangs') });
    expect(out).toMatchObject({ kind: 'incomplete', cause: 'budget', odds: [] });
  });
});
