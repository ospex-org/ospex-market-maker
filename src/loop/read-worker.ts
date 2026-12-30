import { parentPort, workerData } from 'node:worker_threads';

import { ChainNode } from '../chain/index.js';
import { FeedClient } from '../feed/index.js';
import { Url } from '../settings/index.js';
import { isWorkerInput } from './budget.js';
import { NODE_BATCH, REQUEST_TIMEOUT_MS } from './limits.js';
import { readPhase } from './reads.js';

/**
 * The read worker: one pass's read phase, in a thread the controller can end at its budget. It is given the node's and
 * the feed's addresses and the pass's read input, and posts back each game's odds as they are read, then one outcome,
 * each named by the pass's id. It holds no signer and no courier, writes no event or state, and posts and stops nothing.
 */
async function main(): Promise<void> {
  const port = parentPort;
  if (port === null) return;
  const data: unknown = workerData;
  if (!isWorkerInput(data)) {
    port.postMessage({ passId: -1, outcome: { kind: 'incomplete', detail: 'the read worker was given no read input' } });
    return;
  }
  const node = new ChainNode({ url: new Url(data.nodeUrl), timeoutMs: REQUEST_TIMEOUT_MS, batchSize: NODE_BATCH });
  const feed = new FeedClient({ url: new Url(data.feedUrl), timeoutMs: REQUEST_TIMEOUT_MS });
  const { passId } = data.input;
  const outcome = await readPhase(data.input, { node, feed }, (odds) => port.postMessage({ passId, odds }));
  port.postMessage({ passId, outcome });
}

void main();
