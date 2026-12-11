import { describe, expect, it } from 'vitest';

import type { PassReport } from './pass.js';
import { interruptibleSleep, runLoop, type LoopDeps } from './run.js';

const report = (waitFor: bigint | null): PassReport => ({ kind: 'complete', detail: '', waitFor, stopped: waitFor === null ? 0 : 2, signed: 0, posted: 0 });

/** A loop on a made-up clock: each sleep moves it on, and every call is logged with the clock's time. */
function rig(passes: Array<bigint | null>, latest: Array<bigint | null>, maxPasses: number) {
  const clock = { t: 0 };
  const log: string[] = [];
  const controller = new AbortController();
  let ordinary = true;
  const deps: LoopDeps = {
    passSeconds: 30,
    maxPasses,
    pass: async () => {
      log.push(`${ordinary ? 'pass' : 'immediate'}@${clock.t}`);
      const waitFor = ordinary ? (passes.shift() ?? null) : 1003n;
      ordinary = true;
      return report(waitFor);
    },
    latestNumber: async () => {
      const n = latest.shift() ?? null;
      log.push(`latest ${n}@${clock.t}`);
      return n;
    },
    onImmediate: (block) => {
      ordinary = false;
      log.push(`block ${block}`);
    },
    sleep: async (ms) => {
      clock.t += ms;
    },
    signal: controller.signal,
    monotonic: () => clock.t,
  };
  return { deps, log, controller };
}

describe('the loop', () => {
  it('after stops to replace, reads the latest block once a second and runs one immediate pass once it reaches the courier block', async () => {
    const { deps, log } = rig([1003n, null], [1001n, 1002n, 1003n], 2);
    expect(await runLoop(deps)).toEqual({ reason: 'maxPasses', ordinary: 2, immediate: 1 });
    expect(log).toEqual(['pass@0', 'latest 1001@0', 'latest 1002@1000', 'latest 1003@2000', 'block 1003', 'immediate@2000', 'pass@30000']);
  });

  it('never starts a second immediate pass from an immediate one, and starts none without stops to replace', async () => {
    const { deps, log } = rig([1003n, null, null], [1003n], 3);
    await runLoop(deps);
    expect(log.filter((l) => l.startsWith('immediate')).length).toBe(1);
    expect(log.filter((l) => l.startsWith('latest')).length).toBe(1);
    expect(log.filter((l) => l.startsWith('pass')).map((l) => l.slice(5))).toEqual(['0', '30000', '60000']);
  });

  it('leaves the replacement to the ordinary tick when the node never reaches the block, reading at most once a second', async () => {
    const behind = Array.from({ length: 40 }, () => 1002n);
    const { deps, log } = rig([1003n, null], behind, 2);
    expect(await runLoop(deps)).toEqual({ reason: 'maxPasses', ordinary: 2, immediate: 0 });
    expect(log.filter((l) => l.startsWith('latest')).length).toBe(30);
    expect(log.at(-1)).toBe('pass@30000');
  });

  it('keeps reading through a failed read of the latest block', async () => {
    const { deps, log } = rig([1003n, null], [null, null, 1003n], 2);
    expect(await runLoop(deps)).toMatchObject({ immediate: 1 });
    expect(log.slice(0, 6)).toEqual(['pass@0', 'latest null@0', 'latest null@1000', 'latest 1003@2000', 'block 1003', 'immediate@2000']);
  });

  it('ends at a signal after the pass it is in', async () => {
    const { deps, controller } = rig([null, null, null], [], 0);
    const stopping = async (): Promise<PassReport> => {
      controller.abort();
      return report(null);
    };
    const end = runLoop({ ...deps, maxPasses: null, pass: stopping });
    expect(await end).toEqual({ reason: 'signal', ordinary: 1, immediate: 0 });
  });
});

describe('the sleep', () => {
  it('ends early when its signal is aborted, and at once when it is already aborted', async () => {
    const controller = new AbortController();
    const started = performance.now();
    const sleeping = interruptibleSleep(60_000, controller.signal);
    controller.abort();
    await sleeping;
    await interruptibleSleep(60_000, controller.signal);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
