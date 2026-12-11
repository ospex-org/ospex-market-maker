import { parentPort, workerData } from 'node:worker_threads';

/** A read worker for the budget's tests: answers for the pass after the one it was given. */
const passId = workerData.input.passId + 1;
parentPort.postMessage({ passId, outcome: { kind: 'read', result: { passId } } });
