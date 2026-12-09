import { performance } from 'node:perf_hooks';

import type { TypedDataSigner } from '@ospex/rules';

import { ChainNode, readLatestNumber, readSet } from '../../chain/index.js';
import { CourierClient } from '../../courier/index.js';
import { readOperation } from '../../hold/journal.js';
import { runReadPhase } from '../../loop/budget.js';
import { Episodes } from '../../loop/episodes.js';
import { NODE_BATCH, READ_BUDGET_MS, REQUEST_TIMEOUT_MS } from '../../loop/limits.js';
import { freshMemory, runPass, stopEverything, type LoopMemory, type PassDeps, type PassReport } from '../../loop/pass.js';
import { interruptibleSleep, runLoop, type LoopEnd } from '../../loop/run.js';
import { startMaker } from '../../loop/start.js';
import { readMachineFacts, systemProbe, type MachineFacts, type ProcessProbe } from '../../locks/index.js';
import { EventWriter, utcDay } from '../../records/index.js';
import { loadSettings, type Settings } from '../../settings/index.js';
import { unlockSigner } from '../../signer/index.js';
import { loggedFillIdentities, saveState, type MakerState } from '../../state/v3/index.js';
import { keystorePassphrase } from './passphrase.js';

/** The signals that end the loop; the first one wins. */
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

/** Why `v3 run` did not start its loop: the set, or the start, refused, with its one line. */
export class V3RunRefused extends Error {
  constructor(line: string) {
    super(line);
    this.name = 'V3RunRefused';
  }
}

export interface V3RunOptions {
  settingsPath: string;
  /** The ordinary passes to run before a clean shutdown; null runs until a signal. */
  maxPasses: number | null;
  out: { write(text: string): unknown };
}

/** What a run did: its loop's end and the quotes the shutdown stopped. */
export interface V3RunEnd {
  loop: LoopEnd;
  stopped: number;
}

/** Where a test points the start's lock checks: another account lock folder, and its own view of the machine. */
export interface MakerSeams {
  lockFolder?: string;
  facts?: MachineFacts;
  probe?: ProcessProbe;
}

/** A started maker: its passes, its loop, and its clean shutdown, all on one state. */
export interface Maker {
  readonly deps: PassDeps;
  readonly memory: LoopMemory;
  /** The state as the last pass left it. */
  state(): MakerState;
  /** One ordinary pass. */
  pass(): Promise<PassReport>;
  /** The loop, until its passes run out or the signal comes. */
  loop(maxPasses: number | null, signal: AbortSignal): Promise<LoopEnd>;
  /** The clean shutdown: every live quote stopped. Returns how many. */
  shutdown(): Promise<number>;
}

/**
 * The maker's live wiring from its settings and its typed-data signer: the betting set from the signpost; the start's
 * two locks and records; the courier, the read worker, the records and the state, as one pass needs them.
 */
export async function openMaker(settings: Settings, signer: TypedDataSigner, out: { write(text: string): unknown }, seams: MakerSeams = {}): Promise<Maker> {
  const node = new ChainNode({ url: settings.nodeUrl, timeoutMs: REQUEST_TIMEOUT_MS, batchSize: NODE_BATCH });
  const setAnswer = await readSet(node, settings);
  if (setAnswer.kind !== 'set') throw new V3RunRefused(`the betting set: ${setAnswer.kind === 'refused' ? `${setAnswer.reason}: ` : ''}${setAnswer.detail}`);
  const set = setAnswer.set;
  const stateDir = settings.stateDir;
  const now = (): Date => new Date();
  const monotonic = (): number => performance.now();
  const writer = new EventWriter(stateDir, now);
  const started = startMaker({
    stateDir,
    account: settings.account,
    set,
    reportCommand: settings.reportCommand,
    writer,
    out,
    now,
    facts: seams.facts ?? readMachineFacts(),
    probe: seams.probe ?? systemProbe,
    ...(seams.lockFolder === undefined ? {} : { lockFolder: seams.lockFolder }),
  });
  if (started.kind === 'refused') throw new V3RunRefused(started.line);

  let state: MakerState = started.state;
  const memory = freshMemory();
  const deps: PassDeps = {
    settings,
    set,
    signer,
    courier: new CourierClient({ url: settings.courierUrl, timeoutMs: REQUEST_TIMEOUT_MS, chainId: set.chainId, matching: set.matching }),
    read: (input, at) => runReadPhase({ input, nodeUrl: settings.nodeUrl.reveal(), feedUrl: settings.feedUrl.reveal() }, { budgetMs: READ_BUDGET_MS, started: at, now: monotonic }),
    writer,
    episodes: new Episodes(writer, settings.reportCommand, () => Date.now(), out),
    save: (s) => saveState(stateDir, s),
    journal: (holdId) => readOperation(stateDir, holdId),
    logged: loggedFillIdentities(stateDir, state.cursor.day, utcDay(now())),
    now,
    monotonic,
    out,
  };
  const pass = async (): Promise<PassReport> => {
    writer.compressPastDays();
    const r = await runPass(state, memory, deps);
    state = r.state;
    return r.report;
  };
  return {
    deps,
    memory,
    state: () => state,
    pass,
    loop: (maxPasses, signal) =>
      runLoop({
        passSeconds: settings.passSeconds,
        maxPasses,
        pass,
        latestNumber: () => readLatestNumber(node),
        onImmediate: (block) => writer.write('immediatePass', { block: block.toString() }),
        sleep: interruptibleSleep,
        signal,
        monotonic,
      }),
    async shutdown() {
      const end = await stopEverything(state, memory, deps);
      state = end.state;
      return end.stopped;
    },
  };
}

/**
 * The maker's run: the settings; the keystore's typed-data signer; the maker opened on them; then one pass at a time
 * until the passes run out or a signal comes; then a clean shutdown that stops everything live and leaves its lock
 * generations. It sends no transaction.
 */
export async function runV3(opts: V3RunOptions): Promise<V3RunEnd> {
  const settings = loadSettings(opts.settingsPath);
  const signer = await unlockSigner(settings.keystorePath, await keystorePassphrase(), settings.account);
  const maker = await openMaker(settings, signer, opts.out);
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  for (const s of STOP_SIGNALS) process.once(s, onSignal);
  try {
    const loop = await maker.loop(opts.maxPasses, controller.signal);
    const stopped = await maker.shutdown();
    return { loop, stopped };
  } finally {
    for (const s of STOP_SIGNALS) process.removeListener(s, onSignal);
  }
}
