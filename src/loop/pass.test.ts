import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { orderHash, packNonce, type OspexOrder } from '@ospex/rules';
import { getAddress, keccak256, parseUnits, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, describe, expect, it } from 'vitest';

import type { BettingSet, BlockRef, Cut, Fill, LineKey } from '../chain/index.js';
import type { BookQuote, CourierCode, GameBookAnswer, MarketBookAnswer, OrderRecord, PostAnswer, RecordAnswer, SidePage, StatusAnswer, StopAnswer } from '../courier/index.js';
import type { Instant, OddsAnswer } from '../feed/index.js';
import { OPERATION_FORMAT, type OperationRead } from '../hold/journal.js';
import { cancelAllInput } from '../hand/build.js';
import type { HandStepFacts } from '../hold/release.js';
import { EventWriter, readMonth, type EventKind } from '../records/index.js';
import { parseSettings } from '../settings/index.js';
import { recordFills, type MakerState, type StoredReservation } from '../state/v3/index.js';
import { Episodes } from './episodes.js';
import { fillLines, freshMemory, runPass, stopEverything, type CourierPort, type LoopMemory, type PassDeps, type PassReport } from './pass.js';
import type { ReadInput, ReadResult } from './reads.js';
import { OUTCOME, type OutcomeRead } from './settle.js';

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
  /** The account's version at H and at the final tip; both 0 unless a case sets them. */
  versionAtH?: bigint;
  versionAtFinalTip?: bigint;
  /** The final tip's number, where it is below H. */
  finalTip?: bigint;
  /** The hold's operation as the node answers for it at this cut. */
  handStep?: HandStepFacts | null;
  /** The handed-off Crosses the node shows final at this cut. */
  handOffsFinal?: Hex[];
  /** Tracked games off the open list, with their status at H. */
  offList?: Array<{ gameId: bigint; status: number }>;
  /** The settling markets' outcomes at the final tip. */
  outcomes?: OutcomeRead[];
}

function readOf(passId: number, w: World): ReadResult {
  const H: BlockRef = { number: w.H, hash: hashOf(w.H), parentHash: hashOf(w.H - 1n), timestamp: w.hTime };
  const tip: BlockRef = w.finalTip === undefined ? H : { number: w.finalTip, hash: hashOf(w.finalTip), parentHash: hashOf(w.finalTip - 1n), timestamp: w.hTime };
  const cut: Cut = {
    H,
    finalTip: tip,
    openGames: [{ gameId: GAME, status: 2, start: START, window: 0n, day7Clock: 0n, disputedAt: 0n, league: 'nba', date: START }],
    openTotal: 1n,
    offList: w.offList ?? [],
    balance: w.balance ?? 10_000_000n,
    allowance: 1_000_000_000n,
    versionAtH: w.versionAtH ?? 0n,
    versionAtFinalTip: w.versionAtFinalTip ?? w.versionAtH ?? 0n,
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
    finalTip: tip,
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
    handStep: w.handStep ?? null,
    handOffsFinal: w.handOffsFinal ?? [],
    outcomes: w.outcomes ?? [],
  };
}

/** The courier's answers, each queue used first, then its default. */
interface Script {
  posts: PostAnswer[];
  stops: StopAnswer[];
  records: RecordAnswer[];
  /** The courier's block: each admitted post's received block, and each page's block. */
  block: bigint;
  /** The quotes the book lists on the spread at -6.5, side A, with their accounts. */
  listed: Array<{ hash: Hex; account: Address }>;
  /** How many of the next side pages cannot be read. */
  sideFails: number;
}

