import { performance } from 'node:perf_hooks';

import { ChainNode, readLatestNumber, readSet } from '../../chain/index.js';
import { CourierClient } from '../../courier/index.js';
import { readOperation } from '../../hold/journal.js';
import { runReadPhase } from '../../loop/budget.js';
import { Episodes } from '../../loop/episodes.js';
import { NODE_BATCH, READ_BUDGET_MS, REQUEST_TIMEOUT_MS } from '../../loop/limits.js';
import { freshMemory, runPass, stopEverything, type PassDeps } from '../../loop/pass.js';
import { interruptibleSleep, runLoop, type LoopEnd } from '../../loop/run.js';
import { startMaker } from '../../loop/start.js';
import { readMachineFacts, systemProbe } from '../../locks/index.js';
import { EventWriter, utcDay } from '../../records/index.js';
import { loadSettings } from '../../settings/index.js';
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

/**
 * The maker's run, its live wiring: the settings; the keystore's typed-data signer; the betting set from the signpost;
 * the start's two locks and records; then one pass at a time until the passes run out or a signal comes; then a clean
 * shutdown that stops everything live and leaves its lock generations. It sends no transaction.
 */
export async function runV3(opts: V3RunOptions): Promise<V3RunEnd> {
  const { out } = opts;
  const settings = loadSettings(opts.settingsPath);
  const signer = await unlockSigner(settings.keystorePath, await keystorePassphrase(), settings.account);
  const node = new ChainNode({ url: settings.nodeUrl, timeoutMs: REQUEST_TIMEOUT_MS, batchSize: NODE_BATCH });
  const setAnswer = await readSet(node, settings);
  if (setAnswer.kind !== 'set') throw new V3RunRefused(`the betting set: ${setAnswer.kind === 'refused' ? `${setAnswer.reason}: ` : ''}${setAnswer.detail}`);
  const set = setAnswer.set;
  const stateDir = settings.stateDir;
  const now = (): Date => new Date();
  const monotonic = (): number => performance.now();
  const writer = new EventWriter(stateDir, now);
  const started = startMaker({ stateDir, account: settings.account, set, reportCommand: settings.reportCommand, writer, out, now, facts: readMachineFacts(), probe: systemProbe });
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

  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  for (const s of STOP_SIGNALS) process.once(s, onSignal);
  try {
    const loop = await runLoop({
      passSeconds: settings.passSeconds,
      maxPasses: opts.maxPasses,
      pass: async () => {
        writer.compressPastDays();
        const r = await runPass(state, memory, deps);
        state = r.state;
        return r.report;
      },
      latestNumber: () => readLatestNumber(node),
      onImmediate: (block) => writer.write('immediatePass', { block: block.toString() }),
      sleep: interruptibleSleep,
      signal: controller.signal,
      monotonic,
    });
    const end = await stopEverything(state, memory, deps);
    state = end.state;
    return { loop, stopped: end.stopped };
  } finally {
    for (const s of STOP_SIGNALS) process.removeListener(s, onSignal);
  }
}
