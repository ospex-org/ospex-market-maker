import { parentPort, workerData } from 'node:worker_threads';

/** A read worker for the budget's tests: hands over one game's odds, then answers for the pass it was given. */
const { passId } = workerData.input;
parentPort.postMessage({ passId, odds: { gameId: 1n, answer: { kind: 'notFound', status: 404 } } });
parentPort.postMessage({ passId, outcome: { kind: 'read', result: { passId } } });