/** A quote the book lists, as the courier gives it. */
function listedQuote(hash: Hex, account: Address, n: number): BookQuote {
  return { orderHash: hash, account, positionType: 0, oddsTick: 199, perLot: { bettor: 100, maker: 99 }, bettorPrice: '1.99', remaining: 100_000n, payable: 99_000n, minFill: 0n, expiry: 1796176559n, recordNumber: n };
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

/**
 * A pass's world, with everything it called and wrote in one order. Unless it is made starting, its memory is a
 * process's after the start's stops are done. The pass and its event log have one clock, the world's time, so no case
 * depends on the day it is run.
 */
class Rig {
  readonly log: string[] = [];
  readonly script: Script = { posts: [], stops: [], records: [], block: 1001n, listed: [], sideFails: 0 };
  operation: OperationRead = { kind: 'none' };
  readonly reportFile: string;
  readonly printed: string[] = [];
  readonly posted: Array<{ hash: Hex; signature: Hex }> = [];
  readonly stopped: Hex[][] = [];
  readonly inputs: ReadInput[] = [];
  state: MakerState = { account: ACCOUNT, reservations: [], fills: [], cursor: { next: 1n, day: '2026-12-02' }, finalSeen: null, hold: null, capTrip: null, settled: [] };
  memory: LoopMemory = freshMemory();
  readonly deps: PassDeps;
  world: World = { H: 1000n, hTime: H_TIME, home: -115, away: -105 };

  constructor(folder: string, starting = false) {
    const log = this.log;
    this.reportFile = join(folder, 'reports.jsonl');
    if (!starting) this.memory.start.inventory = 'done';
    class LoggedWriter extends EventWriter {
      override write(kind: EventKind, payload: Record<string, unknown> = {}): void {
        log.push(`event:${kind}`);
        super.write(kind, payload);
      }
    }
    const now = (): Date => new Date(Number(this.world.hTime) * 1_000);
    const writer = new LoggedWriter(folder, now);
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
        const count = { live: this.script.listed.length, boundReached: false, marked: 0 };
        const markets = this.script.listed.length === 0 ? [] : [{ scorer: SPREAD_65.scorer, lineTicks: SPREAD_65.lineTicks, marketKey: hashOf(77n), live: { A: count, B: count } }];
        return { kind: 'page', status: 200, gameId, block, final: block, markets, bound: 100, more: false, next: null, limit: 100 };
      },
      bookMarket: async (gameId, scorer, lineTicks, side): Promise<MarketBookAnswer> => {
        log.push(`side:${side ?? '-'}`);
        if (this.script.sideFails > 0) {
          this.script.sideFails -= 1;
          return { kind: 'unresolved', status: 503, code: null, detail: 'made up' };
        }
        const block = { number: this.script.block, hash: hashOf(this.script.block), time: H_TIME };
        const quotes = side === 'A' ? this.script.listed.map((q, i) => listedQuote(q.hash, q.account, i + 1)) : [];
        const page: SidePage = { side: side ?? 'A', quotes, scanned: quotes.length, marked: 0, live: quotes.length, endedOnChain: 0, markedCancelled: 0, markedFilled: 0, endedBy: 'book', next: null, limit: 500 };
        return { kind: 'page', status: 200, gameId, market: { scorer, lineTicks, marketKey: hashOf(77n) }, block, final: block, sides: { [page.side]: page }, accounts: new Map(), bound: 500, page };
      },
    };
    const settings = parseSettings({
        signpost: { entry: 2 },
        nodeUrl: 'https://made-up-node.invalid/',
        courierUrl: 'https://made-up-courier.invalid/',
        feedUrl: 'https://made-up-feed.invalid/',
        account: ACCOUNT,
        keystorePath: 'made-up/keystore.json',
        stateDir: folder,
        chainId: CHAIN_ID,
        reportCommand: [process.execPath, '-e', "require('fs').appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + '\\n')", this.reportFile],
      });
    this.deps = {
      settings,
      set: SET,
      signer: { address: ACCOUNT, signTypedData: (args) => MAKER.signTypedData(args) },
      courier,
      read: async (input) => {
        this.inputs.push(input);
        return { kind: 'read', result: readOf(input.passId, this.world), elapsedMs: 1 };
      },
      writer,
      episodes: new Episodes(writer, settings.reportCommand, () => 0, { write: (t: string) => this.printed.push(t) }),
      journal: () => this.operation,
      save: (s) => {
        this.state = s;
      },
      logged: new Set(),
      now,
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

  /** Each report the command was given: its kind and its line. */
  reports(): string[][] {
    return existsSync(this.reportFile) ? readFileSync(this.reportFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : [];
  }

  count(entry: string): number {
    return this.log.filter((l) => l === entry).length;
  }

  states(): Array<[number, StoredReservation['state']]> {
    return this.state.reservations.map((r) => [r.oddsTick, r.state]);
  }
}

const folders: string[] = [];
function rig(starting = false): Rig {
  const folder = mkdtempSync(join(tmpdir(), 'loop-pass-'));
  folders.push(folder);
  return new Rig(folder, starting);
}
afterAll(() => {
  for (const f of folders) rmSync(f, { recursive: true, force: true });
});

const refusedPost = (code: CourierCode): PostAnswer => ({ kind: 'refused', status: 422, code });

/** A Cross a stop's hand-off names, and its bet: made up. */
const CROSS_TX: Hex = `0x${'e'.repeat(64)}`;
const CROSS_BET: Hex = `0x${'f'.repeat(64)}`;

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

  it("keeps a stop's handed-off quote counted, its Cross asked for at each read, while the node does not show the Cross final; releases it and signs on its side at the pass that does", async () => {
    const r = rig();
    await r.pass();
    const [home, away] = r.state.reservations.map((x) => x.orderHash);
    if (home === undefined || away === undefined) throw new Error('the first pass made no two quotes');
    r.script.stops.push({
      kind: 'answered',
      status: 200,
      results: [
        { hash: home, status: 'stopped', handOff: { txHash: CROSS_TX, state: 'pending', bet: CROSS_BET, block: null } },
        { hash: away, status: 'stopped', handOff: null },
      ],
    });
    r.script.block = 1003n;
    await r.pass({ H: 1001n, hTime: H_TIME + 30n, home: -120, away: 100 });
    expect(r.state.reservations.map((x) => [x.orderHash, x.state, x.handOffTx])).toEqual([
      [home, 'handedOff', CROSS_TX],
      [away, 'stopped', null],
    ]);
    await r.pass({ H: 1003n, hTime: H_TIME + 34n, home: -120, away: 100 });
    expect(r.inputs.at(-1)?.handOffTxs).toEqual([CROSS_TX]);
    expect(r.states()).toEqual([
      [199, 'handedOff'],
      [213, 'live'],
    ]);
    await r.pass({ H: 1004n, hTime: H_TIME + 36n, home: -120, away: 100, handOffsFinal: [CROSS_TX] });
    expect(r.states()).toEqual([
      [213, 'live'],
      [195, 'live'],
    ]);
    expect(r.state.reservations.map((x) => x.orderHash)).not.toContain(home);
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

/** The hold's id in these cases, and its operation's transaction B, from the account to the matching contract. */
const HOLD = 'ab'.repeat(16);
const TX_B: Hex = `0x${'b'.repeat(64)}`;
const TX_C: Hex = `0x${'c'.repeat(64)}`;
const VERSION = 0x10000000000000002n;
const RECORDED_B: OperationRead = { kind: 'recorded', n: 1, claim: { format: OPERATION_FORMAT, holdId: HOLD, n: 1, account: ACCOUNT, chainId: CHAIN_ID, matching: SET.matching }, txHash: TX_B };
const CANCEL = { hash: TX_B, from: ACCOUNT, to: SET.matching, nonce: 0n, input: cancelAllInput(ACCOUNT) };
const RECEIPT_BLOCK: BlockRef = { number: 500n, hash: hashOf(500n), parentHash: hashOf(499n), timestamp: H_TIME - 1000n };
const RECEIPT = { transactionHash: TX_B, blockHash: RECEIPT_BLOCK.hash, blockNumber: RECEIPT_BLOCK.number, status: 1 as const, logCount: 2 };
const B_STEP: HandStepFacts = { txHash: TX_B, answer: { kind: 'step', tx: CANCEL, receipt: RECEIPT, block: RECEIPT_BLOCK, versionSet: VERSION }, finality: { kind: 'final' } };
const AT_VERSION = { versionAtH: VERSION, versionAtFinalTip: VERSION };

/** A rig at a process's start, its records lost: held under HOLD, nothing read yet. */
function heldRig(): Rig {
  const r = rig(true);
  r.script.block = 1000n;
  r.state = { ...r.state, hold: { id: HOLD, lastRead: null } };
  return r;
}

describe('a start\'s stops', () => {
  it('stop every quote the records hold live and every hash the book lists for the account, in one stop, before any post; the next pass signs', async () => {
    const r = rig();
    r.script.block = 1000n;
    await r.pass();
    const [home, away] = r.state.reservations.map((x) => x.orderHash);
    const unknown = hashOf(0xdead01n);
    const theirs = hashOf(0xdead02n);
    r.memory = freshMemory();
    r.script.listed = [
      { hash: home ?? '0x', account: ACCOUNT },
      { hash: unknown, account: ACCOUNT },
      { hash: theirs, account: addr(0xa2) },
    ];
    const restart = r.log.length;
    const first = await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(first).toMatchObject({ kind: 'complete', stopped: 3, signed: 0 });
    expect(r.stopped.at(-1)).toEqual([home, away, unknown]);
    expect(r.states()).toEqual([
      [199, 'stopped'],
      [208, 'stopped'],
    ]);
    const next = await r.pass({ H: 1002n, hTime: H_TIME + 4n });
    expect(next).toMatchObject({ signed: 2, posted: 2 });
    const after = r.log.slice(restart);
    expect(after.indexOf('stop:3')).toBeGreaterThan(-1);
    expect(after.indexOf('stop:3')).toBeLessThan(after.indexOf('event:quoteSigned'));
    expect(after.filter((l) => l.startsWith('stop:'))).toEqual(['stop:3']);
  });

  it('stop 156 listed hashes in two stops, a hundred and fifty-six, each hash answered', async () => {
    const r = heldRig();
    r.script.listed = Array.from({ length: 156 }, (_, i) => ({ hash: hashOf(0xbeef00n + BigInt(i)), account: ACCOUNT }));
    const report = await r.pass();
    expect(report).toMatchObject({ kind: 'complete', stopped: 156, signed: 0 });
    expect(r.stopped.map((s) => s.length)).toEqual([100, 56]);
    expect(r.count('event:stopAnswer')).toBe(156);
    expect(r.memory.start.open.size).toBe(0);
  });

  it('hold every signature while a start stop has no answer, send it again at the next pass, and sign once it is answered', async () => {
    const r = rig(true);
    r.script.block = 1000n;
    const unknown = hashOf(0xdead03n);
    r.script.listed = [{ hash: unknown, account: ACCOUNT }];
    r.script.stops.push({ kind: 'unresolved', status: null, code: null, detail: 'the connection closed' });
    const unanswered = await r.pass();
    expect(unanswered).toMatchObject({ kind: 'complete', stopped: 0, signed: 0 });
    expect(r.count('event:quoteSigned')).toBe(0);
    const answered = await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(answered).toMatchObject({ stopped: 1, signed: 2, posted: 2 });
    expect(r.stopped).toEqual([[unknown], [unknown]]);
    expect(r.log.lastIndexOf('stop:1')).toBeLessThan(r.log.indexOf('event:quoteSigned'));
  });

  it('hold every signature while the inventory is not read whole, read it again at the next pass, and sign once it is', async () => {
    const r = rig(true);
    r.script.block = 1000n;
    r.script.listed = [{ hash: hashOf(0xdead04n), account: ACCOUNT }];
    r.script.sideFails = 1;
    const partial = await r.pass();
    expect(partial).toMatchObject({ kind: 'complete', stopped: 0, signed: 0 });
    expect(r.memory.start.inventory).toBe('pending');
    const whole = await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(whole).toMatchObject({ stopped: 1, signed: 2 });
  });

  it('sign at once at a first start whose book lists nothing for the account', async () => {
    const r = rig(true);
    r.script.block = 1000n;
    r.script.listed = [{ hash: hashOf(0xdead05n), account: addr(0xa2) }];
    expect(await r.pass()).toMatchObject({ stopped: 0, signed: 2, posted: 2 });
    expect(r.stopped).toEqual([]);
  });
});

describe('the hold after lost records', () => {
  it('signs nothing, writes the hold once with the version at its first cut and the hand step, and reports it once; no time ends it', async () => {
    const r = heldRig();
    expect(await r.pass()).toMatchObject({ kind: 'complete', signed: 0 });
    await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    const later = await r.pass({ H: 1002n, hTime: H_TIME + 10n * 86_400n });
    expect(later.signed).toBe(0);
    expect(r.count('event:recordsLost')).toBe(1);
    expect(r.count('event:holdOperationRead')).toBe(1);
    expect(r.count('event:quoteSigned')).toBe(0);
    const line = `hold ${HOLD}; ended only by ospex-mm v3 cancel-held; last read: noOperation: no operation yet; the hand step is ospex-mm v3 cancel-held`;
    expect(r.reports()).toEqual([['held', `records lost: ${line}`]]);
    expect(r.printed).toEqual([`held: records lost: ${line}\n`]);
    expect(r.state.hold).toEqual({ id: HOLD, lastRead: 'noOperation: no operation yet; the hand step is ospex-mm v3 cancel-held' });
  });

  it('stays held while its operation is pending and while its block is above the final tip; ends on the whole proof, records it, reports resumed once, then signs at the new version', async () => {
    const r = heldRig();
    await r.pass();
    r.operation = RECORDED_B;
    await r.pass({ H: 1001n, hTime: H_TIME + 2n, handStep: { txHash: TX_B, answer: { kind: 'pending', tx: CANCEL }, finality: null } });
    await r.pass({ H: 1002n, hTime: H_TIME + 4n, ...AT_VERSION, handStep: { ...B_STEP, finality: { kind: 'notFinal' } } });
    expect(r.count('event:quoteSigned')).toBe(0);
    expect(r.state.hold?.lastRead).toBe("notResolved: the receipt's block 500 is above the final tip");
    const released = await r.pass({ H: 1003n, hTime: H_TIME + 6n, ...AT_VERSION, handStep: B_STEP });
    expect(released).toMatchObject({ signed: 2, posted: 2 });
    expect(r.state.hold).toBeNull();
    const ended = r.log.indexOf('event:holdOperationEnded');
    expect(ended).toBeGreaterThan(-1);
    expect(r.log.indexOf('event:resumed')).toBeGreaterThan(ended);
    expect(r.log.indexOf('event:quoteSigned')).toBeGreaterThan(r.log.indexOf('event:resumed'));
    expect(r.state.reservations.map((x) => x.nonce)).toEqual([packNonce(VERSION, 0, H_TIME + 6n), packNonce(VERSION, 0, H_TIME + 6n)]);
    expect(r.reports().map((x) => x[0])).toEqual(['held', 'resumed']);
    expect(r.reports()[1]).toEqual(['resumed', `hold ${HOLD} ended by ${TX_B} in block 500`]);
    expect(r.count('event:holdOperationRead')).toBe(3);
  });

  it('refuses a final historical cancel offered at the seam for its own operation: held, reconciliation required reported once, nothing signed', async () => {
    const r = heldRig();
    r.operation = RECORDED_B;
    const historical: HandStepFacts = { ...B_STEP, answer: { kind: 'step', tx: { ...CANCEL, hash: TX_C }, receipt: RECEIPT, block: RECEIPT_BLOCK, versionSet: VERSION } };
    await r.pass({ ...AT_VERSION, handStep: historical });
    await r.pass({ H: 1001n, hTime: H_TIME + 2n, ...AT_VERSION, handStep: historical });
    expect(r.state.hold?.id).toBe(HOLD);
    expect(r.count('event:quoteSigned')).toBe(0);
    expect(r.count('event:holdOperationEnded')).toBe(0);
    expect(r.reports()).toEqual([
      ['held', `hold ${HOLD}: the transaction read is ${TX_C}, not the operation's ${TX_B}; reconciliation required`],
      ['held', `records lost: hold ${HOLD}; ended only by ospex-mm v3 cancel-held; last read: reconcile: the transaction read is ${TX_C}, not the operation's ${TX_B}`],
    ]);
  });

  it('reports a final revert of its operation once with run the step again, and stays held', async () => {
    const r = heldRig();
    r.operation = RECORDED_B;
    const reverted: HandStepFacts = { txHash: TX_B, answer: { kind: 'failed', tx: CANCEL, receipt: { ...RECEIPT, status: 0 }, block: RECEIPT_BLOCK }, finality: { kind: 'final' } };
    await r.pass({ handStep: reverted });
    await r.pass({ H: 1001n, hTime: H_TIME + 2n, handStep: reverted });
    expect(r.state.hold?.lastRead).toBe(`runAgain: ${TX_B} reverted in final block 500`);
    expect(r.reports()[0]).toEqual(['held', `hold ${HOLD}: ${TX_B} reverted in final block 500; run the step again`]);
    expect(r.reports().length).toBe(2);
    expect(r.count('event:quoteSigned')).toBe(0);
  });

  it('after a restart while held, stays held under the same id and does not write the hold again', async () => {
    const r = heldRig();
    await r.pass();
    r.memory = freshMemory();
    await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(r.state.hold?.id).toBe(HOLD);
    expect(r.count('event:recordsLost')).toBe(1);
    expect(r.count('event:quoteSigned')).toBe(0);
  });
});

describe('a clean shutdown', () => {
  it('stops every live quote in one stop, each answer recorded with its reason', async () => {
    const r = rig();
    await r.pass();
    const hashes = r.state.reservations.map((x) => x.orderHash);
    const { state, stopped } = await stopEverything(r.state, r.memory, r.deps);
    expect(stopped).toBe(2);
    expect(r.stopped.at(-1)).toEqual(hashes);
    expect(state.reservations.map((x) => x.state)).toEqual(['stopped', 'stopped']);
  });
});

const ENDED_GAME = 777n;
const SCORED = 4;
const VOIDED = 5;

function fillOn(gameId: bigint, side: number, n: number): Fill {
  return {
    blockNumber: 900n,
    blockHash: hashOf(900n),
    transactionHash: hashOf(BigInt(5000 + n)),
    logIndex: n,
    orderHash: hashOf(BigInt(6000 + n)),
    maker: ACCOUNT,
    taker: addr(0xbb),
    gameId,
    marketId: 9n,
    scorer: SET.spread,
    lineTicks: -65,
    makerPositionType: side,
    oddsTick: 199,
    makerRisk: 100_000n,
    takerRisk: 99_000n,
    orderRiskAmount: 100_000n,
    nonce: 1n,
    expiry: START,
    orderMinFill: 0n,
  };
}

function endedRig(): { r: Rig; gameEnded: () => Array<Record<string, unknown>> } {
  const r = rig();
  r.state = { ...r.state, fills: [{ fill: fillOn(ENDED_GAME, 0, 1), canonical: true }, { fill: fillOn(ENDED_GAME, 1, 2), canonical: true }] };
  const folder = r.deps.writer.folder;
  const gameEnded = (): Array<Record<string, unknown>> =>
    readMonth(folder, '2026-11')
      .lines.concat(readMonth(folder, '2026-12').lines)
      .flatMap((l) => (l.kind === 'event' && l.event.kind === 'gameEnded' ? [l.event] : []));
  return { r, gameEnded };
}

describe('an ended game: its fills settled once', () => {
  it('scored: its market asked at the next read, each fill settled on the outcome read at the final tip, written once, kept as settled', async () => {
    const { r, gameEnded } = endedRig();
    await r.pass({ offList: [{ gameId: ENDED_GAME, status: SCORED }] });
    expect(gameEnded()).toEqual([]);
    expect(r.inputs.at(-1)?.settling).toEqual([]);
    const market = { gameId: ENDED_GAME, scorer: SET.spread, lineTicks: -65 };
    await r.pass({ H: 1001n, outcomes: [{ ...market, outcome: null }] });
    expect(r.inputs.at(-1)?.settling).toEqual([market]);
    expect(gameEnded()).toEqual([]);
    await r.pass({ H: 1002n, outcomes: [{ ...market, outcome: OUTCOME.home }] });
    const lines = gameEnded();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ gameId: '777', status: SCORED });
    expect((lines[0]?.fills as Array<Record<string, unknown>>).map((f) => [f.positionType, f.outcome, f.result, f.net])).toEqual([
      [0, OUTCOME.home, 'won', '99000'],
      [1, OUTCOME.home, 'lost', '-100000'],
    ]);
    expect(r.state.settled).toEqual([{ gameId: ENDED_GAME }]);
    await r.pass({ H: 1003n, outcomes: [] });
    expect(r.inputs.at(-1)?.settling).toEqual([]);
    expect(gameEnded()).toHaveLength(1);
  });

  it('voided: settled as Void, zero net, in the pass that sees it, with no outcome asked', async () => {
    const { r, gameEnded } = endedRig();
    await r.pass({ offList: [{ gameId: ENDED_GAME, status: VOIDED }] });
    const lines = gameEnded();
    expect((lines[0]?.fills as Array<Record<string, unknown>>).map((f) => [f.result, f.net])).toEqual([
      ['void', '0'],
      ['void', '0'],
    ]);
    await r.pass({ H: 1001n });
    expect(r.inputs.map((i) => i.settling)).toEqual([[], []]);
    expect(gameEnded()).toHaveLength(1);
  });

  it('after a restart, a game kept as settled is not written again', async () => {
    const { r, gameEnded } = endedRig();
    await r.pass({ offList: [{ gameId: ENDED_GAME, status: VOIDED }] });
    r.memory = freshMemory();
    r.memory.start.inventory = 'done';
    await r.pass({ H: 1001n });
    await r.pass({ H: 1002n });
    expect(gameEnded()).toHaveLength(1);
    expect(r.inputs.map((i) => i.settling)).toEqual([[], [], []]);
  });
});

/** The staleness ceiling these cases set, in seconds. */
const CEILING_SECONDS = 120;
const CEILING = BigInt(CEILING_SECONDS);
/** The account's version at H ahead of its version at the final tip: the pass reads the feed's number and signs nothing. */
const VERSION_NOT_FINAL = { versionAtH: 1n, versionAtFinalTip: 0n };
const VERSION_FINAL = { versionAtH: 0n, versionAtFinalTip: 0n };
/** The spread's market, as the lines of a number too old name it. */
const STALE_KEY = `${GAME}:spread`;

/**
 * A rig with the staleness ceiling set, every event kept with its payload, and a switch for the feed: switched off,
 * the read phase brings no new number, so the number the pass keeps is as old as the clock has moved since its read.
 */
function staleRig(): { r: Rig; events: Array<Record<string, unknown>>; feed: (on: boolean) => void } {
  const r = rig();
  r.deps.settings = { ...r.deps.settings, stalenessCeilingSeconds: CEILING_SECONDS };
  const events: Array<Record<string, unknown>> = [];
  const write = r.deps.writer.write.bind(r.deps.writer);
  r.deps.writer.write = (kind, payload = {}) => {
    events.push({ kind, ...payload });
    write(kind, payload);
  };
  const read = r.deps.read;
  let reading = true;
  r.deps.read = async (input, started) => {
    const phase = await read(input, started);
    return reading || phase.kind !== 'read' ? phase : { ...phase, result: { ...phase.result, odds: [] } };
  };
  return {
    r,
    events,
    feed: (on) => {
      reading = on;
    },
  };
}

/** The lines of a number too old among the events, taken away and back, each with its market and its age. */
const staleLines = (events: Array<Record<string, unknown>>): Array<Record<string, unknown>> => events.filter((e) => ['numberWithdrawn', 'numberBack'].includes(String(e.kind)) && e.reason === 'stale').map((e) => ({ kind: e.kind, key: `${String(e.gameId)}:${String(e.market)}`, ageSeconds: e.ageSeconds }));
/** The age of the number each signature was made from, in seconds. */
const signedAges = (events: Array<Record<string, unknown>>): unknown[] => events.filter((e) => e.kind === 'quoteSigned').map((e) => e.numberAgeSeconds);

describe('a number at the staleness ceiling', () => {
  it('exactly the ceiling old, 120 seconds: both sides signed and posted at that age, and no line that it is too old', async () => {
    const { r, events, feed } = staleRig();
    expect(await r.pass(VERSION_NOT_FINAL)).toMatchObject({ kind: 'complete', signed: 0 });
    feed(false);
    const equal = await r.pass({ H: 1001n, hTime: H_TIME + CEILING, ...VERSION_FINAL });
    expect(equal).toMatchObject({ kind: 'complete', signed: 2, posted: 2 });
    expect(signedAges(events)).toEqual([CEILING_SECONDS, CEILING_SECONDS]);
    expect(staleLines(events)).toEqual([]);
  });

  it('one second over the ceiling, 121 seconds: nothing signed or posted, and one line for its market, with the age', async () => {
    const { r, events, feed } = staleRig();
    expect(await r.pass(VERSION_NOT_FINAL)).toMatchObject({ kind: 'complete', signed: 0 });
    feed(false);
    const over = await r.pass({ H: 1001n, hTime: H_TIME + CEILING + 1n, ...VERSION_FINAL });
    expect(over).toMatchObject({ kind: 'complete', signed: 0, posted: 0 });
    expect(r.posted).toEqual([]);
    expect(staleLines(events)).toEqual([{ kind: 'numberWithdrawn', key: STALE_KEY, ageSeconds: CEILING_SECONDS + 1 }]);
  });

  it('one second over, then the number read again: both sides signed at the age of 0, and one line that it is back', async () => {
    const { r, events, feed } = staleRig();
    expect(await r.pass(VERSION_NOT_FINAL)).toMatchObject({ kind: 'complete', signed: 0 });
    feed(false);
    expect(await r.pass({ H: 1001n, hTime: H_TIME + CEILING + 1n, ...VERSION_FINAL })).toMatchObject({ kind: 'complete', signed: 0 });
    feed(true);
    const under = await r.pass({ H: 1002n, hTime: H_TIME + CEILING + 2n });
    expect(under).toMatchObject({ kind: 'complete', signed: 2, posted: 2 });
    expect(signedAges(events)).toEqual([0, 0]);
    expect(staleLines(events)).toEqual([
      { kind: 'numberWithdrawn', key: STALE_KEY, ageSeconds: CEILING_SECONDS + 1 },
      { kind: 'numberBack', key: STALE_KEY },
    ]);
  });
});

/** The feed's key for game 429, as `readOf` answers it. */
const FEED_KEY = '9001';

/** The feed's three times for the spread in the fill cases, as served. */
const STAMP = instant(H_TIME - 60n);

/** The pass's instant in the fill cases, and the cursor its read moves to. */
const FILL_PASS_AT = new Date('2026-12-02T01:50:00.000Z');
const FILL_NEXT = 901n;

/** The margin of the fill cases: a fair chance is worked before the margin, so any margin gives the same one. */
const FILL_MARGIN_BPS = 200;

/**
 * The away side's fair chance at home −115 and away −105, worked by hand: 115/215 and 105/205, so away is
 * 105·215 = 22,575 over 115·205 + 22,575 = 46,150.
 */
const AWAY_FAIR_115_105 = { n: '22575', d: '46150' };

/** The feed's answer for a game's spread at a home line and two prices, the other markets null. */
function spreadAnswer(home: number | null, away: number, homeLine = -6.5): OddsAnswer {
  const at = { upstreamLastUpdated: STAMP, pollCapturedAt: STAMP, changedAt: STAMP };
  return { kind: 'odds', status: 200, gameId: FEED_KEY, moneyline: null, spread: { at, homeLine, awayLine: -homeLine, homeOddsAmerican: home, awayOddsAmerican: away }, total: null };
}

/** A read's fills recorded through the pass's fill lines into a fresh state folder: the fill lines by quote hash, and the state last saved. */
function recordedWithOdds(odds: ReadResult['odds'], fills: Fill[]): { lines: Map<string, Record<string, unknown>>; saved: MakerState | undefined } {
  const dir = mkdtempSync(join(tmpdir(), 'loop-fill-'));
  folders.push(dir);
  const now = (): Date => FILL_PASS_AT;
  const start: MakerState = { account: ACCOUNT, reservations: [], fills: [], cursor: { next: 900n, day: '2026-12-02' }, finalSeen: null, hold: null, capTrip: null, settled: [] };
  const saves: MakerState[] = [];
  const writer = fillLines(new EventWriter(dir, now), { matched: fills, odds }, { set: SET, settings: { marginBps: FILL_MARGIN_BPS }, now });
  recordFills(start, fills, FILL_NEXT, { writer, logged: new Set(), now, save: (s) => saves.push(s) });
  const lines = new Map<string, Record<string, unknown>>();
  for (const line of readMonth(dir, '2026-12').lines) if (line.kind === 'event' && line.event.kind === 'fill') lines.set(String(line.event.orderHash), line.event);
  return { lines, saved: saves.at(-1) };
}

describe('a fill’s line: the reading the pass first observed for it', () => {
  it('is the pass’s own odds for the fill’s game, priced by the pass’s pricing at the fill’s market and line: the numbers and the feed’s three times as served, its key, the fill’s side’s fair chance and the pass’s instant; the cursor moves', () => {
    const fill = fillOn(GAME, 1, 1);
    const { lines, saved } = recordedWithOdds([{ gameId: GAME, answer: spreadAnswer(-115, -105) }], [fill]);
    expect(lines.get(fill.orderHash)?.firstObserved).toEqual({
      passAt: FILL_PASS_AT.toISOString(),
      source: 'feed',
      key: FEED_KEY,
      served: { homeLine: -6.5, homeOddsAmerican: -115, awayOddsAmerican: -105 },
      stamps: { upstreamLastUpdated: STAMP.served, pollCapturedAt: STAMP.served, changedAt: STAMP.served },
      fair: AWAY_FAIR_115_105,
    });
    expect(saved?.cursor.next).toBe(FILL_NEXT);
  });

  it('where the pass observed no reading at the fill’s line, says why, each reason once, with the numbers where the feed served some; every line is written and the cursor moves', () => {
    const notRead = fillOn(GAME, 0, 11);
    const feedDown = fillOn(GAME + 1n, 0, 12);
    const missing = fillOn(GAME + 2n, 0, 13);
    const otherLine = fillOn(GAME + 3n, 0, 14);
    const refused = fillOn(GAME + 4n, 0, 15);
    const odds: ReadResult['odds'] = [
      { gameId: GAME + 1n, answer: { kind: 'unreadable', status: 503, detail: 'the feed answered 503' } },
      { gameId: GAME + 2n, answer: spreadAnswer(null, -105) },
      { gameId: GAME + 3n, answer: spreadAnswer(-115, -105, -7.5) },
      { gameId: GAME + 4n, answer: spreadAnswer(100, 100) },
    ];
    const fills = [notRead, feedDown, missing, otherLine, refused];
    const { lines, saved } = recordedWithOdds(odds, fills);
    const passAt = FILL_PASS_AT.toISOString();
    expect(fills.map((f) => lines.get(f.orderHash)?.firstObserved)).toEqual([
      { passAt, unavailable: 'gameNotRead' },
      { passAt, unavailable: 'feedUnavailable', answer: 'unreadable' },
      { passAt, unavailable: 'numbersMissing', served: { homeLine: -6.5, homeOddsAmerican: null, awayOddsAmerican: -105 } },
      { passAt, unavailable: 'lineNotPresent', served: { homeLine: -7.5, homeOddsAmerican: -115, awayOddsAmerican: -105 } },
      { passAt, unavailable: 'priceRefused', refusal: 'NOT_A_BOOK', served: { homeLine: -6.5, homeOddsAmerican: 100, awayOddsAmerican: 100 } },
    ]);
    expect([lines.size, saved?.cursor.next]).toEqual([fills.length, FILL_NEXT]);
  });

  it('a fill on a market contract that is none of the set’s three: its market is unknown, whatever the feed answered for the game; the line is written and the cursor moves', () => {
    const fill = { ...fillOn(GAME, 0, 21), scorer: addr(0x99) };
    const { lines, saved } = recordedWithOdds([{ gameId: GAME, answer: spreadAnswer(-115, -105) }], [fill]);
    expect([lines.get(fill.orderHash)?.firstObserved, lines.size, saved?.cursor.next]).toEqual([{ passAt: FILL_PASS_AT.toISOString(), unavailable: 'marketUnknown' }, 1, FILL_NEXT]);
  });

  it('a fill whose side is neither 0 nor 1: its market is unknown, whatever the feed answered for its line; the line is written and the cursor moves', () => {
    const fill = fillOn(GAME, 2, 22);
    const { lines, saved } = recordedWithOdds([{ gameId: GAME, answer: spreadAnswer(-115, -105) }], [fill]);
    expect([lines.get(fill.orderHash)?.firstObserved, lines.size, saved?.cursor.next]).toEqual([{ passAt: FILL_PASS_AT.toISOString(), unavailable: 'marketUnknown' }, 1, FILL_NEXT]);
  });
});

/** A position of the case's own on one side of the spread at -6.5: its risk and its profit. */
interface Filled {
  side: 0 | 1;
  risk: bigint;
  profit: bigint;
}

/**
 * A rig whose cut holds a position on one side of the spread at -6.5, a reserve, and the approval that `money` holds
 * when the pass reads.
 */
function rigWith(filled: Filled, money: { reserve: bigint; allowance: bigint }): Rig {
  const r = rig();
  r.deps.settings = { ...r.deps.settings, reserve: money.reserve };
  const read = r.deps.read;
  r.deps.read = async (input, started) => {
    const outcome = await read(input, started);
    if (outcome.kind !== 'read') return outcome;
    const { cut } = outcome.result;
    const onSide = (side: 0 | 1): { risk?: bigint; profit?: bigint } => (side === filled.side ? { risk: filled.risk, profit: filled.profit } : {});
    const lines = cut.lines.map((l): typeof l => ({ ...l, positions: [{ ...l.positions[0], ...onSide(0) }, { ...l.positions[1], ...onSide(1) }] }));
    return { ...outcome, result: { ...outcome.result, cut: { ...cut, allowance: money.allowance, lines } } };
  };
  return r;
}

describe('the money holds: held and released once a pass at most, after its last money check, with the numbers of the pass', () => {
  const RESERVE = 50_000n;
  const AMPLE = 1_000_000_000n;
  /**
   * Home filled for 60,000, profit 50,000: home's room is 40,000, and its quote with the fill could take 100,000; away's
   * dime alone could take 60,000, and both quotes together 100,000.
   */
  const HOME_FILL: Filled = { side: 0, risk: 60_000n, profit: 50_000n };
  /** Under home's 100,000 and the reserve, and over away's 60,000 and the reserve. */
  const SHORT_WALLET = 125_000n;
  const HELD_LINE = `balance: holding back quotes. The wallet has 0.125 USDC. Everything it wants out could take 0.1, and 0.05 is kept in reserve. Send 0.025 USDC or more to ${ACCOUNT}. The held quotes go out by themselves.`;

  it('a pass that refuses home and signs away after it: held once and no released; a second such pass: nothing; a pass that refuses neither: released once', async () => {
    const r = rigWith(HOME_FILL, { reserve: RESERVE, allowance: AMPLE });
    r.script.posts.push(refusedPost('TOO_MANY_QUOTES'));
    const first = await r.pass({ balance: SHORT_WALLET });
    expect(r.reports()).toEqual([['held', HELD_LINE]]);
    r.script.posts.push(refusedPost('TOO_MANY_QUOTES'));
    const second = await r.pass({ H: 1001n, hTime: H_TIME + 2n, balance: SHORT_WALLET });
    expect(r.reports()).toEqual([['held', HELD_LINE]]);
    const clear = await r.pass({ H: 1002n, hTime: H_TIME + 4n, balance: 10_000_000n });
    await r.pass({ H: 1003n, hTime: H_TIME + 6n, balance: 10_000_000n });
    expect([first.signed, second.signed, clear.signed]).toEqual([1, 1, 2]);
    expect(r.reports()).toEqual([
      ['held', HELD_LINE],
      ['released', 'balance: no longer holding back quotes. The wallet has 10 USDC.'],
    ]);
  });

  it('exactly the amount the held line names, sent: the next pass with the same candidates signs both, released and no held; one unit less: still held, nothing reported', async () => {
    const r = rigWith(HOME_FILL, { reserve: RESERVE, allowance: AMPLE });
    r.script.posts.push(refusedPost('TOO_MANY_QUOTES'));
    await r.pass({ balance: SHORT_WALLET });
    expect(r.reports()).toEqual([['held', HELD_LINE]]);
    const named = /Send (\S+) USDC/.exec(r.reports()[0]?.[1] ?? '')?.[1] ?? '';
    const short = parseUnits(named, SET.coinDecimals);
    r.script.posts.push(refusedPost('TOO_MANY_QUOTES'));
    const under = await r.pass({ H: 1001n, hTime: H_TIME + 2n, balance: SHORT_WALLET + short - 1n });
    const exactly = await r.pass({ H: 1002n, hTime: H_TIME + 4n, balance: SHORT_WALLET + short });
    expect([short, under.signed, exactly.signed]).toEqual([25_000n, 1, 2]);
    expect(r.reports()).toEqual([
      ['held', HELD_LINE],
      ['released', 'balance: no longer holding back quotes. The wallet has 0.15 USDC.'],
    ]);
  });

  /** Away filled for 60,000, profit 50,000: home's dime draws 100,000 alone, away's room of 40,000 draws 40,000. */
  const AWAY_FILL: Filled = { side: 1, risk: 60_000n, profit: 50_000n };
  /** Both quotes together could draw 0.14, over an approval of 0.075. */
  const ALLOWANCE_LINE = "allowance: holding back quotes. Everything it wants out could draw 0.14 USDC and the approval has 0.075 left. Raise the approval to 0.14 USDC or more with the by-hand tool's approve command. The held quotes go out by themselves.";

  it('a pass whose approval refuses home and lets away through: the allowance held once with the draw of both; the approval raised to exactly that draw: both signed, released once', async () => {
    const money = { reserve: RESERVE, allowance: 75_000n };
    const r = rigWith(AWAY_FILL, money);
    r.script.posts.push(refusedPost('TOO_MANY_QUOTES'), refusedPost('TOO_MANY_QUOTES'));
    const first = await r.pass();
    const second = await r.pass({ H: 1001n, hTime: H_TIME + 2n });
    expect(r.reports()).toEqual([['held', ALLOWANCE_LINE]]);
    money.allowance = 140_000n;
    const raised = await r.pass({ H: 1002n, hTime: H_TIME + 4n });
    expect([first.signed, second.signed, raised.signed]).toEqual([1, 1, 2]);
    expect(r.reports()).toEqual([
      ['held', ALLOWANCE_LINE],
      ['released', 'allowance: no longer holding back quotes. The approval has 0.14 USDC left.'],
    ]);
  });

  it('a pass that refuses home for the balance and away for the approval: each held once, the approval at the draw of both; a pass whose every candidate the balance refuses ends neither; a pass that refuses none releases both', async () => {
    const money = { reserve: RESERVE, allowance: 75_000n };
    const r = rigWith(HOME_FILL, money);
    const both = await r.pass({ balance: SHORT_WALLET });
    expect(r.reports()).toEqual([
      ['held', HELD_LINE],
      ['held', ALLOWANCE_LINE],
    ]);
    money.allowance = AMPLE;
    const empty = await r.pass({ H: 1001n, hTime: H_TIME + 2n, balance: 0n });
    expect(r.reports()).toHaveLength(2);
    const clear = await r.pass({ H: 1002n, hTime: H_TIME + 4n, balance: 10_000_000n });
    expect([both.signed, empty.signed, clear.signed]).toEqual([0, 0, 2]);
    expect(r.reports()).toEqual([
      ['held', HELD_LINE],
      ['held', ALLOWANCE_LINE],
      ['released', 'balance: no longer holding back quotes. The wallet has 10 USDC.'],
      ['released', 'allowance: no longer holding back quotes. The approval has 1000 USDC left.'],
    ]);
  });

  it('a pass that stops at a header behind the courier block checks no candidate: it ends no hold, whatever the balance; the next pass that refuses none ends it', async () => {
    const r = rigWith(HOME_FILL, { reserve: RESERVE, allowance: AMPLE });
    const first = await r.pass({ balance: SHORT_WALLET });
    const behind = await r.pass({ balance: 10_000_000n });
    const after = await r.pass({ H: 1002n, hTime: H_TIME + 4n, balance: 10_000_000n });
    expect([first.signed, behind.kind, after.signed]).toEqual([1, 'incomplete', 1]);
    expect(r.reports()).toEqual([
      ['held', HELD_LINE],
      ['not working', "chain: the header 1000 is behind the last header 1000 or the courier's block 1001"],
      ['working', 'chain'],
      ['released', 'balance: no longer holding back quotes. The wallet has 10 USDC.'],
    ]);
  });
});

type Spread = NonNullable<Extract<OddsAnswer, { kind: 'odds' }>['spread']>;
type Moneyline = NonNullable<Extract<OddsAnswer, { kind: 'odds' }>['moneyline']>;
type Total = NonNullable<Extract<OddsAnswer, { kind: 'odds' }>['total']>;

/** The moneyline of game 429, beside the spread at -6.5. */
const MONEYLINE: LineKey = { gameId: GAME, scorer: SET.moneyline, lineTicks: 0 };
/** The total of game 429, at 224.5. */
const TOTAL_2245: LineKey = { gameId: GAME, scorer: SET.total, lineTicks: 2245 };
/** The spread of game 429 at the other line these cases move to. */
const SPREAD_75: LineKey = { ...SPREAD_65, lineTicks: -75 };

/** What the board shows at one pass, and how the read phase ends: a field not given is as the rig serves it. */
interface Shown {
  /** The spread's fields changed, or null where the board shows no spread at all. */
  spread?: Partial<Spread> | null;
  /** The moneyline, where a case has one. */
  moneyline?: Partial<Moneyline>;
  /** The total, where a case has one. */
  total?: Partial<Total>;
  /** The feed's answer in place of any numbers. */
  answer?: OddsAnswer;
  /** The game's row not read, so that its odds are never asked for. */
  rowUnread?: boolean;
  /** The game refused by the tie, its row gone from the board, so that its odds are never asked for. */
  rowGone?: boolean;
  /** The game off the cut's list of open games, so that nothing is tied or asked for. */
  offList?: boolean;
  /** The read phase cut off after the game's odds were read. */
  cutOff?: boolean;
}

/** The spread with no number on it, as the board serves one that it took away. */
const NO_SPREAD: Partial<Spread> = { homeLine: null, awayLine: null, homeOddsAmerican: null, awayOddsAmerican: null };

/**
 * A rig whose board and read phase a case sets for each pass, with every event and every printed line kept. The cut
 * holds the spread at both lines, the moneyline and the total, each empty.
 */
function boardRig(ceiling: number | null = null): { r: Rig; events: Array<Record<string, unknown>>; printed: string[]; show: (shown: Shown) => void; of: (kind: string) => Array<Record<string, unknown>> } {
  const { r, events } = staleRig();
  r.deps.settings = { ...r.deps.settings, stalenessCeilingSeconds: ceiling };
  const printed: string[] = [];
  r.deps.out = { write: (t) => printed.push(t) };
  let shown: Shown = {};
  const read = r.deps.read;
  r.deps.read = async (input, started) => {
    const phase = await read(input, started);
    if (phase.kind !== 'read') return phase;
    const { cut } = phase.result;
    const lines = [SPREAD_65, SPREAD_75, MONEYLINE, TOTAL_2245].flatMap((line) => cut.lines.slice(0, 1).map((l) => ({ ...l, line })));
    const odds = phase.result.odds.map(({ gameId, answer }) => {
      if (shown.answer !== undefined || answer.kind !== 'odds' || answer.spread === null) return { gameId, answer: shown.answer ?? answer };
      const { at } = answer.spread;
      const spread = shown.spread === null ? null : { ...answer.spread, ...shown.spread };
      const moneyline = shown.moneyline === undefined ? null : { at, homeOddsAmerican: -150, awayOddsAmerican: 130, ...shown.moneyline };
      const total = shown.total === undefined ? null : { at, line: 224.5, overOddsAmerican: -115, underOddsAmerican: -105, ...shown.total };
      return { gameId, answer: { ...answer, spread, moneyline, total } };
    });
    if (shown.rowUnread === true || shown.rowGone === true || shown.offList === true) odds.length = 0;
    const ties = phase.result.ties.flatMap((t): ReadResult['ties'] => {
      if (shown.offList === true) return [];
      if (t.kind !== 'tied') return [t];
      if (shown.rowGone === true) return [{ kind: 'refused', gameId: t.gameId, refusal: 'NO_FEED_ROW', chain: t.chain, feed: null }];
      return shown.rowUnread === true ? [{ kind: 'unknown', gameId: t.gameId, key: t.key, detail: 'the row was not read' }] : [t];
    });
    const openGames = shown.offList === true ? [] : cut.openGames;
    if (shown.cutOff === true) return { kind: 'incomplete', cause: 'budget', detail: 'the read phase passed its budget', odds, elapsedMs: 1 };
    return { ...phase, result: { ...phase.result, ties, odds, cut: { ...cut, openGames, lines, floors: lines.map(({ line }) => ({ line, floor: 0n })) } } };
  };
  return {
    r,
    events,
    printed,
    show: (next) => {
      shown = next;
    },
    of: (kind) => events.filter((e) => e.kind === kind),
  };
}

/** The pass after the first, at a later header; each case's own clock and header go up from the first pass's. */
const at = (n: number): Partial<World> => ({ H: 1000n + BigInt(n), hTime: H_TIME + 30n * BigInt(n) });
/** The hashes of the quotes a rig holds on one market, in their order. */
const quotesOn = (r: Rig, line: LineKey): Hex[] => r.state.reservations.filter((x) => x.scorer === line.scorer).map((x) => x.orderHash);
/** The spread's and the moneyline's pulls named by a withdrawn line. */
const pulledOf = (event: Record<string, unknown> | undefined): Array<Record<string, unknown>> => (event?.pulled ?? []) as Array<Record<string, unknown>>;

describe('a market whose number the board no longer shows', () => {
  it('both quotes stopped in that pass, nothing signed there, and one line with the league, the market, the game, why, the last number and what each stop came to', async () => {
    const { r, show, of } = boardRig();
    r.memory.identities.set(GAME, { gameId: GAME, league: 'nba', home: 'Home Team', away: 'Away Team', date: START, hints: [], reporters: [] });
    await r.pass();
    const quotes = quotesOn(r, SPREAD_65);
    show({ spread: { ...NO_SPREAD, noNumberReason: 'too few sources' } });
    const gone = await r.pass(at(1));
    expect(gone).toMatchObject({ kind: 'complete', stopped: 2, signed: 0, posted: 0, waitFor: null });
    expect(r.stopped).toEqual([quotes]);
    expect(r.states()).toEqual([
      [199, 'stopped'],
      [208, 'stopped'],
    ]);
    const [line, ...more] = of('numberWithdrawn');
    expect(more).toEqual([]);
    const stamps = (seconds: bigint): Record<string, string> => ({ upstreamLastUpdated: instant(seconds).served, pollCapturedAt: instant(seconds).served, changedAt: instant(seconds).served });
    const expiry = (H_TIME + 600n).toString();
    expect(line).toEqual({
      kind: 'numberWithdrawn',
      league: 'nba',
      market: 'spread',
      gameId: '429',
      key: '9001',
      reason: 'noNumber',
      refusal: 'NUMBERS_MISSING',
      boardReason: 'too few sources',
      ageSeconds: 30,
      was: { served: { homeLine: -6.5, homeOddsAmerican: -115, awayOddsAmerican: -105 }, stamps: stamps(H_TIME), readAt: instant(H_TIME).served },
      now: { served: { homeLine: null, homeOddsAmerican: null, awayOddsAmerican: null }, stamps: stamps(H_TIME + 30n) },
      pulled: quotes.map((orderHash) => ({ orderHash, expiry, stake: '100000', filled: '0', outcome: 'stopped' })),
    });
    expect(Object.keys(line ?? {}).slice(0, 4)).toEqual(['kind', 'league', 'market', 'gameId']);
    expect(of('priceRefused').map((e) => e.market)).toEqual(['moneyline', 'total']);
    expect(of('quoteNotPulled')).toEqual([]);
    expect(of('stopAnswer').map((e) => e.reason)).toEqual(['noNumber', 'noNumber']);
  });

  it('the whole market null: pulled as the prices null are, with no reason and no times to give', async () => {
    const { r, show, of } = boardRig();
    await r.pass();
    show({ spread: null });
    expect(await r.pass(at(1))).toMatchObject({ kind: 'complete', stopped: 2, signed: 0 });
    expect(of('numberWithdrawn')).toHaveLength(1);
    expect(of('numberWithdrawn')[0]).toMatchObject({ refusal: 'NUMBERS_MISSING', boardReason: null, now: { stamps: null } });
  });

  it.each<[string, Partial<Spread>]>([
    ['NOT_AN_AMERICAN_PRICE', { homeOddsAmerican: 50 }],
    ['NOT_A_BOOK', { homeOddsAmerican: 100, awayOddsAmerican: 100 }],
    ['LINE_NOT_TENTHS', { homeLine: -6.55, awayLine: 6.55 }],
    ['LINE_OUT_OF_BAND', { homeLine: -4000, awayLine: 4000 }],
  ])('a number refused as %s is no number: pulled in that pass, and the line says which refusal it was', async (refusal, spread) => {
    const { r, show, of } = boardRig();
    await r.pass();
    show({ spread });
    expect(await r.pass(at(1))).toMatchObject({ kind: 'complete', stopped: 2, signed: 0 });
    expect(of('numberWithdrawn').map((e) => e.refusal)).toEqual([refusal]);
  });

  it('a total under zero, refused as TOTAL_BELOW_ZERO, is no number either: its two quotes pulled, and the spread’s left up', async () => {
    const { r, show, of } = boardRig();
    show({ total: {} });
    expect(await r.pass()).toMatchObject({ signed: 4, posted: 4 });
    const total = quotesOn(r, TOTAL_2245);
    show({ total: { line: -0.5 } });
    expect(await r.pass(at(1))).toMatchObject({ kind: 'complete', stopped: 2, signed: 0 });
    expect(r.stopped).toEqual([total]);
    expect(of('numberWithdrawn').map((e) => [e.market, e.refusal])).toEqual([['total', 'TOTAL_BELOW_ZERO']]);
  });

  it('while it stays without a number nothing more is written or stopped, and nothing is signed there', async () => {
    const { r, show, events, of } = boardRig();
    await r.pass();
    show({ spread: NO_SPREAD });
    await r.pass(at(1));
    const [written, stops] = [events.length, r.stopped.length];
    for (const n of [2, 3, 4]) expect(await r.pass(at(n))).toMatchObject({ kind: 'complete', stopped: 0, signed: 0 });
    expect([events.length, r.stopped.length]).toEqual([written, stops]);
    expect(of('numberWithdrawn')).toHaveLength(1);
  });

  it('only that market’s quotes: the moneyline of the same game stands, signed once and never stopped', async () => {
    const { r, show, of } = boardRig();
    show({ moneyline: {} });
    expect(await r.pass()).toMatchObject({ signed: 4, posted: 4 });
    const [spread, moneyline] = [quotesOn(r, SPREAD_65), quotesOn(r, MONEYLINE)];
    show({ moneyline: {}, spread: NO_SPREAD });
    expect(await r.pass(at(1))).toMatchObject({ kind: 'complete', stopped: 2, signed: 0 });
    expect(r.stopped).toEqual([spread]);
    expect(r.state.reservations.filter((x) => x.state === 'live').map((x) => x.orderHash)).toEqual(moneyline);
    expect(of('numberWithdrawn').map((e) => e.market)).toEqual(['spread']);
  });

  it.each<[string, Partial<Spread>, number]>([
    ['the same line', {}, -65],
    ['another line', { homeLine: -7.5, awayLine: 7.5 }, -75],
  ])('its number back at %s: signed there again, and one line with the number before it and how long it was gone', async (_where, spread, lineTicks) => {
    const { r, show, of } = boardRig();
    await r.pass();
    show({ spread: NO_SPREAD });
    r.script.block = 1001n;
    await r.pass(at(1));
    await r.pass(at(2));
    show({ spread });
    const back = await r.pass(at(3));
    expect(back).toMatchObject({ kind: 'complete', signed: 2, posted: 2 });
    expect(r.state.reservations.filter((x) => x.state === 'live').map((x) => x.lineTicks)).toEqual([lineTicks, lineTicks]);
    await r.pass(at(4));
    const lines = of('numberBack');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ market: 'spread', gameId: '429', key: '9001', goneAt: instant(H_TIME + 30n).served, reason: 'noNumber', goneSeconds: 60, was: { served: { homeLine: -6.5 } }, now: { served: { homeLine: lineTicks / 10 } } });
    expect(of('numberWithdrawn')).toHaveLength(1);
  });

  it('a market that never had a number: its refusal written once, and no line of a number taken away or back', async () => {
    const { r, show, of } = boardRig();
    show({ spread: NO_SPREAD });
    await r.pass();
    await r.pass(at(1));
    show({});
    expect(await r.pass(at(2))).toMatchObject({ signed: 2, posted: 2 });
    expect(of('priceRefused').map((e) => [e.market, e.reason])).toEqual([
      ['moneyline', 'NUMBERS_MISSING'],
      ['spread', 'NUMBERS_MISSING'],
      ['total', 'NUMBERS_MISSING'],
    ]);
    expect([of('numberWithdrawn'), of('numberBack')]).toEqual([[], []]);
  });
});

