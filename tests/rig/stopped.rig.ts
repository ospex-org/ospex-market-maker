import { createRequire } from 'node:module';
import { join } from 'node:path';

import { orderHash, type OspexOrder } from '@ospex/rules';
import { getAddress, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';

import { asReservation, lineOfStored, sideOf } from '../../src/loop/decide.js';
import type { PassReport } from '../../src/loop/pass.js';
import { filledByHash, lineBookAt, sideRoom } from '../../src/policy/ledger.js';
import type { StoredReservation } from '../../src/state/v3/index.js';
import { courierDir, courierModule } from './courier.js';
import { openReleased, postsArrived, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig } from './maker.js';

/** The maker's pass on these rigs, in seconds: a quote's re-sign falls due in the last twenty seconds of its life. */
const PASS_SECONDS = 20;
/** The chain is moved to this many seconds before the first quotes' expiry: their re-sign is due at the next pass. */
const BEFORE_EXPIRY = 10n;
/** How much later than the first game's quotes the second game's are signed, in the chain's seconds: their re-sign is not due with the first game's. */
const LATER_BY = 120n;
/** Blocks mined once the maker's node is held, so that the courier's block after the stop is above the header the maker reads. */
const PAST_THE_HOLD = 2;
/** How often, and at most how many times, the case reads the courier while it waits for the courier to catch up. */
const COURIER_READ_MS = 100;
const COURIER_READS = 100;
/** The second game's side whose post the courier is held from recording. */
const HELD_SIDE = 1;
/** The primary type of an order's typed data. */
const ORDER_TYPE = 'OspexOrder';
/** The address the case's own reads of the courier come from: one in the range kept for benchmarking. */
const CASE_READS_FROM = '198.19.9.9';
/** The courier's route for posting an order, and the start of its route for an order's record. */
const ORDERS_ROUTE = '/v1/orders';
/** The courier's answers to a first post it records and to a repeat of one on record. */
const ADMITTED = 201;
const ON_RECORD = 200;
/** The courier's answer to a read of an order it holds no record of. */
const NOT_FOUND = 404;
const UNKNOWN_ORDER = 'UNKNOWN_ORDER';
/** The passes A and B judge. */
const REPLAY_PASS = 'the held order posted again';
const JUDGED_PASS = 'judged, the node held';

const text = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Fails the case by the premise's name, with what was read, where the history the case builds did not happen. */
function premise(name: string, holds: boolean, seen: unknown): void {
  if (!holds) throw new Error(`the premise "${name}" does not hold: ${text(seen)}`);
}

/** One order signature as the maker's signer made it: the pass it came in, and the order's hash, account, game, market, line, side and stake. */
interface OrderSigned {
  during: string;
  hash: Hex;
  account: Address;
  gameId: bigint;
  scorer: Address;
  lineTicks: number;
  positionType: number;
  riskAmount: bigint;
}

/**
 * A maker's passes, each named and printed, and every signature it makes from now, read at its signer: the order
 * signatures with their identities, and a count of every other signature (its stops') by pass. `afterSigned`, when set,
 * runs after each order signature, before the pass goes on; it must not throw.
 */
interface Watched {
  signed: OrderSigned[];
  stopSignatures: Map<string, number>;
  afterSigned: ((s: OrderSigned) => Promise<void>) | null;
  pass(label: string): Promise<PassReport>;
  restore(): void;
}

function orderOf(m: Record<string, unknown>): OspexOrder {
  const big = (k: string): bigint => BigInt(String(m[k]));
  return {
    account: getAddress(String(m.account)),
    gameId: big('gameId'),
    scorer: getAddress(String(m.scorer)),
    lineTicks: Number(m.lineTicks),
    positionType: Number(m.positionType) === 0 ? 0 : 1,
    oddsTick: Number(m.oddsTick),
    riskAmount: big('riskAmount'),
    nonce: big('nonce'),
    expiry: big('expiry'),
    minFill: big('minFill'),
  };
}

/** The hash of the order in a post's body as the courier proxy received it, under the maker's domain; empty for a body with no order. */
function postedHash(maker: MakerOnRig, body: unknown): string {
  const order = (body as { order?: Record<string, unknown> } | null)?.order;
  return order === undefined ? '' : orderHash(orderOf(order), maker.deps.set.chainId, maker.deps.set.matching).toLowerCase();
}

function watch(maker: MakerOnRig, name: string): Watched {
  const inner = maker.deps.signer;
  const { chainId, matching } = maker.deps.set;
  let during = 'opened';
  const w: Watched = {
    signed: [],
    stopSignatures: new Map(),
    afterSigned: null,
    async pass(label) {
      during = label;
      const report = await maker.pass();
      const orders = w.signed.filter((s) => s.during === label).length;
      console.log(`# ${name}, ${label}: ${text(report)}; H ${maker.memory.lastHeader}; courier block seen ${maker.memory.watermark}; final tip ${maker.state().finalSeen?.number ?? 'none'}; ${orders} order signatures, ${w.stopSignatures.get(label) ?? 0} stop signatures`);
      return report;
    },
    restore() {
      maker.deps.signer = inner;
    },
  };
  maker.deps.signer = {
    address: inner.address,
    async signTypedData(args) {
      const signature = await inner.signTypedData(args);
      if (args.primaryType !== ORDER_TYPE) {
        w.stopSignatures.set(during, (w.stopSignatures.get(during) ?? 0) + 1);
        return signature;
      }
      const order = orderOf(args.message);
      const s: OrderSigned = { during, hash: orderHash(order, chainId, matching).toLowerCase() as Hex, account: order.account, gameId: order.gameId, scorer: order.scorer, lineTicks: order.lineTicks, positionType: order.positionType, riskAmount: order.riskAmount };
      w.signed.push(s);
      if (w.afterSigned !== null) await w.afterSigned(s);
      return signature;
    },
  };
  return w;
}

interface PgClient {
  connect(): Promise<void>;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
}

/** A session of the case's own on the courier's database that holds the courier's own lock on one order's hash. */
interface HashLock {
  hash: Hex;
  pid: number;
  /** Lets the lock go, and reads back whether this session held it. */
  release(): Promise<{ pid: number; released: boolean }>;
  close(): Promise<void>;
}

/**
 * Takes the lock the courier's door takes on an order's hash before it records the order, by the courier's own key for
 * it: a post of that order reads its block and then waits, recording nothing, until the lock is let go.
 */
async function holdHashLock(databaseUrl: string, hash: Hex): Promise<HashLock> {
  const pg = createRequire(join(courierDir(), 'package.json'))('pg') as { Client: new (o: object) => PgClient };
  const door = await courierModule<{ lockKey(hash: Hex): string }>('courier/orders/door.ts');
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const key = door.lockKey(hash);
  const taken = (await client.query('SELECT pg_backend_pid() AS pid, pg_try_advisory_lock($1::bigint) AS taken', [key])).rows[0];
  let closed = false;
  const lock: HashLock = {
    hash: hash.toLowerCase() as Hex,
    pid: Number(taken?.pid),
    async release() {
      const r = (await client.query('SELECT pg_backend_pid() AS pid, pg_advisory_unlock($1::bigint) AS released', [key])).rows[0];
      return { pid: Number(r?.pid), released: r?.released === true };
    },
    async close() {
      if (closed) return;
      closed = true;
      await client.end();
    },
  };
  if (taken?.taken !== true) {
    await lock.close();
    throw new Error(`the courier's lock on ${hash} (key ${key}) was not taken: ${text(taken)}`);
  }
  return lock;
}

/** The courier's own answer for an order's record, read by the case itself. */
async function courierRecord(mr: MakerRig, hash: Hex): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${mr.stack.courier.url}${ORDERS_ROUTE}/${hash.toLowerCase()}`, { headers: { 'x-forwarded-for': CASE_READS_FROM } });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** What the case saw when it let the courier's lock go: whose session let it go, and the courier's record of the order once it was there. */
interface LetGo {
  pid: number;
  released: boolean;
  status: number;
  record: Record<string, unknown> | null;
  error: string | null;
}

/**
 * Lets the courier's lock on the hash go, then reads the courier's record of the order until the courier has recorded
 * it. It never throws: it runs where the courier proxy would swallow a throw, so what it saw is read by the case.
 */
async function letGo(mr: MakerRig, lock: HashLock): Promise<LetGo> {
  try {
    const { pid, released } = await lock.release();
    let last = { status: 0, body: {} as Record<string, unknown> };
    for (let i = 0; i < COURIER_READS; i++) {
      last = await courierRecord(mr, lock.hash);
      if (last.status === ON_RECORD) return { pid, released, status: last.status, record: last.body, error: null };
      await new Promise((resolve) => setTimeout(resolve, COURIER_READ_MS));
    }
    return { pid, released, status: last.status, record: null, error: null };
  } catch (e) {
    return { pid: 0, released: false, status: 0, record: null, error: String(e) };
  }
}

const spreadOnly = async (mr: MakerRig): Promise<GameFixture> => mr.tiedGame({ odds: { moneyline: null, total: null } });

function liveQuote(maker: MakerOnRig, gameId: bigint, positionType: 0 | 1): StoredReservation {
  const q = maker.state().reservations.find((r) => r.gameId === gameId && r.positionType === positionType && r.state === 'live');
  if (q === undefined) throw new Error(`no live quote on game ${gameId}, position type ${positionType}: ${text(maker.state().reservations)}`);
  return q;
}

/** A signature's record in the maker's ledger, or undefined once it has left it. */
function recordOf(maker: MakerOnRig, hash: Hex): StoredReservation | undefined {
  return maker.state().reservations.find((r) => same(r.orderHash, hash));
}

/** A stored signature's account, game, market, line, side, tick, stake, expiry, state and courier block. */
function identity(r: StoredReservation): Record<string, unknown> {
  return { orderHash: r.orderHash, account: r.account, gameId: r.gameId, scorer: r.scorer, lineTicks: r.lineTicks, positionType: r.positionType, oddsTick: r.oddsTick, riskAmount: r.riskAmount, expiry: r.expiry, state: r.state, courierBlockAfterStop: r.courierBlockAfterStop };
}

/** The order signatures made during the passes named, on the account, game, market and line of a stored signature. */
function signedOnLine(w: Watched, labels: readonly string[], q: StoredReservation): OrderSigned[] {
  return w.signed.filter((s) => labels.includes(s.during) && same(s.account, q.account) && s.gameId === q.gameId && same(s.scorer, q.scorer) && s.lineTicks === q.lineTicks);
}

/** The maker's records of one kind for one hash, from the record line given on. */
function linesFor(mr: MakerRig, maker: MakerOnRig, from: number, kind: string, hash: Hex): EventLine[] {
  return mr
    .events(maker)
    .slice(from)
    .filter((e) => e.kind === kind && same(String(e.orderHash ?? e.hash), hash));
}

/** The block of the courier's book page for a game, read by the case itself, once it is above `above`; the last block read if it never is. */
async function courierBlockAbove(mr: MakerRig, gameId: bigint, above: bigint): Promise<bigint> {
  let seen = -1n;
  for (let i = 0; i < COURIER_READS; i++) {
    const res = await fetch(`${mr.stack.courier.url}/v1/book?gameId=${gameId}`, { headers: { 'x-forwarded-for': CASE_READS_FROM } });
    const body = (await res.json()) as { block?: { number?: string | number } };
    premise("the courier's book page is read", res.status === ON_RECORD && body.block?.number !== undefined, { status: res.status, body });
    seen = BigInt(String(body.block?.number));
    if (seen > above) return seen;
    await new Promise((resolve) => setTimeout(resolve, COURIER_READ_MS));
  }
  return seen;
}

/**
 * The stake the maker's own ledger lets a new quote carry on a stored signature's side, with every signature it still
 * counts on the line, less those named. The maker has read no fill, so both sides' positions are empty.
 */
function roomBy(maker: MakerOnRig, q: StoredReservation, without: readonly Hex[]): bigint {
  const state = maker.state();
  premise('the maker has read no fill', state.fills.length === 0, state.fills);
  const filled = filledByHash(state.fills);
  const counted = state.reservations.filter((r) => !without.some((h) => same(h, r.orderHash))).map((r) => asReservation(r, filled.get(r.orderHash.toLowerCase()) ?? 0n));
  const empty = (side: number): { risk: bigint; profit: bigint; side: number; claimed: boolean } => ({ risk: 0n, profit: 0n, side, claimed: false });
  const book = lineBookAt({ line: lineOfStored(q), marketId: null, held: 0n, positions: [empty(0), empty(1)] }, state.fills, state.finalSeen?.number ?? 0n, counted);
  return sideRoom(book, sideOf(q), maker.deps.settings.size, maker.deps.settings.directionalLimit);
}

/** What a case holds on its own rig, let go on success and on failure: the courier's lock on a hash, and the maker's signer. */
interface Owned {
  lock: HashLock | null;
  watched: Watched | null;
}

async function onRigOfItsOwn(prefix: string, run: (mr: MakerRig, owned: Owned) => Promise<void>): Promise<void> {
  const mr = await startMakerRig(prefix);
  const owned: Owned = { lock: null, watched: null };
  try {
    await run(mr, owned);
  } finally {
    mr.courier.beforeForward = null;
    mr.holdNodeAt(null);
    if (owned.watched !== null) {
      owned.watched.afterSigned = null;
      owned.watched.restore();
    }
    await owned.lock?.close();
    await mr.close();
  }
}

/** A and B's history, up to the pass that is judged. */
interface StopThenReplay {
  maker: MakerOnRig;
  w: Watched;
  /** The first game's two quotes, stopped at their re-sign: side 0, then side 1. */
  stopped: StoredReservation[];
  /** The later order, on the second game, posted again by its hash. */
  replayed: Hex;
  /** The block at which the courier recorded the later order: the block its door read when that order's first post came. */
  replayedBlock: bigint;
  /** The header the maker's node is held at: the stop's pass's header. */
  held: bigint;
  /** A block of the courier's book page read by the case after the stop, above the held header. */
  courierAfter: bigint;
  /** The courier's arrivals before the replay's pass: the first that pass sends is the one numbered this. */
  replayArrived: number;
}

/**
 * Two quotes on one game's spread. A second game's two quotes, signed later: the courier is held from recording the
 * second game's side-1 post by the case's own session on its lock on that order's hash, so its door reads its block and
 * waits, and the maker hears no answer. The first game's quotes stopped at their re-sign; that pass's read of the held
 * order's record is answered unknown and lost on its way back, and its page read after the stops is dropped or
 * answered. The maker's node held at that pass's header, and the chain mined past it. Then a pass whose read of the
 * held order's record the courier answers unknown; as the maker posts it again, the case lets the lock go, the courier
 * records the first post at its first block, and answers the post again from that record. Every premise is read before
 * the judged pass, and fails the case by its name.
 */
async function stopThenReplay(mr: MakerRig, owned: Owned, name: string, pageRead: 'dropped' | 'answered'): Promise<StopThenReplay> {
  const maker = await openReleased(mr, { passSeconds: PASS_SECONDS });
  const w = watch(maker, name);
  owned.watched = w;
  const game = await spreadOnly(mr);
  await w.pass('quoted');
  const stopped = [liveQuote(maker, game.gameId, 0), liveQuote(maker, game.gameId, 1)];
  console.log(`# ${name}, the first game's quotes: ${text(stopped.map(identity))}`);

  await mr.rig.increaseTime(LATER_BY);
  await mr.rig.mine(1);
  const other = await spreadOnly(mr);
  let lockError: string | null = null;
  w.afterSigned = async (s) => {
    if (owned.lock !== null || lockError !== null || s.gameId !== other.gameId || s.positionType !== HELD_SIDE) return;
    try {
      owned.lock = await holdHashLock(mr.stack.databaseUrl, s.hash);
    } catch (e) {
      lockError = String(e);
    }
  };
  const postFrom = mr.events(maker).length;
  const postSeen = mr.courier.seen.length;
  await w.pass('the later order posted, the courier holding its record');
  w.afterSigned = null;
  const lock = owned.lock;
  premise("the courier's lock on the second game's side-1 order is taken by the case", lock !== null && lockError === null, { lockError });
  const unresolved = maker.state().reservations.filter((r) => r.state === 'unresolved');
  premise('the held order is the one unresolved, on the second game', unresolved.length === 1 && unresolved[0]?.gameId === other.gameId && same(unresolved[0].orderHash, lock?.hash ?? ''), { lock: lock?.hash ?? null, unresolved: unresolved.map(identity) });
  const target = unresolved[0] as StoredReservation;
  const replayed = target.orderHash;
  const firstAnswer = linesFor(mr, maker, postFrom, 'postAnswer', replayed);
  const notYet = await courierRecord(mr, replayed);
  premise('its first post has no answer, and the courier holds no record of it yet', firstAnswer.length === 1 && firstAnswer[0]?.answer === 'unresolved' && notYet.status === NOT_FOUND && notYet.body.code === UNKNOWN_ORDER, { firstAnswer, notYet });
  console.log(`# ${name}, the held order: ${text({ ...identity(target), firstAnswer, courier: notYet, posts: mr.courier.seen.slice(postSeen) })}`);

  const expiry = stopped.reduce((low, q) => (q.expiry < low ? q.expiry : low), target.expiry);
  await mr.rig.increaseTime(expiry - (await mr.rig.time()) - BEFORE_EXPIRY);
  await mr.rig.mine(1);
  const stopFrom = mr.events(maker).length;
  const stopSeen = mr.courier.seen.length;
  mr.courier.once('GET', `${ORDERS_ROUTE}/${replayed.toLowerCase()}`, { drop: true });
  if (pageRead === 'dropped') mr.courier.once('GET', `/v1/book?gameId=${game.gameId}&`, { drop: true });
  const stopPass = await w.pass('the first quotes stopped');
  const held = maker.memory.lastHeader;
  const answers = stopped.map((q) => linesFor(mr, maker, stopFrom, 'stopAnswer', q.orderHash).map((e) => ({ status: e.status, reason: e.reason, handOff: e.handOff })));
  premise('both first quotes are stopped at their re-sign, with no hand-off', stopPass.kind === 'complete' && answers.every((a) => a.length === 1 && a[0]?.status === 'stopped' && a[0].reason === 'resign' && a[0].handOff === null), { stopPass, answers });
  const seenAtStop = mr.courier.seen.slice(stopSeen);
  const lookup = seenAtStop.filter((s) => s.method === 'GET' && s.path === `${ORDERS_ROUTE}/${replayed.toLowerCase()}`);
  premise("that pass's read of the held order's record is answered unknown by the courier and lost on its way back", lookup.length === 1 && lookup[0]?.status === NOT_FOUND && lookup[0].taken === 'drop' && recordOf(maker, replayed)?.state === 'unresolved', { lookup, record: recordOf(maker, replayed) ?? null });
  const pageReads = seenAtStop.filter((s) => s.method === 'GET' && s.path.startsWith('/v1/book?'));
  const afterStop = stopped.map((q) => recordOf(maker, q.orderHash) ?? null);
  if (pageRead === 'dropped') premise('the page read after the stops is dropped, and both quotes are stopped with no courier block', pageReads.length === 1 && pageReads[0]?.taken === 'drop' && afterStop.every((r) => r?.state === 'stopped' && r.courierBlockAfterStop === null), { pageReads, afterStop });
  else premise('the page read after the stops is answered, and both quotes are stopped with its block, at or under the header', pageReads.length === 1 && pageReads[0]?.taken === null && afterStop.every((r) => r?.state === 'stopped' && r.courierBlockAfterStop !== null && r.courierBlockAfterStop <= held), { pageReads, afterStop, held });
  premise("the stop's pass signs no order, and one stop", w.signed.filter((s) => s.during === 'the first quotes stopped').length === 0 && w.stopSignatures.get('the first quotes stopped') === 1, { signed: w.signed, stops: [...w.stopSignatures] });

  mr.holdNodeAt(held);
  await mr.rig.mine(PAST_THE_HOLD);
  const courierAfter = await courierBlockAbove(mr, game.gameId, held);
  premise("the courier's block after the stop is above the held header", courierAfter > held, { held, courierAfter });

  const replayFrom = mr.events(maker).length;
  const replaySeen = mr.courier.seen.length;
  const replayArrived = mr.courier.arrived.length;
  let atRelease: LetGo | null = null;
  mr.courier.beforeForward = async (method, path) => {
    if (atRelease !== null || lock === null || method !== 'POST' || path !== ORDERS_ROUTE) return;
    atRelease = await letGo(mr, lock);
  };
  const replay = await w.pass(REPLAY_PASS);
  mr.courier.beforeForward = null;
  const released = atRelease as LetGo | null;
  const seenAtReplay = mr.courier.seen.slice(replaySeen);
  const replayLookup = seenAtReplay.filter((s) => s.method === 'GET' && s.path === `${ORDERS_ROUTE}/${replayed.toLowerCase()}`);
  premise("that pass's read of the held order's record is the courier's own unknown, heard by the maker", replayLookup.length === 1 && replayLookup[0]?.status === NOT_FOUND && replayLookup[0].taken === null, replayLookup);
  const recorded = released?.record ?? null;
  const replayedBlock = BigInt(String((recorded?.receivedBlock as { number?: string | number } | undefined)?.number ?? -1));
  premise("the case's session let the lock go, and the courier then recorded the first post", released !== null && released.released && released.pid === lock?.pid && recorded !== null && recorded.state === 'resting', released);
  const posts = seenAtReplay.flatMap((s, i) => (s.method === 'POST' && s.path === ORDERS_ROUTE ? [{ ...s, hash: postedHash(maker, mr.courier.bodies[replaySeen + i]) }] : []));
  const postsOfHeld = posts.filter((p) => same(p.hash, replayed));
  premise("the courier's two answers for the held order in that pass, unchanged by the case: the first post's, admitted, and the repeat's, on record", postsOfHeld.length === 2 && postsOfHeld.every((p) => p.taken === null) && postsOfHeld.map((p) => p.status).sort().join() === [ON_RECORD, ADMITTED].sort().join(), posts);
  const answer = linesFor(mr, maker, replayFrom, 'postAnswer', replayed);
  const answerBlock = BigInt(String((answer[0]?.receivedBlock as { number?: string } | undefined)?.number ?? -1));
  premise("the maker's post again is answered on record, at the first post's block", answer.length === 1 && answer[0]?.answer === 'onRecord' && answer[0].status === ON_RECORD && answerBlock === replayedBlock, answer);
  premise("the replay's pass is complete, on the held header", replay.kind === 'complete' && maker.memory.lastHeader === held, { replay, header: maker.memory.lastHeader, held });
  premise("the first post's block is under the held header, and below the courier's block after the stop", replayedBlock < held && replayedBlock < courierAfter, { replayedBlock, held, courierAfter });
  const before = stopped.map((q) => {
    const r = recordOf(maker, q.orderHash);
    return r === undefined ? null : identity(r);
  });
  console.log(`# ${name}, before the judged pass: ${text({ held, courierAfter, replayed, replayedBlock, released, stopped: before })}`);
  return { maker, w, stopped, replayed, replayedBlock, held, courierAfter, replayArrived };
}

