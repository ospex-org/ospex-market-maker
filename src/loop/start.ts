import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { getAddress, type Address } from 'viem';

import type { BettingSet } from '../chain/index.js';
import { newHoldId } from '../hold/journal.js';
import { accountLockFolder, STATE_LOCK_KEY, takeLock, type LockAnswer, type MachineFacts, type ProcessProbe } from '../locks/index.js';
import { printLifecycle, utcDay, type EventWriter } from '../records/index.js';
import { loadState, saveState, STATE_FILE, type MakerState } from '../state/v3/index.js';
import { runReport } from './episodes.js';

/** What a start needs: the state folder, the account and set, the report command, the records, and the machine's facts. */
export interface StartDeps {
  stateDir: string;
  account: Address;
  set: BettingSet;
  reportCommand: readonly string[] | null;
  writer: EventWriter;
  out: { write(text: string): unknown };
  now: () => Date;
  facts: MachineFacts;
  probe: ProcessProbe;
  /** The account lock's folder: the fixed one for the user, unless a test names another. */
  lockFolder?: string;
}

type Held = Extract<LockAnswer, { kind: 'held' }>;
type Refused = Extract<LockAnswer, { kind: 'refused' }>;

/** How the state folder's records were found at a start. */
export type RecordsFound = 'found' | 'none' | 'unreadable';

export type StartAnswer =
  | { kind: 'started'; state: MakerState; accountLock: Held; stateLock: Held; records: RecordsFound }
  | { kind: 'refused'; reason: 'accountLock' | 'stateLock'; answer: Refused; line: string }
  | { kind: 'refused'; reason: 'otherAccount'; account: Address; line: string };

/** A lock's refusal in one line: the holder's pid, host and generation where a live holder decided it. */
export function refusalLine(lock: 'account' | 'state', answer: Refused): string {
  const where = `the ${lock} lock ${answer.key} in ${answer.folder}`;
  if (answer.reason === 'liveHolder') return `${where} is held by pid ${answer.holder.pid} on ${answer.holder.host} at generation ${answer.generation} (${answer.why})`;
  if (answer.reason === 'holderUnknown') return `${where}: the holder of generation ${answer.generation} cannot be shown dead (${answer.why}): ${answer.detail}`;
  if (answer.reason === 'linkFailed') return `${where}: generation ${answer.generation} could not be linked (${answer.code ?? 'no code'}): ${answer.detail}`;
  return `${where}: the folder cannot be used (${answer.code ?? 'no code'}): ${answer.detail}`;
}

/** A refused start: written, printed and reported once, naming what refused it. */
function refuse(deps: StartDeps, answer: StartAnswer & { kind: 'refused' }): StartAnswer {
  const { writer, out, reportCommand } = deps;
  if (answer.reason === 'otherAccount') writer.write('startRefused', { reason: answer.reason, account: answer.account });
  else {
    const a = answer.answer;
    writer.write('startRefused', {
      reason: answer.reason,
      lock: a.reason,
      key: a.key,
      generation: 'generation' in a ? a.generation : null,
      pid: a.reason === 'liveHolder' ? a.holder.pid : null,
      host: a.reason === 'liveHolder' ? a.holder.host : null,
      why: a.reason === 'liveHolder' || a.reason === 'holderUnknown' ? a.why : null,
      code: a.reason === 'linkFailed' || a.reason === 'folderUnusable' ? a.code : null,
    });
  }
  printLifecycle('start refused', answer.line, out);
  runReport(reportCommand, 'start refused', answer.line, writer);
  return answer;
}

/**
 * A start: the account lock, then the state folder's lock, each a generation never removed; then the records. Records
 * found are used as they are, a hold in them kept under its id. A folder with no records, or records that do not read
 * back, starts the maker held: a new state with a random hold id and its fills read from the deploy block, the records
 * that did not read back kept beside it under the hold's id. Records of another account refuse the start.
 */
export function startMaker(deps: StartDeps): StartAnswer {
  const { stateDir, account, set, writer, out, now, facts, probe } = deps;
  const own = getAddress(account);
  const accountLock = takeLock(deps.lockFolder ?? accountLockFolder(), own, facts, probe);
  if (accountLock.kind === 'refused') return refuse(deps, { kind: 'refused', reason: 'accountLock', answer: accountLock, line: refusalLine('account', accountLock) });
  const stateLock = takeLock(stateDir, STATE_LOCK_KEY, facts, probe);
  if (stateLock.kind === 'refused') return refuse(deps, { kind: 'refused', reason: 'stateLock', answer: stateLock, line: refusalLine('state', stateLock) });
  const locks = { accountGeneration: accountLock.generation, stateGeneration: stateLock.generation, cameBack: accountLock.cameBack?.deadGeneration ?? null };
  const loaded = loadState(stateDir);
  if (loaded.kind === 'state') {
    const theirs = getAddress(loaded.state.account);
    if (theirs !== own) return refuse(deps, { kind: 'refused', reason: 'otherAccount', account: theirs, line: `the state folder ${stateDir} holds the records of ${theirs}, not ${own}` });
    writer.write('started', { ...locks, records: 'found', holdId: loaded.state.hold?.id ?? null });
    printLifecycle('started', `${own}, account lock generation ${accountLock.generation}, records found`, out);
    return { kind: 'started', state: loaded.state, accountLock, stateLock, records: 'found' };
  }
  const holdId = newHoldId();
  if (loaded.kind === 'unreadable') renameSync(join(stateDir, STATE_FILE), join(stateDir, `${STATE_FILE}.unreadable-${holdId}`));
  const state: MakerState = {
    account: own,
    reservations: [],
    fills: [],
    cursor: { next: set.deployBlock, day: utcDay(now()) },
    finalSeen: null,
    hold: { id: holdId, lastRead: null },
    capTrip: null,
    settled: [],
  };
  saveState(stateDir, state);
  const records: RecordsFound = loaded.kind === 'none' ? 'none' : 'unreadable';
  writer.write('started', { ...locks, records, holdId, detail: loaded.kind === 'unreadable' ? loaded.detail : null });
  printLifecycle('started', `${own}, account lock generation ${accountLock.generation}, records ${records}, held as ${holdId}`, out);
  return { kind: 'started', state, accountLock, stateLock, records };
}