describe('a market with no number, in a pass that ends incomplete', () => {
  it('the read phase cut off after the market was read: both quotes stopped in that pass, and its line written', async () => {
    const { r, show, of } = boardRig();
    await r.pass();
    const quotes = quotesOn(r, SPREAD_65);
    show({ spread: NO_SPREAD, cutOff: true });
    expect(await r.pass(at(1))).toMatchObject({ kind: 'incomplete', stopped: 2, signed: 0 });
    expect(r.stopped).toEqual([quotes]);
    expect(of('numberWithdrawn')).toHaveLength(1);
    show({ spread: NO_SPREAD });
    expect(await r.pass(at(2))).toMatchObject({ kind: 'complete', stopped: 0, signed: 0 });
    expect(of('numberWithdrawn')).toHaveLength(1);
  });

  it('a header behind the last: both quotes stopped in that pass', async () => {
    const { r, show, of } = boardRig();
    await r.pass();
    show({ spread: NO_SPREAD });
    expect(await r.pass({ H: 999n })).toMatchObject({ kind: 'incomplete', detail: 'the header is behind', stopped: 2 });
    expect(of('numberWithdrawn')).toHaveLength(1);
  });

  it('the first pass after a restart: the quotes the state still holds up are stopped in that pass', async () => {
    const { r, show, of } = boardRig();
    await r.pass();
    const quotes = quotesOn(r, SPREAD_65);
    r.memory = freshMemory();
    show({ spread: NO_SPREAD, cutOff: true });
    expect(await r.pass(at(1))).toMatchObject({ kind: 'incomplete', stopped: 2, signed: 0 });
    expect(r.stopped).toEqual([quotes]);
    expect(of('numberWithdrawn')).toEqual([]);
  });

  it('the phase cut off while the market still shows its number: nothing is stopped', async () => {
    const { r, show } = boardRig();
    await r.pass();
    show({ cutOff: true });
    expect(await r.pass(at(1))).toMatchObject({ kind: 'incomplete', stopped: 0 });
    expect(r.stopped).toEqual([]);
  });
});

