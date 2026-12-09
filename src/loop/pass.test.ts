import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { orderHash, packNonce, type OspexOrder } from '@ospex/rules';
import { getAddress, keccak256, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, describe, expect, it } from 'vitest';

import type { BettingSet, BlockRef, Cut, LineKey } from '../chain/index.js';
import type { CourierCode, GameBookAnswer, OrderRecord, PostAnswer, RecordAnswer, StatusAnswer, StopAnswer } from '../courier/index.js';
import type { Instant, OddsAnswer } from '../feed/index.js';
import { EventWriter, type EventKind } from '../records/index.js';
import { parseSettings } from '../settings/index.js';
import type { MakerState, StoredReservation } from '../state/v3/index.js';
import { Episodes } from './episodes.js';
import { freshMemory, runPass, type CourierPort, type LoopMemory, type PassDeps, type PassReport } from './pass.js';
import type { ReadResult } from './reads.js';

const addr = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const hashOf = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/** A made-up signature for the courier's records: the fake courier keeps none it is sent. */
const SIG: Hex = `0x${'ab'.repeat(65)}`;

/** A key made up for this test from its label, holding nothing on any chain. */
const MAKER = privateKeyToAccount(keccak256(toBytes('loop pass test maker, holds nothing')));
const ACCOUNT = MAKER.address;
const COMMIT: Hex = `0x${'0d'.repeat(20)}`;
const CHAIN_ID = 31337;

const SET: BettingSet = {
  entry: 2n,
  status: 'live',
  chainId: CHAIN_ID,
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
  deployBlock: 1n,
  readAt: { number: 1n, hash: hashOf(1n), parentHash: hashOf(0n), timestamp: 1n },
};

/** Game 429's written start, 8:00:00 PM CT on Tue 12/1, and the first read at 7:45:59 PM. */
const START = 1796176800n;
const H_TIME = 1796175959n;
const GAME = 429n;
const SPREAD_65: LineKey = { gameId: GAME, scorer: SET.spread, lineTicks: -65 };

const instant = (seconds: bigint): Instant => ({ served: new Date(Number(seconds) * 1_000).toISOString(), epochMicros: seconds * 1_000_000n });

/** What the chain and the feed say at one pass. */
interface World {
  H: bigint;
  hTime: bigint;
  home: number;
  away: number;
  balance?: bigint;
}

function readOf(passId: number, w: World): ReadResult {
  const H: BlockRef = { number: w.H, hash: hashOf(w.H), parentHash: hashOf(w.H - 1n), timestamp: w.hTime };
  const cut: Cut = {
    H,
    finalTip: H,
    openGames: [{ gameId: GAME, status: 2, start: START, window: 0n, day7Clock: 0n, disputedAt: 0n, league: 'nba', date: START }],
    openTotal: 1n,
    offList: [],
    balance: w.balance ?? 10_000_000n,
    allowance: 1_000_000_000n,
    versionAtH: 0n,
    versionAtFinalTip: 0n,
    registered: true,
    lines: [
      {
        line: SPREAD_65,
        marketId: 1n,
        held: 0n,
        positions: [
          { risk: 0n, profit: 0n, side: 0, claimed: false },
          { risk: 0n, profit: 0n, side: 1, claimed: false },
        ],
      },
    ],
    floors: [{ line: SPREAD_65, floor: 0n }],
  };
  const at = { upstreamLastUpdated: instant(w.hTime), pollCapturedAt: instant(w.hTime), changedAt: instant(w.hTime) };
  const odds: OddsAnswer = { kind: 'odds', status: 200, gameId: '9001', moneyline: null, spread: { at, homeLine: -6.5, awayLine: 6.5, homeOddsAmerican: w.home, awayOddsAmerican: w.away }, total: null };
  return {
    passId,
    H,
    F: H,
    finalTip: H,
    cut,
    identities: [],
    ties: [
      {
        kind: 'tied',
        gameId: GAME,
        key: '9001',
        chain: { gameId: '429', status: 2, start: START.toString(), league: 'nba', home: 'Home Team', away: 'Away Team', date: START.toString(), hints: [{ seat: 3, id: '9001' }], reporters: [] },
        feed: { league: 'nba', home: 'Home Team', away: 'Away Team', gameMatchTime: instant(START).served, feedIds: { seat2: null, seat3: '9001' } },
      },
    ],
    matchTimes: [{ gameId: GAME, matchTime: instant(START) }],
    odds: [{ gameId: GAME, answer: odds }],
    candidates: [SPREAD_65],
    matched: [],
    skipped: [],
    cursorNext: 1n,
    blocks: [],
  };
}

