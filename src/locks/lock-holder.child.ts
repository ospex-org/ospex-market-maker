import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readMachineFacts, systemProbe, takeLock, type LockSeams } from './index.js';

/** How long a held start sleeps between looks at its barrier file, in milliseconds. */
const BARRIER_LOOK_MS = 20;

/**
 * A test's orders to one start of the lock, as its one argument in JSON: the lock's folder and key; the folder of its
 * barrier files and its name there; the points it is held at; and whether it keeps the lock until told to stop.
 */
interface StartOrders {
  folder: string;
  key: string;
  barriers: string;
  name: string;
  holdAt: readonly ('dead' | 'link')[];
  keep: boolean;
}

/** The cell a held start sleeps on between looks. */
const sleeper = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

/** Waits until a file exists, with no limit of its own: the test that made the start bounds it. */
function waitFor(path: string): void {
  while (!existsSync(path)) Atomics.wait(sleeper, 0, 0, BARRIER_LOOK_MS);
}

/** A held point: the start writes `<name>.at-<point>`, then waits for `<name>.go-<point>`. */
function holdPoint(orders: StartOrders, point: 'dead' | 'link'): () => void {
  return () => {
    writeFileSync(join(orders.barriers, `${orders.name}.at-${point}`), '');
    waitFor(join(orders.barriers, `${orders.name}.go-${point}`));
  };
}

/** The seams for these orders: a held point at each point named, and nothing else. */
function seamsFor(orders: StartOrders): LockSeams {
  const seams: LockSeams = {};
  if (orders.holdAt.includes('dead')) seams.beforeDeadTest = holdPoint(orders, 'dead');
  if (orders.holdAt.includes('link')) seams.beforeLink = holdPoint(orders, 'link');
  return seams;
}

const orders = JSON.parse(process.argv[2] ?? '{}') as StartOrders;
const answer = takeLock(orders.folder, orders.key, readMachineFacts(), systemProbe, seamsFor(orders));
process.stdout.write(`${JSON.stringify(answer)}\n`);
if (answer.kind === 'held' && orders.keep) waitFor(join(orders.barriers, `${orders.name}.stop`));