const lost: PostAnswer = { kind: 'unresolved', status: null, code: null, detail: 'the connection closed' };

describe('a post with no known answer on a market with no number', () => {
  it('is never posted again while the number is gone, and is once it is back', async () => {
    const { r, show, of } = boardRig();
    r.script.posts.push(lost, lost);
    await r.pass();
    const hashes = r.posted.map((p) => p.hash);
    show({ spread: NO_SPREAD });
    for (const n of [1, 2]) await r.pass(at(n));
    expect(r.posted.map((p) => p.hash)).toEqual(hashes);
    expect(r.states().map(([, state]) => state)).toEqual(['unresolved', 'unresolved']);
    expect(pulledOf(of('numberWithdrawn')[0]).map((q) => [q.orderHash, q.outcome])).toEqual(hashes.map((h) => [h, 'notReached']));
    show({});
    await r.pass(at(3));
    expect(r.posted.map((p) => p.hash)).toEqual([...hashes, ...hashes]);
  });

  it.each<[string, Partial<Spread>, Partial<Spread>, LineKey]>([
    ['gone, then back at another line', NO_SPREAD, { homeLine: -7.5, awayLine: 7.5 }, SPREAD_75],
    ['gone, then back at the same line and another price', NO_SPREAD, { homeOddsAmerican: -140, awayOddsAmerican: 120 }, SPREAD_65],
    ['moved to another line and never gone', { homeLine: -7.5, awayLine: 7.5 }, { homeLine: -7.5, awayLine: 7.5 }, SPREAD_75],
  ])('its number %s: never posted again; counted, and nothing signed beside it, until its expiry is final; then both sides signed at the new number', async (_how, first, then, line) => {
    const { r, show } = boardRig();
    r.script.posts.push(lost, lost);
    await r.pass();
    const old = r.state.reservations.map((x) => [x.orderHash, x.riskAmount, 'unresolved']);
    show({ spread: first });
    await r.pass(at(1));
    show({ spread: then });
    for (const n of [2, 3, 19]) expect(await r.pass(at(n))).toMatchObject({ kind: 'complete', signed: 0, posted: 0 });
    expect(r.posted.map((p) => p.hash)).toEqual(old.map(([hash]) => hash));
    expect(r.state.reservations.map((x) => [x.orderHash, x.riskAmount, x.state])).toEqual(old);
    expect(await r.pass(at(20))).toMatchObject({ kind: 'complete', signed: 2, posted: 2 });
    expect(r.state.reservations.map((x) => [x.lineTicks, x.state])).toEqual([
      [line.lineTicks, 'live'],
      [line.lineTicks, 'live'],
    ]);
  });

  it.each<[string, Shown, Shown]>([
    ['refused, its row gone from the board', { rowGone: true }, { rowGone: true }],
    ['refused, and its row then not read', { rowGone: true }, { rowUnread: true }],
    ['off the list of open games', { offList: true }, { offList: true }],
  ])('its game %s: never posted again, and is once the game is there and tied again', async (_how, first, then) => {
    const { r, show } = boardRig();
    r.script.posts.push(lost, lost);
    await r.pass();
    const hashes = r.posted.map((p) => p.hash);
    show(first);
    await r.pass(at(1));
    show(then);
    await r.pass(at(2));
    expect(r.posted.map((p) => p.hash)).toEqual(hashes);
    show({});
    await r.pass(at(3));
    expect(r.posted.map((p) => p.hash)).toEqual([...hashes, ...hashes]);
  });

  it('found at the courier while the number is gone: stopped in the pass that finds it', async () => {
    const { r, show } = boardRig();
    r.script.posts.push(lost, lost);
    await r.pass();
    const hashes = quotesOn(r, SPREAD_65);
    show({ spread: NO_SPREAD });
    await r.pass(at(1));
    expect(r.stopped).toEqual([]);
    const order: OspexOrder = { account: ACCOUNT, gameId: GAME, scorer: SET.spread, lineTicks: -65, positionType: 0, oddsTick: 199, riskAmount: 100_000n, minFill: 0n, nonce: 1n, expiry: H_TIME + 600n };
    r.script.records.push({ kind: 'record', status: 200, record: recordOf(order, 1001n) }, { kind: 'record', status: 200, record: recordOf(order, 1001n) });
    expect(await r.pass(at(2))).toMatchObject({ kind: 'complete', stopped: 2 });
    expect(r.stopped).toEqual([hashes]);
  });
});

