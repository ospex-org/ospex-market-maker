import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import type { Fill } from '../../chain/index.js';
import { fillIdentity } from '../../policy/ledger.js';
import { dayFileName, EventWriter, readMonth } from '../../records/index.js';
import { QUOTE_LOOKBACK_DAYS } from '../../records/quote.js';
import {
  decodeState,
  encodeState,
  fillEvent,
  fillLineWriter,
  loadState,
  loggedFillIdentities,
  recordDropped,
  recordFills,
  recordThenPost,
  saveState,
  STATE_FILE,
  type FillDeps,
  type MakerState,
} from './index.js';

/** Made-up accounts and a made-up market contract, one repeated digit each. */
const MAKER: Address = '0x8888888888888888888888888888888888888888';
const BETTOR: Address = '0x7777777777777777777777777777777777777777';
const SPREAD: Address = '0x3333333333333333333333333333333333333333';

/** The fixed clock of these cases. */
const NOW = '2026-12-02T01:50:00.000Z';

/** The fills cursor before the cases' reads: the first block not yet read. */
const CURSOR = 1_000n;

const hashOf = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

function fill(blockNumber: bigint, blockSalt: number, orderSalt: number, change: Partial<Fill> = {}): Fill {
  return {
    blockNumber,
    blockHash: hashOf(blockSalt),
    transactionHash: hashOf(0x7000 + orderSalt),
    logIndex: 0,
    orderHash: hashOf(orderSalt),
    maker: MAKER,
    taker: BETTOR,
    gameId: 429n,
    marketId: 7n,
    scorer: SPREAD,
    lineTicks: -65,
    makerPositionType: 0,
    oddsTick: 199,
    makerRisk: 9_900n,
    takerRisk: 9_801n,
    orderRiskAmount: 100_000n,
    nonce: 2n ** 128n + 5n,
    expiry: 1_796_176_559n,
    orderMinFill: 0n,
    ...change,
  };
}

function emptyState(): MakerState {
  return { account: MAKER, reservations: [], fills: [], cursor: { next: CURSOR, day: '2026-12-02' }, finalSeen: null, hold: null, capTrip: null, settled: [] };
}

function fullState(): MakerState {
  return {
    account: MAKER,
    reservations: [
      {
        orderHash: hashOf(1),
        account: MAKER,
        gameId: 429n,
        scorer: SPREAD,
        lineTicks: -65,
        positionType: 0,
        oddsTick: 199,
        riskAmount: 100_000n,
        nonce: 2n ** 128n + 5n,
        expiry: 1_796_176_559n,
        minFill: 0n,
        state: 'handedOff',
        courierBlockAfterStop: 81_234_570n,
        handOffTx: hashOf(0xc1),
        handOffFinal: false,
      },
    ],
    fills: [{ fill: fill(1_001n, 0xb1, 1), canonical: false }],
    cursor: { next: 1_002n, day: '2026-12-02' },
    finalSeen: { number: 999n, hash: hashOf(0xf9) },
    hold: { id: 'hold-1', lastRead: 'pending' },
    capTrip: { threshold: 50_000_000n, matchedAtTrip: 50_040_000n, residualAtTrip: 7_900_000n, tripBlockNumber: 1_001n, tripBlockHash: hashOf(0xb1), allotments: [{ key: `429:${SPREAD}:0`, amount: 100_000n }] },
    settled: [{ gameId: 428n }],
  };
}

/** A state folder with its event log and the fill steps' needs; `crashOnSave` makes the next save fail, as a stop there would. */
function rig(): { dir: string; deps: FillDeps; crashOnSave: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'state-'));
  let crash = false;
  const deps: FillDeps = {
    writer: new EventWriter(dir, () => new Date(NOW)),
    logged: new Set(),
    now: () => new Date(NOW),
    save: (state) => {
      if (crash) {
        crash = false;
        throw new Error('the process stopped before the state was saved');
      }
      saveState(dir, state);
    },
  };
  return { dir, deps, crashOnSave: () => (crash = true) };
}

/** A restart: the state read back from disk, and the log's fill identities from the cursor's day. */
function restart(dir: string): { state: MakerState; deps: FillDeps } {
  const loaded = loadState(dir);
  if (loaded.kind !== 'state') throw new Error(`no state: ${loaded.kind}`);
  const deps: FillDeps = {
    writer: new EventWriter(dir, () => new Date(NOW)),
    logged: loggedFillIdentities(dir, loaded.state.cursor.day, '2026-12-02'),
    now: () => new Date(NOW),
    save: (state) => saveState(dir, state),
  };
  return { state: loaded.state, deps };
}

