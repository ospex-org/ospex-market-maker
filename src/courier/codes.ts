/**
 * Every code of the courier's wire contract (its API reference, "Every code", at the pinned courier), and how this
 * client types each one where it can meet it. A rig test reads that table from the courier's checkout and fails on a
 * code missing here or added here.
 *
 * A code the courier sends that is not in this list, or one of the list met where the contract does not put it, is
 * typed `unexpected` with the raw value, bounded; it is never mapped to a known answer.
 */

export const CODES = {
  HTTPS_REQUIRED: 'unexpected: the courier answers plain http only from its own machine',
  NOT_FOUND: 'unexpected: no route matched, which this client never asks for',
  INVALID_PARAM: 'refused (400): an order post, or a stop whole',
  BODY_TOO_LARGE: 'refused (413): an order post, or a stop whole',
  RATE_LIMIT_EXCEEDED: 'held (429): the address minute, or a budget named by `budget`',
  BAD_SIGNATURE: 'refused (422): an order post, or a stop whole; and a refused hash in a stop',
  AGENT_NOT_LIVE: 'refused (422): a stop whole',
  NOT_REGISTERED: 'refused (422): an order post, or a stop whole',
  ROLE_CONFLICT: 'refused (409): an order post',
  PRICE_OUT_OF_RANGE: "refused (422): an order post; and a refused hash in a stop, for one original",
  STAKE_NOT_IN_LOTS: "refused (422): an order post; and a refused hash in a stop, for one original",
  MIN_FILL_ABOVE_STAKE: "refused (422): an order post; and a refused hash in a stop, for one original",
  UNKNOWN_MARKET_CONTRACT: "refused (422): an order post; and a refused hash in a stop, for one original",
  INVALID_LINE: "refused (422): an order post; and a refused hash in a stop, for one original",
  AGENT_STAKE_ABOVE_CAP: "refused (422): an order post; and a refused hash in a stop, for one original",
  LINE_NOT_IN_GRANT: "refused (422): an order post; and a refused hash in a stop, for one original",
  GRANT_GONE: "refused (422): an order post; and a refused hash in a stop, for one original",
  STOPPED: 'refused (422): an order post; and a bet verdict on a record',
  UNKNOWN_GAME: 'refused (422): an order post',
  NO_WRITTEN_START: 'refused (422): an order post',
  REPORTERS_NOT_THE_PUBLISHED_LIST: 'refused (422): an order post',
  GAME_ENDED: 'refused (422): an order post',
  BETS_CLOSED: 'refused (422): an order post',
  CANCELLED: 'refused (422): an order post',
  EXPIRED: 'refused (422): an order post; and a refused hash in a stop, for one original',
  FILLED: 'refused (422): an order post',
  TOO_MANY_QUOTES: 'refused (422): an order post',
  ABOVE_CAP: "a bet's code: unexpected on a rest; a bet verdict on a record",
  EXPIRY_TOO_FAR: "a bet's code: unexpected on a rest",
  QUEUE_FULL: "a bet's code: unexpected on a rest",
  NODE_UNUSABLE: 'unresolved (503): an order post',
  NOT_TAKING_BETS: "a bet's code: unexpected on a rest",
  BET_LAPSED: 'a bet verdict on a record',
  NO_DEPTH: 'a bet verdict on a record',
  ONLY_YOUR_OWN_QUOTES: 'a bet verdict on a record',
  NOT_ENOUGH_DEPTH: 'a bet verdict on a record',
  DEPTH_BEYOND_BOUND: 'a bet verdict on a record',
  CANNOT_PAY: 'a bet verdict on a record',
  COURIER_CANNOT_SEND: 'a bet verdict on a record',
  CROSS_WOULD_REVERT: 'a bet verdict on a record',
  CROSS_TOO_LARGE: 'a bet verdict on a record',
  COURIER_FAULT: 'a bet verdict on a record',
  NOT_YOUR_ORDER: 'a refused hash in a stop',
  NOT_THE_GRANTS_AGENT: 'a refused hash in a stop',
  UNKNOWN_ORDER: 'a refused hash in a stop; and a record read (404), typed unknown',
  ORIGINAL_NOT_THE_HASH: 'a refused hash in a stop',
  TOO_MANY_STOPS_AHEAD: 'a refused hash in a stop',
  CHAIN_UNREACHABLE: 'unresolved (503): an order post, a stop, a book read; and a bet verdict on a record',
  DATABASE_UNREADABLE: 'unresolved (503): every route that reads the database',
  NOT_READY: 'unexpected: the readiness route, which this client never asks for',
  INTERNAL_ERROR: 'unresolved (500): any route',
  STOPPED_AT_GATE: "a reason on a bet's Cross, closed not sent",
  COURIER_RESTARTED: "a reason on a bet's Cross, closed not sent",
  NODE_REFUSED: 'reserved, never issued by the pinned courier: unexpected wherever it is met',
  ACCOUNT_PAUSED: 'reserved, never issued by the pinned courier: unexpected wherever it is met',
} as const satisfies Record<string, string>;

