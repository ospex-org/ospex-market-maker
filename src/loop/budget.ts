import { Worker } from 'node:worker_threads';

import { READ_WORKER_HEAP_MB, READ_WORKER_YOUNG_MB } from './limits.js';
import type { ReadInput, ReadOutcome, ReadResult } from './reads.js';

/** What the read worker is started with: the read input, and the node's and the feed's addresses as text. */
export interface WorkerInput {
  input: ReadInput;
  nodeUrl: string;
  feedUrl: string;
}

/** Whether a value is a worker's input: a read input with a pass id, and the two addresses as text. */
export function isWorkerInput(value: unknown): value is WorkerInput {
  if (typeof value !== 'object' || value === null) return false;
  const v: Partial<Record<keyof WorkerInput, unknown>> = value;
  if (typeof v.nodeUrl !== 'string' || typeof v.feedUrl !== 'string') return false;
  const input: unknown = v.input;
  if (typeof input !== 'object' || input === null) return false;
  const i: { passId?: unknown } = input;
  return typeof i.passId === 'number';
}

/** The worker's one message: the pass it read for, and its outcome. */
interface PhaseMessage {
  passId: number;
  outcome: ReadOutcome;
}

function isPhaseMessage(value: unknown): value is PhaseMessage {
  if (typeof value !== 'object' || value === null) return false;
  const v: { passId?: unknown; outcome?: unknown } = value;
  if (typeof v.passId !== 'number' || typeof v.outcome !== 'object' || v.outcome === null) return false;
  const o: { kind?: unknown } = v.outcome;
  return o.kind === 'read' || o.kind === 'incomplete';
}

/** Why a read phase ended without a result the pass may use. */
export type IncompleteCause = 'budget' | 'worker' | 'read' | 'late' | 'otherPass';

/** The read phase's end: a complete result inside the budget, or incomplete with why, and its elapsed time either way. */
export type PhaseOutcome =
  | { kind: 'read'; result: ReadResult; elapsedMs: number }
  | { kind: 'incomplete'; cause: IncompleteCause; detail: string; elapsedMs: number };

export interface PhaseOptions {
  /** The budget, in milliseconds, from the pass's start. */
  budgetMs: number;
  /** The pass's start, on the monotonic clock. */
  started: number;
  /** The controller's monotonic clock, in milliseconds. */
  now: () => number;
  /** The worker's file; the read worker beside this module unless a test names another. */
  workerFile?: URL;
  /** The worker's heap bound, in megabytes. */
  heapMb?: number;
}

/** The read worker's file beside this module, in the form this module runs in: built JavaScript, or TypeScript. */
export function readWorkerFile(): URL {
  return new URL(import.meta.url.endsWith('.ts') ? './read-worker.ts' : './read-worker.js', import.meta.url);
}

/**
 * How a worker in TypeScript starts, under the tests and in development: it registers the TypeScript loader in its own
 * thread, then loads its file. A worker thread does not take the loader from a command-line flag of its own.
 */
function typeScriptStart(file: URL): string {
  return `import('tsx/esm/api').then((tsx) => { tsx.register(); return import(${JSON.stringify(file.href)}); });`;
}

/** A read worker started from its file: built JavaScript as it is, TypeScript through its loader. */
function startWorker(file: URL, data: WorkerInput, heapMb: number): Worker {
  const resourceLimits = { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: READ_WORKER_YOUNG_MB };
  if (file.pathname.endsWith('.ts')) return new Worker(typeScriptStart(file), { eval: true, workerData: data, resourceLimits });
  return new Worker(file, { workerData: data, resourceLimits });
}

type Settled = { kind: 'message'; value: unknown } | { kind: 'error'; detail: string } | { kind: 'exit'; code: number } | { kind: 'budget' };

/**
 * Runs one read phase in its own worker, under the budget measured by the controller's clock from the pass's start.
 * At the budget the worker is ended, whatever it is doing, and its end is awaited before this returns: no two read
 * phases ever run at once. A worker that fails, runs out of its memory bound, or exits without an answer gives an
 * incomplete phase. A result is taken only from this pass's worker, and only if the clock is still inside the budget
 * when it is taken: a late one is discarded.
 */
export async function runReadPhase(data: WorkerInput, opts: PhaseOptions): Promise<PhaseOutcome> {
  const elapsed = (): number => opts.now() - opts.started;
  const left = opts.budgetMs - elapsed();
  if (left <= 0) return { kind: 'incomplete', cause: 'budget', detail: 'the read budget was spent before the read phase began', elapsedMs: elapsed() };
  const worker = startWorker(opts.workerFile ?? readWorkerFile(), data, opts.heapMb ?? READ_WORKER_HEAP_MB);
  const settled = await new Promise<Settled>((resolve) => {
    const timer = setTimeout(() => resolve({ kind: 'budget' }), left);
    const done = (s: Settled): void => {
      clearTimeout(timer);
      resolve(s);
    };
    worker.once('message', (value: unknown) => done({ kind: 'message', value }));
    worker.once('error', (err: Error) => {
      const code = 'code' in err ? err.code : undefined;
      done({ kind: 'error', detail: typeof code === 'string' ? code : err.name });
    });
    worker.once('exit', (code: number) => done({ kind: 'exit', code }));
  });
  await worker.terminate();
  const ms = elapsed();
  if (settled.kind === 'budget') return { kind: 'incomplete', cause: 'budget', detail: `the read phase passed its budget of ${opts.budgetMs} ms`, elapsedMs: ms };
  if (settled.kind === 'error') return { kind: 'incomplete', cause: 'worker', detail: `the read worker failed: ${settled.detail}`, elapsedMs: ms };
  if (settled.kind === 'exit') return { kind: 'incomplete', cause: 'worker', detail: `the read worker exited with code ${settled.code} and no answer`, elapsedMs: ms };
  if (!isPhaseMessage(settled.value)) return { kind: 'incomplete', cause: 'worker', detail: 'the read worker answered in an unknown form', elapsedMs: ms };
  if (settled.value.passId !== data.input.passId) return { kind: 'incomplete', cause: 'otherPass', detail: `an answer for pass ${settled.value.passId} came to pass ${data.input.passId}`, elapsedMs: ms };
  if (ms > opts.budgetMs) return { kind: 'incomplete', cause: 'late', detail: `the read phase's answer came at ${ms} ms, past its budget of ${opts.budgetMs} ms`, elapsedMs: ms };
  const outcome = settled.value.outcome;
  if (outcome.kind === 'incomplete') return { kind: 'incomplete', cause: 'read', detail: outcome.detail, elapsedMs: ms };
  return { kind: 'read', result: outcome.result, elapsedMs: ms };
}
