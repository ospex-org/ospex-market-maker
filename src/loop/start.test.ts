import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress, type Address, type Hex } from 'viem';
import { afterAll, describe, expect, it } from 'vitest';

import type { BettingSet } from '../chain/index.js';
import { isHoldId } from '../hold/journal.js';
import type { MachineFacts, ProcessProbe } from '../locks/index.js';
import { EventWriter, readMonth, utcDay } from '../records/index.js';
import { loadState, saveState, STATE_FILE, type MakerState } from '../state/v3/index.js';
import { startMaker, type StartDeps } from './start.js';

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const hashOf = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

const ACCOUNT = addr(0xa1);
const DEPLOY_BLOCK = 77_000_000n;
const SET: BettingSet = {
  entry: 2n,
  status: 'live',
  chainId: 31337,
  core: addr(1),
  markets: addr(2),
  positions: addr(3),
  matching: addr(4),
  moneyline: addr(5),
  spread: addr(6),
  total: addr(7),
  relay: addr(8),
  coin: addr(9),
  coinDecimals: 6,
  games: addr(10),
  timelock: addr(11),
  sender: addr(12),
  commit: hashOf(13n),
  deployBlock: DEPLOY_BLOCK,
  readAt: { number: 1n, hash: hashOf(1n), parentHash: hashOf(0n), timestamp: 1n },
};

/** This machine as the dead test sees it: one host, and only this process's pid alive. */
const HERE: MachineFacts = { host: 'made-up-box', bootId: null };
const PROBE: ProcessProbe = { pidState: (pid) => (pid === process.pid ? 'exists' : 'gone'), startToken: () => null };
const NOW = new Date('2026-12-09T18:00:00.000Z');

const folders: string[] = [];
function folder(label: string): string {
  const f = mkdtempSync(join(tmpdir(), `loop-start-${label}-`));
  folders.push(f);
  return f;
}
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

/** A start's world: its folders, its records, its stdout and each report the command was given. */
function world(lockFolder = folder('locks'), stateDir = folder('state')) {
  const reports = join(folder('reports'), 'reports.jsonl');
  const out: string[] = [];
  const events = folder('events');
  const deps: StartDeps = {
    stateDir,
    account: ACCOUNT,
    set: SET,
    reportCommand: [process.execPath, '-e', "require('fs').appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + '\\n')", reports],
    writer: new EventWriter(events, () => NOW),
    out: { write: (t: string) => out.push(t) },
    now: () => NOW,
    facts: HERE,
    probe: PROBE,
    lockFolder,
  };
  const kinds = (): string[] => readMonth(events, '2026-12').lines.flatMap((l) => (l.kind === 'event' ? [l.event.kind] : []));
  const reported = (): string[][] => (existsSync(reports) ? readFileSync(reports, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []);
  return { deps, out, kinds, reported, lockFolder, stateDir };
}

const stateWith = (hold: MakerState['hold'], account: Address = ACCOUNT): MakerState => ({ account, reservations: [], fills: [], cursor: { next: 80_000_000n, day: '2026-12-08' }, finalSeen: null, hold, capTrip: null, settled: [] });

describe('a start', () => {
  it('with no records takes both locks and starts held: a random hold id, its fills to be read from the deploy block, saved before any pass', () => {
    const w = world();
    const answer = startMaker(w.deps);
    expect(answer).toMatchObject({ kind: 'started', records: 'none', accountLock: { generation: 1 }, stateLock: { generation: 1 } });
    if (answer.kind !== 'started') return;
    const hold = answer.state.hold;
    expect(hold?.lastRead).toBeNull();
    expect(isHoldId(hold?.id ?? '')).toBe(true);
    expect(answer.state.cursor).toEqual({ next: DEPLOY_BLOCK, day: utcDay(NOW) });
    expect(loadState(w.stateDir)).toEqual({ kind: 'state', state: answer.state });
    expect(w.kinds()).toEqual(['started']);
    expect(w.out).toEqual([`started: ${ACCOUNT}, account lock generation 1, records none, held as ${hold?.id}\n`]);
    expect(readdirSync(w.lockFolder)).toEqual([`${ACCOUNT}.1`]);
  });

  it('is refused by a live holder of the account lock, naming its pid, host and generation on stdout and to the report command', () => {
    const locks = folder('locks');
    const first = world(locks);
    expect(startMaker(first.deps).kind).toBe('started');
    const second = world(locks);
    const answer = startMaker(second.deps);
    expect(answer).toMatchObject({ kind: 'refused', reason: 'accountLock' });
    const line = `the account lock ${ACCOUNT} in ${locks} is held by pid ${process.pid} on made-up-box at generation 1 (livePid)`;
    expect(second.out).toEqual([`start refused: ${line}\n`]);
    expect(second.reported()).toEqual([['start refused', line]]);
    expect(second.kinds()).toEqual(['startRefused', 'reported']);
    expect(existsSync(join(second.stateDir, STATE_FILE))).toBe(false);
    expect(readdirSync(locks)).toEqual([`${ACCOUNT}.1`]);
  });

  it('is refused by a live holder of the state folder\'s lock, and the account lock\'s generation it took stays', () => {
    const state = folder('state');
    expect(startMaker(world(folder('locks'), state).deps).kind).toBe('started');
    const second = world(folder('locks'), state);
    expect(startMaker(second.deps)).toMatchObject({ kind: 'refused', reason: 'stateLock', answer: { reason: 'liveHolder', generation: 1 } });
    expect(readdirSync(second.lockFolder)).toEqual([`${ACCOUNT}.1`]);
  });

  it('with records found uses them as they are, and keeps a hold in them under its own id', () => {
    const w = world();
    const held = stateWith({ id: 'cd'.repeat(16), lastRead: 'noOperation: no operation yet' });
    saveState(w.stateDir, held);
    expect(startMaker(w.deps)).toMatchObject({ kind: 'started', records: 'found', state: held });
    const v = world();
    saveState(v.stateDir, stateWith(null));
    expect(startMaker(v.deps)).toMatchObject({ kind: 'started', records: 'found', state: { hold: null, cursor: { next: 80_000_000n } } });
  });

  it('with records that do not read back starts held, and keeps those records beside the new state under the hold\'s id', () => {
    const w = world();
    writeFileSync(join(w.stateDir, STATE_FILE), '{"format":"ospex-mm-v3-state-1","acount":"0x"}');
    const answer = startMaker(w.deps);
    expect(answer).toMatchObject({ kind: 'started', records: 'unreadable' });
    if (answer.kind !== 'started') return;
    const id = answer.state.hold?.id ?? '';
    expect(readFileSync(join(w.stateDir, `${STATE_FILE}.unreadable-${id}`), 'utf8')).toBe('{"format":"ospex-mm-v3-state-1","acount":"0x"}');
    expect(answer.state.cursor.next).toBe(DEPLOY_BLOCK);
  });

  it('is refused by another account\'s records, and leaves them as they are', () => {
    const w = world();
    saveState(w.stateDir, stateWith(null, addr(0xa2)));
    const before = readFileSync(join(w.stateDir, STATE_FILE), 'utf8');
    expect(startMaker(w.deps)).toMatchObject({ kind: 'refused', reason: 'otherAccount', account: addr(0xa2) });
    expect(readFileSync(join(w.stateDir, STATE_FILE), 'utf8')).toBe(before);
    expect(w.reported()).toEqual([['start refused', `the state folder ${w.stateDir} holds the records of ${addr(0xa2)}, not ${ACCOUNT}`]]);
  });
});
