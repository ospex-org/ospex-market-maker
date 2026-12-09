import type { Address, Hex } from 'viem';

import { readOperation } from '../../hold/journal.js';
import { COUNTED_STATES, type ReservationState } from '../../policy/ledger.js';
import { loadState } from '../../state/v3/index.js';

/** The JSON envelope's version for `v3 status`. */
export const V3_STATUS_SCHEMA = 1;

/** The hold's operation as the journal holds it: none, claimed with no transaction, recorded with its hash, or unreadable. */
export type OperationView = { kind: 'none' } | { kind: 'claimed'; n: number } | { kind: 'recorded'; n: number; txHash: Hex } | { kind: 'unreadable'; detail: string };

/** What `v3 status` shows of a state folder: its records, the hold and its operation, the reservations, the fills, the cursor. */
export interface V3Status {
  stateDir: string;
  records: 'found' | 'none' | 'unreadable';
  detail: string | null;
  account: Address | null;
  hold: { id: string; lastRead: string | null; operation: OperationView } | null;
  reservations: Record<ReservationState, number>;
  fills: { canonical: number; noncanonical: number };
  cursor: { next: string; day: string } | null;
  finalSeen: { number: string; hash: Hex } | null;
  capTripped: boolean;
  /** Ended games whose settlement is written. */
  settledGames: number;
}

function noReservations(): Record<ReservationState, number> {
  return { posting: 0, live: 0, stopping: 0, unresolved: 0, stopped: 0, handedOff: 0 };
}

/** A state folder read without a lock, a key or a network: the state file, and the hold's operation journal. Writes nothing. */
export function readV3Status(stateDir: string): V3Status {
  const loaded = loadState(stateDir);
  const empty: V3Status = {
    stateDir,
    records: loaded.kind === 'state' ? 'found' : loaded.kind,
    detail: loaded.kind === 'unreadable' ? loaded.detail : null,
    account: null,
    hold: null,
    reservations: noReservations(),
    fills: { canonical: 0, noncanonical: 0 },
    cursor: null,
    finalSeen: null,
    capTripped: false,
    settledGames: 0,
  };
  if (loaded.kind !== 'state') return empty;
  const s = loaded.state;
  const reservations = noReservations();
  for (const r of s.reservations) reservations[r.state] += 1;
  let hold: V3Status['hold'] = null;
  if (s.hold !== null) {
    const op = readOperation(stateDir, s.hold.id);
    const operation: OperationView = op.kind === 'claimed' ? { kind: 'claimed', n: op.n } : op.kind === 'recorded' ? { kind: 'recorded', n: op.n, txHash: op.txHash } : op;
    hold = { id: s.hold.id, lastRead: s.hold.lastRead, operation };
  }
  return {
    ...empty,
    account: s.account,
    hold,
    reservations,
    fills: { canonical: s.fills.filter((f) => f.canonical).length, noncanonical: s.fills.filter((f) => !f.canonical).length },
    cursor: { next: s.cursor.next.toString(), day: s.cursor.day },
    finalSeen: s.finalSeen === null ? null : { number: s.finalSeen.number.toString(), hash: s.finalSeen.hash },
    capTripped: s.capTrip !== null,
    settledGames: s.settled.length,
  };
}

/** Records that do not read back exit 1; else 0. */
export function v3StatusExitCode(status: V3Status): number {
  return status.records === 'unreadable' ? 1 : 0;
}

export function renderV3StatusJson(status: V3Status, out: { write(s: string): unknown }): void {
  out.write(`${JSON.stringify({ schemaVersion: V3_STATUS_SCHEMA, status })}\n`);
}

function operationLine(op: OperationView): string {
  if (op.kind === 'none') return 'none';
  if (op.kind === 'claimed') return `${op.n}, claimed, no transaction recorded`;
  if (op.kind === 'recorded') return `${op.n}, ${op.txHash}`;
  return `unreadable: ${op.detail}`;
}

export function renderV3StatusText(status: V3Status, out: { write(s: string): unknown }): void {
  const lines = [`state folder: ${status.stateDir}`, `records: ${status.records}${status.detail === null ? '' : ` (${status.detail})`}`];
  if (status.records === 'found') {
    lines.push(`account: ${status.account ?? 'none'}`);
    lines.push(status.hold === null ? 'hold: none' : `hold: ${status.hold.id}; operation: ${operationLine(status.hold.operation)}; last read: ${status.hold.lastRead ?? 'none'}`);
    lines.push(`reservations: ${COUNTED_STATES.map((s) => `${s} ${status.reservations[s]}`).join(', ')}`);
    lines.push(`fills: ${status.fills.canonical} canonical, ${status.fills.noncanonical} in dropped blocks`);
    if (status.cursor !== null) lines.push(`fills cursor: block ${status.cursor.next}, moved on ${status.cursor.day}`);
    lines.push(status.finalSeen === null ? 'final block seen: none' : `final block seen: ${status.finalSeen.number} (${status.finalSeen.hash})`);
    lines.push(`cap tripped: ${status.capTripped ? 'yes' : 'no'}`);
    lines.push(`ended games settled: ${status.settledGames}`);
  }
  out.write(`${lines.join('\n')}\n`);
}