export type CourierCode = keyof typeof CODES;

export function isCode(value: unknown): value is CourierCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CODES, value);
}

/** A rest's refusals at the door, each with the status the contract gives it. */
export const ORDER_REFUSALS: ReadonlyMap<CourierCode, 400 | 409 | 413 | 422> = new Map<CourierCode, 400 | 409 | 413 | 422>([
  ['INVALID_PARAM', 400],
  ['BODY_TOO_LARGE', 413],
  ['ROLE_CONFLICT', 409],
  ['BAD_SIGNATURE', 422],
  ['NOT_REGISTERED', 422],
  ['PRICE_OUT_OF_RANGE', 422],
  ['STAKE_NOT_IN_LOTS', 422],
  ['MIN_FILL_ABOVE_STAKE', 422],
  ['UNKNOWN_MARKET_CONTRACT', 422],
  ['INVALID_LINE', 422],
  ['AGENT_STAKE_ABOVE_CAP', 422],
  ['LINE_NOT_IN_GRANT', 422],
  ['GRANT_GONE', 422],
  ['STOPPED', 422],
  ['UNKNOWN_GAME', 422],
  ['NO_WRITTEN_START', 422],
  ['REPORTERS_NOT_THE_PUBLISHED_LIST', 422],
  ['GAME_ENDED', 422],
  ['BETS_CLOSED', 422],
  ['CANCELLED', 422],
  ['EXPIRED', 422],
  ['FILLED', 422],
  ['TOO_MANY_QUOTES', 422],
]);

/** The door's codes for a bet alone. On a rest each is unexpected, whatever its status. */
export const BET_ONLY: ReadonlySet<CourierCode> = new Set<CourierCode>(['ABOVE_CAP', 'EXPIRY_TOO_FAR', 'QUEUE_FULL', 'NOT_TAKING_BETS']);

/** A stop's refusals of the whole message, each with its status. */
export const STOP_REFUSALS: ReadonlyMap<CourierCode, 400 | 413 | 422> = new Map<CourierCode, 400 | 413 | 422>([
  ['INVALID_PARAM', 400],
  ['BODY_TOO_LARGE', 413],
  ['BAD_SIGNATURE', 422],
  ['AGENT_NOT_LIVE', 422],
  ['NOT_REGISTERED', 422],
]);

/** A stop's refusals of one hash, inside its 200: the hash's own, and an original's by the door's codes. */
export const STOP_HASH_REFUSALS: ReadonlySet<CourierCode> = new Set<CourierCode>([
  'NOT_YOUR_ORDER',
  'NOT_THE_GRANTS_AGENT',
  'UNKNOWN_ORDER',
  'ORIGINAL_NOT_THE_HASH',
  'TOO_MANY_STOPS_AHEAD',
  'BAD_SIGNATURE',
  'PRICE_OUT_OF_RANGE',
  'STAKE_NOT_IN_LOTS',
  'MIN_FILL_ABOVE_STAKE',
  'UNKNOWN_MARKET_CONTRACT',
  'INVALID_LINE',
  'AGENT_STAKE_ABOVE_CAP',
  'LINE_NOT_IN_GRANT',
  'GRANT_GONE',
  'EXPIRED',
]);

/** A bet's verdict codes, on its record: the check's own, and the door's found again at the check's block. */
export const VERDICTS: ReadonlySet<CourierCode> = new Set<CourierCode>([
  'BET_LAPSED',
  'NO_DEPTH',
  'ONLY_YOUR_OWN_QUOTES',
  'NOT_ENOUGH_DEPTH',
  'DEPTH_BEYOND_BOUND',
  'CANNOT_PAY',
  'COURIER_CANNOT_SEND',
  'CROSS_WOULD_REVERT',
  'CROSS_TOO_LARGE',
  'COURIER_FAULT',
  'STOPPED',
  'CHAIN_UNREACHABLE',
  'CANCELLED',
  'GRANT_GONE',
  'BAD_SIGNATURE',
  'AGENT_STAKE_ABOVE_CAP',
  'LINE_NOT_IN_GRANT',
  'FILLED',
  'NOT_REGISTERED',
  'ABOVE_CAP',
  'UNKNOWN_GAME',
  'NO_WRITTEN_START',
  'REPORTERS_NOT_THE_PUBLISHED_LIST',
  'GAME_ENDED',
  'BETS_CLOSED',
]);