describe('what the stop of a quote on a market with no number came to', () => {
  /** The pass that finds no number, its stop answered as given: the withdrawn line's quotes, the lines of quotes not pulled, and what was printed. */
  async function pulledWith(answer: (hashes: Hex[]) => StopAnswer): Promise<{ hashes: Hex[]; pulled: Array<Record<string, unknown>>; own: Array<Record<string, unknown>>; printed: string[]; board: ReturnType<typeof boardRig> }> {
    const board = boardRig();
    const { r, show, of, printed } = board;
    await r.pass();
    const hashes = quotesOn(r, SPREAD_65);
    r.script.stops.push(answer(hashes));
    show({ spread: NO_SPREAD });
    printed.length = 0;
    await r.pass(at(1));
    return { hashes, pulled: pulledOf(of('numberWithdrawn')[0]), own: of('quoteNotPulled'), printed: [...printed], board };
  }

  it('one refused by the courier and one stopped: each named so, and only the refused one has a line of its own, which gives its own expiry and the step by hand', async () => {
    const { hashes, pulled, own, printed } = await pulledWith(([home, away]) => ({
      kind: 'answered',
      status: 200,
      results: [
        { hash: home ?? hashOf(0n), status: 'refused', code: 'NOT_YOUR_ORDER' },
        { hash: away ?? hashOf(0n), status: 'stopped', handOff: null },
      ],
    }));
    expect(pulled.map((q) => [q.orderHash, q.outcome, q.code])).toEqual([
      [hashes[0], 'refused', 'NOT_YOUR_ORDER'],
      [hashes[1], 'stopped', undefined],
    ]);
    expect(own).toHaveLength(1);
    const ends = instant(H_TIME + 600n).served;
    const detail = `quote ${hashes[0]} can still fill until its own expiry, ${ends}. Nothing here cancels it on the chain: that is a step by hand, from the account.`;
    expect(own[0]).toMatchObject({ orderHash: hashes[0], market: 'spread', gameId: '429', reason: 'noNumber', outcome: 'refused', code: 'NOT_YOUR_ORDER', expiry: (H_TIME + 600n).toString(), detail });
    expect(printed.filter((l) => l.includes('quote not pulled'))).toEqual([expect.stringContaining(detail)]);
  });

  it('the courier not reached: both named so, a line for each, and the stop sent again at the next pass with no line more', async () => {
    const { hashes, pulled, own, board } = await pulledWith(() => ({ kind: 'unresolved', status: null, code: null, detail: 'the connection closed' }));
    expect(pulled.map((q) => q.outcome)).toEqual(['notReached', 'notReached']);
    expect(own.map((e) => [e.orderHash, e.outcome])).toEqual(hashes.map((h) => [h, 'notReached']));
    expect(await board.r.pass(at(2))).toMatchObject({ stopped: 2, signed: 0 });
    expect(board.r.stopped).toEqual([hashes, hashes]);
    expect(board.of('quoteNotPulled')).toHaveLength(2);
    expect(board.of('numberWithdrawn')).toHaveLength(1);
  });

  it('a fill handed off before the stop: named so with its transaction, and no line of its own', async () => {
    const { pulled, own } = await pulledWith((hashes) => ({
      kind: 'answered',
      status: 200,
      results: hashes.map((hash) => ({ hash, status: 'stopped' as const, handOff: { txHash: CROSS_TX, state: 'pending', bet: CROSS_BET, block: null } })),
    }));
    expect(pulled.map((q) => [q.outcome, (q.handOff as Record<string, unknown> | undefined)?.txHash])).toEqual([
      ['handedOff', CROSS_TX],
      ['handedOff', CROSS_TX],
    ]);
    expect(own).toEqual([]);
  });

  it('a quote filled whole before the stop, in a block not final yet: named filled with its amount, whatever the courier answers', async () => {
    const { r, show, of } = boardRig();
    await r.pass();
    const [home] = r.state.reservations;
    if (home === undefined) throw new Error('no quote on side 0');
    const fill: Fill = { ...fillOn(GAME, 0, 31), blockNumber: 1001n, blockHash: hashOf(1001n), orderHash: home.orderHash, makerRisk: home.riskAmount };
    r.state = { ...r.state, fills: [...r.state.fills, { fill, canonical: true }] };
    show({ spread: NO_SPREAD });
    r.script.stops.push({ kind: 'unresolved', status: null, code: null, detail: 'the connection closed' });
    await r.pass({ ...at(1), finalTip: 1000n });
    expect(pulledOf(of('numberWithdrawn')[0]).map((q) => [q.outcome, q.filled])).toEqual([
      ['filled', '100000'],
      ['notReached', '0'],
    ]);
    expect(of('quoteNotPulled').map((e) => e.outcome)).toEqual(['notReached']);
  });
});