describe('a stopped quote is released only on a courier block seen after its stop, on rigs of their own', () => {
  it('A: the page read after a stop is dropped, then an older order posted again is answered on record at a block behind the header and the courier: the stopped quotes stay reserved, and nothing is signed on their line, until a page read after the stop returns a block and the header reaches it', async () => {
    await onRigOfItsOwn('mm_stopped_a', async (mr, owned) => {
      const h = await stopThenReplay(mr, owned, 'A', 'dropped');
      const rooms = h.stopped.map((q) => roomBy(h.maker, q, []));
      premise('neither side of the line has room with every signature the maker still counts', rooms.every((r) => r === 0n), rooms);
      await h.w.pass(JUDGED_PASS);
      const records = h.stopped.map((q) => recordOf(h.maker, q.orderHash) ?? null);
      const signed = signedOnLine(h.w, [REPLAY_PASS, JUDGED_PASS], h.stopped[0] as StoredReservation);
      const { gameId, scorer, lineTicks } = h.stopped[0] as StoredReservation;
      const postedOnLine = postsArrived(mr, h.replayArrived, { gameId, scorer, lineTicks });
      console.log(`# A, judged: ${text({ held: h.held, courierAfter: h.courierAfter, replayedBlock: h.replayedBlock, rooms, records: records.map((r) => (r === null ? null : identity(r))), signed })}`);
      expect({ reserved: records.flatMap((r) => (r === null ? [] : [r.orderHash])), signed }).toEqual({ reserved: h.stopped.map((q) => q.orderHash), signed: [] });

      const pageBlocks = records.map((r) => r?.courierBlockAfterStop ?? null);
      premise('the stopped quotes carry a courier block above the held header', pageBlocks.every((b) => b !== null && b > h.held), pageBlocks);
      mr.holdNodeAt(null);
      await mr.rig.mine(1);
      const arrivedPast = mr.courier.arrived.length;
      await h.w.pass('the header past that block');
      premise('the header has reached the courier block the stopped quotes carry', pageBlocks.every((b) => b !== null && h.maker.memory.lastHeader >= b), { header: h.maker.memory.lastHeader, pageBlocks });
      const replaced = signedOnLine(h.w, ['the header past that block'], h.stopped[0] as StoredReservation);
      console.log(`# A, the header past that block: ${text({ records: h.stopped.map((q) => recordOf(h.maker, q.orderHash) ?? null), replaced })}`);
      expect({ reserved: h.stopped.filter((q) => recordOf(h.maker, q.orderHash) !== undefined).map((q) => q.orderHash), sides: replaced.map((s) => [s.positionType, s.riskAmount]).sort((a, b) => Number(a[0]) - Number(b[0])) }).toEqual({ reserved: [], sides: h.stopped.map((q) => [q.positionType, q.riskAmount]) });
      expect(postedOnLine).toBe(0);
      expect(postsArrived(mr, arrivedPast, { gameId, scorer, lineTicks })).toBeGreaterThan(0);
    });
  });

  it('B, the control: the same history, the page read after the stop answered with a block the held header reaches: the stopped quotes leave the ledger, and their replacements are signed', async () => {
    await onRigOfItsOwn('mm_stopped_b', async (mr, owned) => {
      const h = await stopThenReplay(mr, owned, 'B', 'answered');
      await h.w.pass(JUDGED_PASS);
      const records = h.stopped.map((q) => recordOf(h.maker, q.orderHash) ?? null);
      const signed = signedOnLine(h.w, [REPLAY_PASS, JUDGED_PASS], h.stopped[0] as StoredReservation);
      const rooms = h.stopped.map((q) => roomBy(h.maker, q, signed.map((s) => s.hash)));
      console.log(`# B, judged: ${text({ held: h.held, courierAfter: h.courierAfter, replayedBlock: h.replayedBlock, records, signed, roomsWithoutTheReplacements: rooms })}`);
      premise('each side of the line has room for its replacement once its stopped quote is let go', rooms.every((r, i) => records[i] !== null || r === h.stopped[i]?.riskAmount), rooms);
      expect({ reserved: records.flatMap((r) => (r === null ? [] : [r.orderHash])), sides: signed.map((s) => [s.positionType, s.riskAmount]).sort((a, b) => Number(a[0]) - Number(b[0])) }).toEqual({ reserved: [], sides: h.stopped.map((q) => [q.positionType, q.riskAmount]) });
    });
  });
});