/** The courier's answers, each queue used first, then its default. */
interface Script {
  posts: PostAnswer[];
  stops: StopAnswer[];
  records: RecordAnswer[];
  /** The courier's block: each admitted post's received block, and each page's block. */
  block: bigint;
}

function recordOf(order: OspexOrder, block: bigint): OrderRecord {
  return {
    orderHash: orderHash(order, CHAIN_ID, SET.matching),
    role: 'rest',
    state: 'resting',
    recordNumber: 1,
    receivedAt: '2026-12-02T01:46:00.000Z',
    receivedBlock: { number: block, hash: hashOf(block) },
    chainTime: H_TIME,
    order,
    signature: SIG,
    marketKey: hashOf(77n),
    ended: null,
    endedAt: null,
    endedBlock: null,
    bet: null,
  };
}

/** A pass's world, with everything it called and wrote in one order. */
class Rig {
  readonly log: string[] = [];
  readonly script: Script = { posts: [], stops: [], records: [], block: 1001n };
  readonly posted: Array<{ hash: Hex; signature: Hex }> = [];
  readonly stopped: Hex[][] = [];
  state: MakerState = { account: ACCOUNT, reservations: [], fills: [], cursor: { next: 1n, day: '2026-12-02' }, finalSeen: null, hold: null, capTrip: null };
  memory: LoopMemory = freshMemory();
  readonly deps: PassDeps;
  world: World = { H: 1000n, hTime: H_TIME, home: -115, away: -105 };

  constructor(folder: string) {
    const log = this.log;
    class LoggedWriter extends EventWriter {
      override write(kind: EventKind, payload: Record<string, unknown> = {}): void {
        log.push(`event:${kind}`);
        super.write(kind, payload);
      }
    }
    const writer = new LoggedWriter(folder);
    const courier: CourierPort = {
      status: async (): Promise<StatusAnswer> => ({
        kind: 'status',
        status: 200,
        set: { ...SET, signpost: addr(20), entryId: 2n, commit: COMMIT, readAt: { number: 1n, hash: hashOf(1n) } },
        reporters: [],
      }),
      post: async (_role, order, signature): Promise<PostAnswer> => {
        const hash = orderHash(order, CHAIN_ID, SET.matching);
        log.push(`post:${hash}`);
        this.posted.push({ hash, signature });
        return this.script.posts.shift() ?? { kind: 'admitted', status: 201, record: recordOf(order, this.script.block) };
      },
      stop: async (_account, hashes): Promise<StopAnswer> => {
        log.push(`stop:${hashes.length}`);
        this.stopped.push([...hashes]);
        return this.script.stops.shift() ?? { kind: 'answered', status: 200, results: hashes.map((hash) => ({ hash, status: 'stopped' as const, handOff: null })) };
      },
      record: async (hash): Promise<RecordAnswer> => {
        log.push(`record:${hash}`);
        return this.script.records.shift() ?? { kind: 'unknown', status: 404 };
      },
      bookGame: async (gameId): Promise<GameBookAnswer> => {
        log.push('page');
        const block = { number: this.script.block, hash: hashOf(this.script.block), time: H_TIME };
        return { kind: 'page', status: 200, gameId, block, final: block, markets: [], bound: 100, more: false, next: null, limit: 100 };
      },
    };
    this.deps = {
      settings: parseSettings({ signpost: { entry: 2 }, nodeUrl: 'https://made-up-node.invalid/', courierUrl: 'https://made-up-courier.invalid/', feedUrl: 'https://made-up-feed.invalid/', account: ACCOUNT, keystorePath: 'made-up/keystore.json', chainId: CHAIN_ID }),
      set: SET,
      signer: { address: ACCOUNT, signTypedData: (args) => MAKER.signTypedData(args) },
      courier,
      read: async (input) => ({ kind: 'read', result: readOf(input.passId, this.world), elapsedMs: 1 }),
      writer,
      episodes: new Episodes(writer, null, () => 0, { write: () => true }),
      save: (s) => {
        this.state = s;
      },
      logged: new Set(),
      now: () => new Date(Number(this.world.hTime) * 1_000),
      monotonic: () => 0,
      out: { write: () => true },
    };
  }