describe('the ceiling on a number’s age, by the board’s fetch', () => {
  const unread: OddsAnswer = { kind: 'unreadable', status: 503, detail: 'made up' };
  const spreadAged = (now: bigint, age: bigint): Shown => ({ spread: { at: { upstreamLastUpdated: instant(now), pollCapturedAt: instant(now - age), changedAt: instant(now) } } });

  it('off: a number of any age is quoted from and pulls nothing, a failed read pulls nothing, and the age is written with each signature', async () => {
    const { r, show, events, of } = boardRig(null);
    show(spreadAged(H_TIME, 86_400n));
    expect(await r.pass()).toMatchObject({ signed: 2, posted: 2 });
    expect(signedAges(events)).toEqual([86_400, 86_400]);
    expect(of('quoteSigned')[0]?.numberFetchedAt).toBe(instant(H_TIME - 86_400n).served);
    show({ answer: unread });
    expect(await r.pass(at(1))).toMatchObject({ kind: 'complete', stopped: 0 });
    expect(r.stopped).toEqual([]);
  });

  it.each<[string, Shown]>([
    ['odds', { answer: unread }],
    ['row', { rowUnread: true }],
  ])('set: standing quotes stay at exactly the ceiling and are pulled one second over it, though their game’s %s cannot be read; one line for it, with what each stop came to, and none for the passes after', async (_what, shown) => {
    const { r, show, of } = boardRig(CEILING_SECONDS);
    await r.pass();
    const quotes = quotesOn(r, SPREAD_65);
    show(shown);
    expect(await r.pass({ H: 1001n, hTime: H_TIME + CEILING })).toMatchObject({ kind: 'complete', stopped: 0 });
    expect(await r.pass({ H: 1002n, hTime: H_TIME + CEILING + 1n })).toMatchObject({ kind: 'complete', stopped: 2, signed: 0 });
    expect(r.stopped).toEqual([quotes]);
    expect(of('stopAnswer').map((e) => e.reason)).toEqual(['stale', 'stale']);
    await r.pass({ H: 1003n, hTime: H_TIME + CEILING + 30n });
    const lines = of('numberWithdrawn');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ market: 'spread', gameId: '429', reason: 'stale', refusal: null, boardReason: null, ageSeconds: CEILING_SECONDS + 1, was: { served: { homeLine: -6.5 } }, now: null });
    expect(pulledOf(lines[0]).map((q) => [q.orderHash, q.outcome])).toEqual(quotes.map((h) => [h, 'stopped']));
  });

  it('set, in a pass whose reads never came: pulled one second over', async () => {
    const { r, show } = boardRig(CEILING_SECONDS);
    await r.pass();
    show({ answer: unread, cutOff: true });
    expect(await r.pass({ H: 1001n, hTime: H_TIME + CEILING })).toMatchObject({ kind: 'incomplete', stopped: 0 });
    expect(await r.pass({ H: 1002n, hTime: H_TIME + CEILING + 1n })).toMatchObject({ kind: 'incomplete', stopped: 2 });
  });

  it('set, the board’s own fetch over the ceiling though the maker has just read it: nothing is signed from it, and a standing quote is pulled', async () => {
    const { r, show, events } = boardRig(CEILING_SECONDS);
    show(spreadAged(H_TIME, CEILING + 1n));
    expect(await r.pass()).toMatchObject({ kind: 'complete', signed: 0 });
    show(spreadAged(H_TIME + 30n, CEILING));
    expect(await r.pass(at(1))).toMatchObject({ signed: 2, posted: 2 });
    expect(signedAges(events)).toEqual([CEILING_SECONDS, CEILING_SECONDS]);
    show(spreadAged(H_TIME + 60n, CEILING + 1n));
    expect(await r.pass(at(2))).toMatchObject({ stopped: 2, signed: 0 });
  });

  it('set, a number too old and then none shown at all: one line for the first and nothing for the second; back in the pass that reads a newer fetch, with one line', async () => {
    const { r, show, of } = boardRig(CEILING_SECONDS);
    await r.pass();
    show({ answer: unread });
    await r.pass({ H: 1001n, hTime: H_TIME + CEILING + 1n });
    show({ spread: NO_SPREAD });
    await r.pass({ H: 1002n, hTime: H_TIME + CEILING + 30n });
    show(spreadAged(H_TIME + CEILING + 60n, CEILING + 1n));
    expect(await r.pass({ H: 1003n, hTime: H_TIME + CEILING + 60n })).toMatchObject({ stopped: 0, signed: 0 });
    expect(of('numberBack')).toEqual([]);
    show(spreadAged(H_TIME + CEILING + 90n, 5n));
    expect(await r.pass({ H: 1004n, hTime: H_TIME + CEILING + 90n })).toMatchObject({ signed: 2, posted: 2 });
    expect(of('numberWithdrawn').map((e) => e.reason)).toEqual(['stale']);
    expect(of('numberBack').map((e) => [e.reason, e.goneSeconds])).toEqual([['stale', 89]]);
  });

  it('a fetch ahead of the box’s clock is an age of 0, on either setting', async () => {
    for (const ceiling of [null, CEILING_SECONDS]) {
      const { r, show, events } = boardRig(ceiling);
      show(spreadAged(H_TIME, -45n));
      expect(await r.pass()).toMatchObject({ signed: 2, posted: 2 });
      expect(signedAges(events)).toEqual([0, 0]);
    }
  });

  it('set, a stop the courier does not answer for: one line of its own, with why', async () => {
    const { r, show, of } = boardRig(CEILING_SECONDS);
    await r.pass();
    show({ answer: unread });
    r.script.stops.push({ kind: 'unresolved', status: null, code: null, detail: 'the connection closed' });
    await r.pass({ H: 1002n, hTime: H_TIME + CEILING + 1n });
    expect(of('quoteNotPulled').map((e) => [e.market, e.reason, e.outcome])).toEqual([
      ['spread', 'stale', 'notReached'],
      ['spread', 'stale', 'notReached'],
    ]);
  });

  /** Makes each of the courier's answers to one kind of call take this many seconds of the maker's clock. */
  const slowCourier = (r: Rig, call: 'record' | 'post', seconds: bigint): void => {
    const { courier } = r.deps;
    const wait = (asked: 'record' | 'post'): void => {
      if (asked === call) r.world = { ...r.world, hTime: r.world.hTime + seconds };
    };
    r.deps.courier = {
      ...courier,
      record: (hash) => {
        wait('record');
        return courier.record(hash);
      },
      post: (role, order, signature) => {
        wait('post');
        return courier.post(role, order, signature);
      },
    };
  };

  it.each<[string, number | null, bigint, number]>([
    ['set and crossed while the courier is asked for the first of them: neither is posted again, and both stay counted', CEILING_SECONDS, 1n, 0],
    ['set and only reached: both are posted again', CEILING_SECONDS, 0n, 2],
    ['off: both are posted again, whatever the age', null, 1n, 2],
  ])('two posts with no known answer, the ceiling %s', async (_how, ceiling, seconds, again) => {
    const { r, show } = boardRig(ceiling);
    r.script.posts.push(lost, lost, lost, lost);
    await r.pass();
    const old = r.state.reservations.map((x) => [x.orderHash, x.riskAmount, 'unresolved']);
    show({ answer: unread });
    slowCourier(r, 'record', seconds);
    expect(await r.pass({ H: 1001n, hTime: H_TIME + CEILING })).toMatchObject({ kind: 'complete', signed: 0 });
    expect(r.posted.slice(old.length)).toHaveLength(again);
    expect(r.state.reservations.map((x) => [x.orderHash, x.riskAmount, x.state])).toEqual(old);
  });

  it.each<[string, number | null, bigint, number]>([
    ['set and crossed during the first post: the second is not sent, nothing is counted for it, and the first is pulled in the next pass', CEILING_SECONDS, 1n, 1],
    ['set and only reached: both are posted', CEILING_SECONDS, 0n, 2],
    ['off: both are posted, whatever the age', null, 1n, 2],
  ])('two quotes signed in one pass, the ceiling %s', async (_how, ceiling, seconds, posted) => {
    const { r, show, of } = boardRig(ceiling);
    show(spreadAged(H_TIME, CEILING));
    slowCourier(r, 'post', seconds);
    expect(await r.pass()).toMatchObject({ kind: 'complete', signed: 2, posted });
    expect(r.posted).toHaveLength(posted);
    expect(r.state.reservations.map((x) => [x.orderHash, x.state])).toEqual(r.posted.map((p) => [p.hash, 'live']));
    expect(of('postAnswer').map((e) => e.answer)).toEqual(posted === 1 ? ['admitted', 'notSent'] : ['admitted', 'admitted']);
    show({ answer: unread });
    expect(await r.pass({ H: 1001n, hTime: H_TIME + 30n })).toMatchObject({ stopped: ceiling === null ? 0 : posted, signed: 0 });
  });
});

