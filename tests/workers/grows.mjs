/** A read worker for the budget's tests: keeps every block it makes until its memory bound ends it. */
const kept = [];
for (;;) kept.push(new Array(1_000_000).fill(kept.length));