/** The log's fill lines, counted by identity: the census the fills are checked against. */
function logCensus(dir: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of readMonth(dir, '2026-12').lines) {
    if (line.kind === 'event' && line.event.kind === 'fill' && typeof line.event.identity === 'string') out.set(line.event.identity, (out.get(line.event.identity) ?? 0) + 1);
  }
  return out;
}

describe('every fill is in the record once, the event before the cursor', () => {
  const read = [fill(CURSOR, 0xa0, 1), fill(CURSOR + 1n, 0xb1, 2)];
  const census = read.map(fillIdentity);

  it('a stop after the events are durable and before the cursor moves: the reread adds no second line, and loses none', () => {
    const { dir, deps, crashOnSave } = rig();
    saveState(dir, emptyState());
    crashOnSave();
    expect(() => recordFills(emptyState(), read, CURSOR + 2n, deps)).toThrow(/stopped before the state was saved/);
    expect(restart(dir).state.cursor.next).toBe(CURSOR);
    const again = restart(dir);
    const after = recordFills(again.state, read, CURSOR + 2n, again.deps);
    expect(after.fills.map((s) => [fillIdentity(s.fill), s.canonical])).toEqual(census.map((id) => [id, true]));
    expect(logCensus(dir)).toEqual(new Map(census.map((id) => [id, 1])));
    expect(restart(dir).state.cursor.next).toBe(CURSOR + 2n);
  });

  it('a stop after the cursor moves and before the next fill’s event: the next read writes that fill once', () => {
    const { dir, deps } = rig();
    saveState(dir, emptyState());
    recordFills(emptyState(), read, CURSOR + 2n, deps);
    const late = fill(CURSOR + 2n, 0xc2, 3);
    const brokenDir = join(dir, 'broken');
    const broken: FillDeps = { ...deps, writer: new EventWriter(brokenDir, () => new Date(NOW)) };
    mkdirSync(join(brokenDir, dayFileName('2026-12-02')));
    expect(() => recordFills(restart(dir).state, [late], CURSOR + 3n, broken)).toThrow(/EISDIR/);
    const again = restart(dir);
    expect(again.state.cursor.next).toBe(CURSOR + 2n);
    recordFills(again.state, [late], CURSOR + 3n, again.deps);
    expect(logCensus(dir)).toEqual(new Map([...census, fillIdentity(late)].map((id) => [id, 1])));
  });

  it('the block at the cursor is read, and a read that returns the cursor unchanged writes nothing', () => {
    const { dir, deps } = rig();
    const at = recordFills(emptyState(), [fill(CURSOR, 0xa0, 1)], CURSOR + 1n, deps);
    expect(logCensus(dir).get(fillIdentity(fill(CURSOR, 0xa0, 1)))).toBe(1);
    const unchanged = recordFills(at, [], CURSOR + 1n, deps);
    expect(unchanged.cursor.next).toBe(CURSOR + 1n);
    expect(readMonth(dir, '2026-12').lines).toHaveLength(1);
  });

  it('a block dropped and its transaction included again: the orphan is kept and marked, one active canonical fill', () => {
    const { dir, deps } = rig();
    const first = recordFills(emptyState(), read, CURSOR + 2n, deps);
    const dropped = recordDropped(first, CURSOR, (n) => n <= CURSOR, deps);
    expect(dropped.cursor.next).toBe(CURSOR + 1n);
    const included = fill(CURSOR + 1n, 0xb2, 2);
    const after = recordFills(dropped, [included], CURSOR + 2n, deps);
    expect(after.fills.map((s) => [fillIdentity(s.fill), s.canonical])).toEqual([
      [census[0], true],
      [census[1], false],
      [fillIdentity(included), true],
    ]);
    const kinds = readMonth(dir, '2026-12').lines.map((l) => (l.kind === 'event' ? `${l.event.kind}:${String(l.event.identity)}` : l.why));
    expect(kinds).toEqual([`fill:${census[0]}`, `fill:${census[1]}`, `fillMarked:${census[1]}`, `fill:${fillIdentity(included)}`]);
  });
});