/** A rig after its first pass, whose two posts have no known answer, with the two hashes. */
const lostRig = async (ceiling: number | null = null): Promise<ReturnType<typeof boardRig> & { hashes: Hex[] }> => {
  const board = boardRig(ceiling);
  board.r.script.posts.push(lost, lost);
  await board.r.pass();
  return { ...board, hashes: board.r.state.reservations.map((x) => x.orderHash) };
};
/** The lines of quotes held back, in their order: which, its hash, and why it was held or how that ended. */
const heldBack = (events: Array<Record<string, unknown>>): unknown[] => events.filter((e) => String(e.kind).startsWith('quoteHeldBack')).map((e) => [e.kind, e.orderHash, e.ended ?? e.reason]);

describe('a quote with no known answer held back, in the records', () => {
  it('one line for each when it is first held back, none for the passes after though the reason changes, and one when it leaves the ledger, in the pass that quotes the market again', async () => {
    const { r, show, of, events, hashes } = await lostRig();
    const quotes = r.state.reservations.map((x) => ({ orderHash: x.orderHash, side: x.positionType, lineTicks: -65, oddsTick: x.oddsTick, stake: x.riskAmount.toString(), expiry: x.expiry.toString() }));
    show({ spread: NO_SPREAD });
    await r.pass(at(1));
    expect(of('quoteHeldBack')).toMatchObject(quotes.map((q) => ({ market: 'spread', gameId: '429', ...q, reason: 'noNumber', now: null })));
    show({ spread: { homeLine: -7.5, awayLine: 7.5 } });
    for (const n of [2, 3, 19]) await r.pass(at(n));
    expect(heldBack(events)).toEqual(hashes.map((h) => ['quoteHeldBack', h, 'noNumber']));
    expect(await r.pass(at(20))).toMatchObject({ signed: 2, posted: 2 });
    expect(of('quoteHeldBackOver')).toMatchObject(hashes.map((h) => ({ market: 'spread', gameId: '429', orderHash: h, reason: 'noNumber', ended: 'released', heldAt: new Date(Number(H_TIME + 30n) * 1_000).toISOString(), heldSeconds: 570 })));
  });

  it.each<[string, Shown, Partial<World>, number | null]>([
    ['noNumber', { spread: NO_SPREAD }, at(1), null],
    ['stale', { rowUnread: true }, { H: 1001n, hTime: H_TIME + CEILING + 1n }, CEILING_SECONDS],
    ['oldLine', { spread: { homeLine: -7.5, awayLine: 7.5 } }, at(1), null],
    ['move', { spread: { homeOddsAmerican: -140, awayOddsAmerican: 120 } }, at(1), null],
    ['game', { rowGone: true }, at(1), null],
  ])('why it is held back, in a stop’s words: %s', async (reason, shown, world, ceiling) => {
    const { r, show, events, hashes } = await lostRig(ceiling);
    show(shown);
    await r.pass(world);
    expect(heldBack(events)).toEqual(hashes.map((h) => ['quoteHeldBack', h, reason]));
  });

  it('posted again once its number is back, and held back a second time: a line for each of the four', async () => {
    const { r, show, events, hashes } = await lostRig();
    show({ spread: NO_SPREAD });
    await r.pass(at(1));
    show({});
    r.script.posts.push(lost, lost);
    await r.pass(at(2));
    show({ rowGone: true });
    await r.pass(at(3));
    expect(heldBack(events)).toEqual([...hashes.map((h) => ['quoteHeldBack', h, 'noNumber']), ...hashes.map((h) => ['quoteHeldBackOver', h, 'postedAgain']), ...hashes.map((h) => ['quoteHeldBack', h, 'game'])]);
  });

  it.each<[string, bigint, string[], string[]]>([
    ['crossed while the first one’s end is written: only the first is posted again, inside the ceiling, and pulled as too old in that pass; the second is still held back', 1n, ['stopped', 'unresolved'], ['stale']],
    ['only reached: both are posted again, and told so though the courier admits them', 0n, ['live', 'live'], []],
  ])('two quotes held back whose number is at the ceiling when they can be posted again, and it is %s', async (_how, seconds, states, stops) => {
    const { r, show, of, events, hashes } = await lostRig(CEILING_SECONDS);
    show({ rowGone: true });
    await r.pass(at(1));
    const { courier, writer } = r.deps;
    const write = writer.write.bind(writer);
    writer.write = (kind, payload) => {
      write(kind, payload);
      if (kind === 'quoteHeldBackOver') r.world = { ...r.world, hTime: r.world.hTime + seconds };
    };
    const ages: bigint[] = [];
    r.deps.courier = {
      ...courier,
      post: (role, order, signature) => {
        ages.push(r.world.hTime - H_TIME);
        return courier.post(role, order, signature);
      },
    };
    const fetched = instant(H_TIME);
    show({ spread: { at: { upstreamLastUpdated: fetched, pollCapturedAt: fetched, changedAt: fetched } } });
    expect(await r.pass({ H: 1002n, hTime: H_TIME + CEILING })).toMatchObject({ kind: 'complete', signed: 0 });
    const posted = hashes.filter((_, i) => states[i] !== 'unresolved');
    expect(ages).toEqual(posted.map(() => CEILING));
    expect(heldBack(events).slice(hashes.length)).toEqual(posted.map((h) => ['quoteHeldBackOver', h, 'postedAgain']));
    expect(r.state.reservations.map((x) => [x.orderHash, x.state])).toEqual(hashes.map((h, i) => [h, states[i]]));
    expect(of('stopAnswer').map((e) => e.reason)).toEqual(stops);
  });

  it('found at the courier while it is held back: over as answered', async () => {
    const { r, show, events, hashes } = await lostRig();
    const orders = [...r.memory.signatures.values()].map(({ order }) => order);
    show({ spread: NO_SPREAD });
    await r.pass(at(1));
    r.script.records.push(...orders.map((order): RecordAnswer => ({ kind: 'record', status: 200, record: recordOf(order, 1001n) })));
    await r.pass(at(2));
    expect(heldBack(events).slice(hashes.length)).toEqual(hashes.map((h) => ['quoteHeldBackOver', h, 'answered']));
  });

  it('posted again at an unchanged number, and answered: no line at all', async () => {
    const { r, events } = await lostRig();
    expect(await r.pass(at(1))).toMatchObject({ kind: 'complete', signed: 0 });
    expect(r.state.reservations.map((x) => x.state)).toEqual(['live', 'live']);
    expect(heldBack(events)).toEqual([]);
  });
});
