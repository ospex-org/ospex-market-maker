/** A read worker for the budget's tests: fails with a message holding a made-up address, which must never be shown. */
const message = 'fetch failed for https://made-up-node.invalid/made-up-key-not-real';
throw new Error(message);
