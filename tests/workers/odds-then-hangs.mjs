import { parentPort, workerData } from 'node:worker_threads';

/** A read worker for the budget's tests: hands over two games' odds, and one for another pass between them, then never answers. */
const { passId } = workerData.input;
const answer = { kind: 'notFound', status: 404 };
parentPort.postMessage({ passId, odds: { gameId: 1n, answer } });
parentPort.postMessage({ passId: passId + 1, odds: { gameId: 9n, answer } });
parentPort.postMessage({ passId, odds: { gameId: 2n, answer } });
const tick = () => undefined;
setInterval(tick, 1_000);
