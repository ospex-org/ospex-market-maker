/** A read worker for the budget's tests: never answers, and keeps running until it is ended. */
const tick = () => undefined;
setInterval(tick, 1_000);
