import { LATEST_POLL_MS, MS_PER_SECOND } from './limits.js';
import type { PassReport } from './pass.js';

/** What the loop needs: its cadence, its passes, the latest block's number, an interruptible sleep and a stop signal. */
export interface LoopDeps {
  passSeconds: number;
  /** The ordinary passes to run before stopping; null runs until the signal. Tests set it. */
  maxPasses: number | null;
  pass: () => Promise<PassReport>;
  /** The node's latest block number, or null on any failure. */
  latestNumber: () => Promise<bigint | null>;
  /** Written when an immediate pass begins, with the block that let it begin. */
  onImmediate: (block: bigint) => void;
  /** Sleeps, and wakes early when the signal is aborted. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  signal: AbortSignal;
  monotonic: () => number;
}

/** Why the loop ended: its passes ran, or a signal came. */
export type LoopEnd = { reason: 'maxPasses' | 'signal'; ordinary: number; immediate: number };

/** A sleep that a signal ends early. */
export function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * The loop: one pass at a time, never overlapping. An ordinary pass every `passSeconds` of the box's clock. After a
 * pass that stopped quotes it means to replace, the next pass starts as soon as the node's latest block is at or past
 * the courier block seen after those stops, read at most once a second, unless the ordinary tick comes first. At most
 * one immediate pass runs between two ordinary ticks, and an immediate pass never starts another.
 */
export async function runLoop(deps: LoopDeps): Promise<LoopEnd> {
  let ordinary = 0;
  let immediate = 0;
  const stepMs = deps.passSeconds * MS_PER_SECOND;
  let nextTick = deps.monotonic();
  while (!deps.signal.aborted) {
    const report = await deps.pass();
    ordinary += 1;
    nextTick += stepMs;
    const waitFor = report.waitFor;
    if (waitFor !== null) {
      while (!deps.signal.aborted && deps.monotonic() < nextTick) {
        const latest = await deps.latestNumber();
        if (latest !== null && latest >= waitFor) {
          deps.onImmediate(latest);
          await deps.pass();
          immediate += 1;
          break;
        }
        await deps.sleep(Math.min(LATEST_POLL_MS, nextTick - deps.monotonic()), deps.signal);
      }
    }
    if (deps.maxPasses !== null && ordinary >= deps.maxPasses) return { reason: 'maxPasses', ordinary, immediate };
    await deps.sleep(nextTick - deps.monotonic(), deps.signal);
  }
  return { reason: 'signal', ordinary, immediate };
}
