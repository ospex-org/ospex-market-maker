import { parentPort, workerData } from 'node:worker_threads';

/** A read worker for the budget's tests: answers at once for the pass it was given. */
const passId = workerData.input.passId;
parentPort.postMessage({ passId, outcome: { kind: 'read', result: { passId } } });