/** A fair chance as a `quoteSigned` line writes it: −110 against −110, 110·210 = 23,100 over 46,200. */
const FAIR = { n: '23100', d: '46200' };

/** What the pass first observed, as the fill lines' writer is given it: the fill's identity stands in; the reading's own cases are the pass's. */
const observed = (f: Fill): { seen: string } => ({ seen: fillIdentity(f) });

/** The event log of a state folder on the cases' fixed clock. */
const writerAt = (dir: string): EventWriter => new EventWriter(dir, () => new Date(NOW));

describe('a fill’s line through the pass’s writer: its quote’s fair chance from the log', () => {
  it('each line adds the quote’s fair chance as its line holds it, or why there is none, to the line it writes today; every line is written, the cursor moves, and another kind is written as it is', () => {
    const { dir, deps } = rig();
    saveState(dir, emptyState());
    const signed = fill(CURSOR, 0xa0, 1);
    const unreadable = fill(CURSOR, 0xa0, 2, { logIndex: 1 });
    const absent = fill(CURSOR, 0xa0, 3, { logIndex: 2 });
    const read = [signed, unreadable, absent];
    writerAt(dir).write('quoteSigned', { orderHash: signed.orderHash, fair: FAIR });
    writerAt(dir).write('quoteSigned', { orderHash: unreadable.orderHash, fair: { n: '23100' } });
    const port = fillLineWriter(writerAt(dir), read, observed, new Date(NOW));
    const after = recordFills(emptyState(), read, CURSOR + 1n, { ...deps, writer: port });
    const lines = readMonth(dir, '2026-12').lines.flatMap((l) => (l.kind === 'event' && l.event.kind === 'fill' ? [l.event] : []));
    expect(lines).toEqual([
      { at: NOW, kind: 'fill', ...fillEvent(signed), quoteFair: FAIR, firstObserved: observed(signed) },
      { at: NOW, kind: 'fill', ...fillEvent(unreadable), quoteFair: { unavailable: 'quoteFairUnreadable' }, firstObserved: observed(unreadable) },
      { at: NOW, kind: 'fill', ...fillEvent(absent), quoteFair: { unavailable: 'quoteNotInLog', daysLookedBack: QUOTE_LOOKBACK_DAYS }, firstObserved: observed(absent) },
    ]);
    expect(restart(dir).state.cursor.next).toBe(CURSOR + 1n);
    recordDropped(after, CURSOR - 1n, () => false, { ...deps, writer: port });
    const marked = readMonth(dir, '2026-12').lines.flatMap((l) => (l.kind === 'event' && l.event.kind === 'fillMarked' ? [l.event] : []));
    expect(marked).toEqual(read.map((f) => ({ at: NOW, kind: 'fillMarked', identity: fillIdentity(f), canonical: false, commonCut: (CURSOR - 1n).toString() })));
  });

  it('a day file of the month before that the lookup cannot decompress: the read throws before the fill’s line is written and before the state is saved, as a refused write does; with the file moved aside, the same read records the fill once and the cursor moves', () => {
    const { dir, deps } = rig();
    saveState(dir, emptyState());
    const f = fill(CURSOR, 0xa0, 1);
    const broken = join(dir, `${dayFileName('2026-11-30')}.gz`);
    writeFileSync(broken, 'not gzip');
    const port = () => fillLineWriter(writerAt(dir), [f], observed, new Date(NOW));
    expect(() => recordFills(emptyState(), [f], CURSOR + 1n, { ...deps, writer: port() })).toThrow(/incorrect header check/);
    expect([logCensus(dir).size, restart(dir).state.cursor.next]).toEqual([0, CURSOR]);
    renameSync(broken, join(dir, 'moved-aside.gz'));
    const again = restart(dir);
    recordFills(again.state, [f], CURSOR + 1n, { ...again.deps, writer: port() });
    expect([logCensus(dir), restart(dir).state.cursor.next]).toEqual([new Map([[fillIdentity(f), 1]]), CURSOR + 1n]);
  });

  it('a fill line whose identity is not one of the read the writer was given: it throws, naming the identity, before that line is written and before the cursor moves', () => {
    const { dir, deps } = rig();
    saveState(dir, emptyState());
    const given = fill(CURSOR, 0xa0, 1);
    const other = fill(CURSOR, 0xa0, 2, { logIndex: 1 });
    const port = fillLineWriter(writerAt(dir), [given], observed, new Date(NOW));
    expect(() => recordFills(emptyState(), [other], CURSOR + 1n, { ...deps, writer: port })).toThrow(`fill line: identity ${fillIdentity(other)} is not a fill of the read`);
    expect([logCensus(dir).size, restart(dir).state.cursor.next]).toEqual([0, CURSOR]);
  });
});