  async pass(world: Partial<World> = {}): Promise<PassReport> {
    this.world = { ...this.world, ...world };
    const { state, report } = await runPass(this.state, this.memory, this.deps);
    this.state = state;
    return report;
  }

  count(entry: string): number {
    return this.log.filter((l) => l === entry).length;
  }

  states(): Array<[number, StoredReservation['state']]> {
    return this.state.reservations.map((r) => [r.oddsTick, r.state]);
  }
}

const folders: string[] = [];
function rig(): Rig {
  const folder = mkdtempSync(join(tmpdir(), 'loop-pass-'));
  folders.push(folder);
  return new Rig(folder);
}
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

const refusedPost = (code: CourierCode): PostAnswer => ({ kind: 'refused', status: 422, code });

describe('a pass', () => {
  it('signs both sides of the spread at −115 and −105, at 199 and 208, a dime each, records both before the first post, and both go live', async () => {
    const r = rig();
    const report = await r.pass();
    expect(report).toMatchObject({ kind: 'complete', signed: 2, posted: 2, waitFor: null });
    const firstPost = r.log.findIndex((l) => l.startsWith('post:'));
    expect(r.log.slice(0, firstPost).filter((l) => l === 'event:quoteSigned').length).toBe(2);
    const [home, away] = r.state.reservations;
    expect(r.states()).toEqual([
      [199, 'live'],
      [208, 'live'],
    ]);
    expect(home).toMatchObject({ positionType: 0, riskAmount: 100_000n, expiry: 1796176559n, nonce: packNonce(0n, 0, H_TIME), minFill: 0n, lineTicks: -65 });
    expect(away).toMatchObject({ positionType: 1, riskAmount: 100_000n, expiry: 1796176559n });
    expect(r.memory.watermark).toBe(1001n);
  });

  it('signs nothing from a header behind the courier block it has seen, keeps every reservation, and signs nothing new at the same numbers once caught up', async () => {
    const r = rig();
    await r.pass();
    const before = r.state.reservations;
    const report = await r.pass({ H: 1000n });
    expect(report.kind).toBe('incomplete');
    expect(r.state.reservations).toEqual(before);
    const caught = await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(caught).toMatchObject({ kind: 'complete', signed: 0, stopped: 0 });
    expect(r.count('event:quoteSigned')).toBe(2);
  });

  it('on a move stops both quotes, signs nothing while they still count, and names the page block; the immediate pass at that block posts 195 and 213', async () => {
    const r = rig();
    await r.pass();
    r.script.block = 1003n;
    const moved = await r.pass({ H: 1001n, hTime: H_TIME + 30n, home: -120, away: 100 });
    expect(moved).toMatchObject({ kind: 'complete', stopped: 2, signed: 0, waitFor: 1003n });
    expect(r.stopped).toEqual([r.state.reservations.map((x) => x.orderHash)]);
    expect(r.state.reservations.map((x) => [x.state, x.courierBlockAfterStop])).toEqual([
      ['stopped', 1003n],
      ['stopped', 1003n],
    ]);
    const early = await r.pass({ H: 1002n, hTime: H_TIME + 32n });
    expect(early.kind).toBe('incomplete');
    const immediate = await r.pass({ H: 1003n, hTime: H_TIME + 34n });
    expect(immediate).toMatchObject({ kind: 'complete', signed: 2, posted: 2 });
    expect(r.states()).toEqual([
      [195, 'live'],
      [213, 'live'],
    ]);
    expect(r.state.reservations.map((x) => [x.riskAmount, x.expiry])).toEqual([
      [100_000n, H_TIME + 34n + 600n],
      [100_000n, H_TIME + 34n + 600n],
    ]);
  });

  it('keeps a post with no answer counted, reads it back by hash, and on a 404 posts the same signature again under the same hash', async () => {
    const r = rig();
    const lost: PostAnswer = { kind: 'unresolved', status: null, code: null, detail: 'the connection closed' };
    r.script.posts.push(lost, lost);
    const first = await r.pass();
    expect(first).toMatchObject({ signed: 2, posted: 0 });
    expect(r.states()).toEqual([
      [199, 'unresolved'],
      [208, 'unresolved'],
    ]);
    const hashes = r.state.reservations.map((x) => x.orderHash);
    await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(r.count('event:quoteSigned')).toBe(2);
    expect(r.posted.map((p) => p.hash)).toEqual([...hashes, ...hashes]);
    expect(r.states()).toEqual([
      [199, 'live'],
      [208, 'live'],
    ]);
  });

  it('after a restart, leaves a post with no answer and a 404 unresolved, counted, and signs nothing on its market', async () => {
    const r = rig();
    const lost: PostAnswer = { kind: 'unresolved', status: null, code: null, detail: 'the connection closed' };
    r.script.posts.push(lost, lost);
    await r.pass();
    r.memory = freshMemory();
    const report = await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(report).toMatchObject({ kind: 'complete', signed: 0, posted: 0 });
    expect(r.states()).toEqual([
      [199, 'unresolved'],
      [208, 'unresolved'],
    ]);
    expect(r.posted.length).toBe(2);
  });

  it('after an EXPIRED refusal counts nothing for the side, signs it again only from a newer header', async () => {
    const r = rig();
    r.script.posts.push(refusedPost('EXPIRED'), refusedPost('EXPIRED'));
    const lost = await r.pass();
    expect(lost).toMatchObject({ signed: 2, posted: 0 });
    expect(r.state.reservations).toEqual([]);
    const same = await r.pass();
    expect(same.signed).toBe(0);
    const newer = await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(newer).toMatchObject({ signed: 2, posted: 2 });
  });

  it('records a refused stop, keeps its hash counted and stopping, and never sends it in a stop again', async () => {
    const r = rig();
    await r.pass();
    const [home, away] = r.state.reservations.map((x) => x.orderHash);
    if (home === undefined || away === undefined) throw new Error('the first pass made no two quotes');
    r.script.stops.push({
      kind: 'answered',
      status: 200,
      results: [
        { hash: home, status: 'refused', code: 'UNKNOWN_ORDER' },
        { hash: away, status: 'stopped', handOff: null },
      ],
    });
    await r.pass({ H: 1001n, hTime: H_TIME + 30n, home: -120, away: 100 });
    expect(r.states()).toEqual([
      [199, 'stopping'],
      [208, 'stopped'],
    ]);
    await r.pass({ H: 1002n, hTime: H_TIME + 32n, home: -120, away: 100 });
    expect(r.stopped.length).toBe(1);
    expect(r.state.reservations.map((x) => x.orderHash)).toEqual([home]);
    expect(r.count('event:quoteSigned')).toBe(2);
  });

  it('signs nothing when the balance cannot cover a dime, writes the hold once, and signs once the balance covers it', async () => {
    const r = rig();
    const held = await r.pass({ balance: 99_999n });
    expect(held.signed).toBe(0);
    await r.pass({ H: 1001n, hTime: H_TIME + 2n, balance: 99_999n });
    expect(r.count('event:held')).toBe(1);
    const covered = await r.pass({ H: 1002n, hTime: H_TIME + 4n, balance: 100_000n });
    expect(covered).toMatchObject({ signed: 2, posted: 2 });
    expect(r.count('event:held')).toBe(2);
  });
});
