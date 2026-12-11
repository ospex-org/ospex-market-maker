/** Each request's timeout to the node, the courier and the feed, in milliseconds: under the pass's read budget. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** The most requests one HTTP request to the node carries: the caller-sized batch the adapter was measured at. */
export const NODE_BATCH = 100;

/** The read phase's budget, in milliseconds, on the controller's monotonic clock from the pass's start. */
export const READ_BUDGET_MS = 30_000;

/** The read worker's own heap bound, in megabytes: a read that needs more ends the read phase incomplete. */
export const READ_WORKER_HEAP_MB = 512;

/** The read worker's young-generation bound, in megabytes. */
export const READ_WORKER_YOUNG_MB = 64;

/** How often the loop reads the latest block's number while it waits to start an immediate pass, in milliseconds. */
export const LATEST_POLL_MS = 1_000;

/** The most hashes one stop names: the courier's bound. */
export const STOP_BATCH = 100;

/** The seconds a quote lives in the ten-minute mode. */
export const TEN_MINUTES = 600n;

/** The seconds a quote lives in the five-minute mode. */
export const FIVE_MINUTES = 300n;

/** A day, in milliseconds: an episode that lasts is reported again once a day. */
export const DAY_MS = 86_400_000;

/** The grant a maker's own nonce carries: zero, its own signature. */
export const OWN_GRANT = 0;

/** Milliseconds in a second. */
export const MS_PER_SECOND = 1_000;