describe('a quote’s event before its post', () => {
  const quote = { orderHash: hashOf(1), account: MAKER, gameId: '429', scorer: SPREAD, lineTicks: -65, positionType: 0, oddsTick: 199, riskAmount: '100000', nonce: (2n ** 128n + 5n).toString(), expiry: '1796176559', minFill: '0' };

  it('the first quote’s event, its ten fields and the nonce a decimal string, is on disk when its post is sent; no signature is in it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-'));
    const writer = new EventWriter(dir, () => new Date(NOW));
    const seenAtPost = await recordThenPost(writer, quote, async () => readFileSync(join(dir, dayFileName('2026-12-02')), 'utf8'));
    expect(JSON.parse(seenAtPost)).toEqual({ at: NOW, kind: 'quoteSigned', ...quote });
    expect(seenAtPost).not.toMatch(/signature/i);
  });

  it('a disk-write failure: the post is never sent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-'));
    const writer = new EventWriter(dir, () => new Date(NOW));
    mkdirSync(join(dir, dayFileName('2026-12-02')));
    let posted = 0;
    await expect(recordThenPost(writer, quote, async () => (posted += 1))).rejects.toThrow();
    expect(posted).toBe(0);
  });
});

describe('the state file read back', () => {
  it('written whole and read back the same, with no temporary file left', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-'));
    saveState(dir, fullState());
    expect(loadState(dir)).toEqual({ kind: 'state', state: fullState() });
    expect(readdirSync(dir)).toEqual([STATE_FILE]);
    if (process.platform !== 'win32') expect(statSync(join(dir, STATE_FILE)).mode & 0o777).toBe(0o600);
  });

  it('its keys in another order, at every level, read the same', () => {
    const reversed = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reversed);
      if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversed(v)]));
      return value;
    };
    const text = JSON.stringify(reversed(JSON.parse(encodeState(fullState()))));
    expect(text).not.toBe(encodeState(fullState()));
    expect(decodeState(text)).toEqual(fullState());
  });

  it.each([
    ['a top-level key misnamed', (s: Record<string, unknown>) => ({ ...s, cursor: undefined, cursors: s.cursor }), /unknown key "cursors"/],
    ['a reservation field misnamed', (s: Record<string, unknown>) => ({ ...s, reservations: [{ ...(s.reservations as object[])[0], riskAmount: undefined, risk: '100000' }] }), /unknown key "risk"/],
    ['a key missing', (s: Record<string, unknown>) => ({ ...s, hold: undefined }), /lacks "hold"/],
    ['the hold record’s field misnamed', (s: Record<string, unknown>) => ({ ...s, hold: { id: 'hold-1', lastSeen: 'pending' } }), /hold has an unknown key "lastSeen"/],
    ['a bigint written as a number', (s: Record<string, unknown>) => ({ ...s, cursor: { next: 1002, day: '2026-12-02' } }), /cursor.next is not a decimal string/],
    ['a state no reservation has', (s: Record<string, unknown>) => ({ ...s, reservations: [{ ...(s.reservations as object[])[0], state: 'released' }] }), /not a reservation state: "released"/],
    ['another format', (s: Record<string, unknown>) => ({ ...s, format: 'ospex-mm-v2' }), /format is "ospex-mm-v2"/],
  ])('%s: refused, naming what is wrong', (_name, change, why) => {
    const text = JSON.stringify(change(JSON.parse(encodeState(fullState())) as Record<string, unknown>));
    expect(decodeState(text)).toMatch(why);
  });

  it('no file is no state; a file that is not a state is unreadable, with why', () => {
    const dir = mkdtempSync(join(tmpdir(), 'state-'));
    expect(loadState(dir)).toEqual({ kind: 'none' });
    writeFileSync(join(dir, STATE_FILE), '{"format":');
    expect(loadState(dir)).toMatchObject({ kind: 'unreadable', detail: expect.stringMatching(/not JSON/) });
  });
});
