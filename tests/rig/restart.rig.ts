// A restart never leaves an old quote fillable for long. The kill is in process: the maker is dropped with no
// shutdown, so it sends no stop and writes nothing more, and a new maker starts on its state folder and lock. The
// Crosses that probe an old quote's window are the test's own, sent through the other relay, never the courier's.
// Each game starts a day after its date's row is made, well after the quotes' ten-minute expiry.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { packNonce, splitNonce } from '@ospex/rules';
import { encodeFunctionData, getAddress, toFunctionSelector, toHex, type Abi, type Address, type Hex } from 'viem';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest';

import { cancelAllInput } from '../../src/hand/build.js';
import { claimOperation, readOperation, recordTransaction, type OperationRead } from '../../src/hold/journal.js';
import { OWN_GRANT } from '../../src/loop/limits.js';
import { loadState, type StoredReservation } from '../../src/state/v3/index.js';
import { receiptOnceMined, type RawReceipt } from './chain.js';
import type { RigAccount } from './courier.js';
import { CENT, MOVED, ORDERS_PATH, intercepting, openReleased, postsArrived, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig, type QuoteOnBook } from './maker.js';

/** A bettor's tick crossing each of the golden quotes' ticks: 204, 157, 290, 199 and 208. */
const CROSSING: Record<number, number> = { 204: 196, 157: 275, 290: 152, 199: 200, 208: 192 };
const QUOTES_PER_GAME = 6;
const STOP_MESSAGE_MOST = 100;
/** How far ahead of the chain's time the floor is raised: a number no order the maker signed has reached. */
const FLOOR_AHEAD = 3_600n;
/** The tick of the test's own orders on each line, crossed at its CROSSING tick. */
const FLOOR_TICK = 204;
const SPREAD_LINE = -35;
/** A game served with the spread alone is quoted on its two sides. */
const QUOTES_PER_SPREAD_GAME = 2;
const FIVE_MINUTES_SECONDS = 300n;
/** What a cent of the taker's fills of a quote at 204: 96 lots of 100. */
const A_CENT_AT_204 = 9_600n;
/** The headers of the test's own replay of a delayed post: JSON, from an address in the range kept for benchmarking. */
const LATE_HEADERS = { 'content-type': 'application/json', 'x-forwarded-for': '198.18.0.77' };
const HOUR = 3_600n;

let mr: MakerRig;
let maker: MakerOnRig;

beforeAll(async () => {
  mr = await startMakerRig('mm_restart');
  maker = await openReleased(mr);
});
afterAll(async () => {
  await mr?.close();
});

const mine = (q: QuoteOnBook): boolean => q.account.toLowerCase() === mr.account.toLowerCase();

async function ownQuotes(games: readonly GameFixture[]): Promise<QuoteOnBook[]> {
  const out: QuoteOnBook[] = [];
  for (const g of games) out.push(...(await mr.book(g.gameId)).filter(mine));
  return out;
}

/** A revert's custom error named against the matching contract's errors; any other text as it is. */
function errorName(reason: string): string {
  const selector = /custom error (0x[0-9a-fA-F]{8})/.exec(reason)?.[1]?.toLowerCase();
  if (selector === undefined) return reason;
  for (const item of mr.rig.abis.OspexMatching as Abi) {
    if (item.type === 'error' && toFunctionSelector(`${item.name}(${item.inputs.map((i) => i.type).join(',')})`) === selector) return item.name;
  }
  return reason;
}

/** A cent of the taker's against one quote, crossing it, sent by the test at block time `at`. */
async function probe(q: QuoteOnBook, at: bigint): Promise<{ filled: true; hash: Hex } | { filled: false; reason: string }> {
  const r = await mr.crossOld(q.orderHash, { positionType: q.positionType === 0 ? 1 : 0, oddsTick: CROSSING[q.oddsTick] ?? 0, risk: CENT, at });
  return r.filled ? r : { filled: false, reason: errorName(r.reason) };
}

function stopRequestsSince(from: number): Array<{ hashes: string[]; status: number }> {
  return mr.courier.seen.flatMap((s, i) => (i >= from && s.method === 'POST' && s.path === '/v1/stops' ? [{ hashes: (mr.courier.bodies[i] as { orderHashes: string[] }).orderHashes, status: s.status }] : []));
}

function firstIndex(from: number, path: string): number {
  return mr.courier.seen.findIndex((s, i) => i >= from && s.method === 'POST' && s.path === path);
}

function lastIndex(from: number, path: string): number {
  let last = -1;
  mr.courier.seen.forEach((s, i) => {
    if (i >= from && s.method === 'POST' && s.path === path) last = i;
  });
  return last;
}

const since = (from: number): EventLine[] => mr.events(maker).slice(from);

describe('a restart never leaves an old quote fillable for long', () => {
  it('78 quotes live, the maker killed and started: every old stop answered before the first new post, none listed; a test Cross a second before the expiry fills, one at the expiry is skipped', async () => {
    const games: GameFixture[] = [];
    for (let i = 0; i < 13; i++) games.push(await mr.tiedGame());
    await maker.pass();
    const old = await ownQuotes(games);
    expect(old).toHaveLength(13 * QUOTES_PER_GAME);
    const from = mr.courier.seen.length;
    const at = mr.events(maker).length;
    maker = await mr.restart(maker);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    const answered = new Map(since(at).filter((e) => e.kind === 'stopAnswer').map((e) => [String(e.hash).toLowerCase(), String(e.status)]));
    for (const q of old) expect(answered.get(q.orderHash.toLowerCase())).toBe('stopped');
    expect(lastIndex(from, '/v1/stops')).toBeLessThan(firstIndex(from, '/v1/orders'));
    expect(firstIndex(from, '/v1/orders')).toBeGreaterThan(-1);
    const listed = new Set((await ownQuotes(games)).map((q) => q.orderHash.toLowerCase()));
    for (const q of old) expect(listed.has(q.orderHash.toLowerCase())).toBe(false);
    const [first, second] = old.filter((q) => q.lineTicks === -35 && q.positionType === 0);
    if (first === undefined || second === undefined) throw new Error('two old Bucks quotes were expected');
    const expiry = BigInt(first.expiry);
    expect(await probe(first, expiry - 1n)).toMatchObject({ filled: true });
    const late = await probe(second, BigInt(second.expiry));
    expect(late.filled).toBe(false);
    expect((late as { reason: string }).reason).toMatch(/NothingFilled/);
  });

  it('more than 100 hashes, a game untied after the crash, the records deleted: the old quotes found on the pages and stopped in two messages; held and reported; no time ends the hold; the hand step, once final, resumes it at the new version', async () => {
    const more: GameFixture[] = [];
    for (let i = 0; i < 5; i++) more.push(await mr.tiedGame());
    await maker.pass();
    const everyGame = Array.from({ length: Number(await mr.rig.read<bigint>(mr.rig.addresses.games, mr.rig.abis.OspexGames as Abi, 'gameCount')) }, (_, i) => ({ gameId: BigInt(i + 1) }) as GameFixture);
    const old = await ownQuotes(everyGame);
    expect(old.length).toBeGreaterThan(STOP_MESSAGE_MOST);
    const untied = more[0] as GameFixture;
    mr.feed.rows.delete(untied.key);
    for (const name of readdirSync(maker.stateDir)) rmSync(join(maker.stateDir, name), { recursive: true, force: true });
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    maker = await mr.restart(maker);
    await maker.pass();
    const stops = stopRequestsSince(from);
    expect(stops).toHaveLength(2);
    expect(stops.map((s) => s.status)).toEqual([200, 200]);
    const stopped = new Set(stops.flatMap((s) => s.hashes.map((h) => h.toLowerCase())));
    for (const q of old) expect(stopped.has(q.orderHash.toLowerCase())).toBe(true);
    expect(firstIndex(from, '/v1/orders')).toBe(-1);
    expect(mr.events(maker).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    const lost = mr.events(maker).filter((e) => e.kind === 'recordsLost');
    expect(lost).toHaveLength(1);
    expect(maker.printed.some((p) => p.includes(`held: records lost: hold ${String(lost[0]?.holdId)}`))).toBe(true);
    const latestExpiry = old.reduce((a, q) => (BigInt(q.expiry) > a ? BigInt(q.expiry) : a), 0n);
    await mr.rig.increaseTime(latestExpiry - (await mr.rig.time()) + 1n);
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    mr.finalLag(3n);
    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
    await mr.rig.mine(1);
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    const postedWhileHeld = postsArrived(mr, arrivedFrom);
    mr.finalLag(0n);
    await maker.pass();
    await maker.pass();
    const resumed = mr.events(maker).filter((e) => e.kind === 'resumed');
    expect(resumed).toHaveLength(1);
    expect(String(resumed[0]?.txHash)).toBe(String((step as { txHash?: string }).txHash));
    const version = await mr.rig.read<bigint>(mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 's_version', [mr.account]);
    const signed = mr.events(maker).filter((e) => e.kind === 'quoteSigned');
    expect(signed.length).toBeGreaterThan(0);
    for (const e of signed) expect(splitNonce(BigInt((e.order as { nonce: string }).nonce)).version).toBe(version);
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedFrom)).toBeGreaterThan(0);
  });
});

describe('a cancel, a frozen header and the life’s modes, on a rig of their own: the first two cases spend the courier’s budget for this address', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_modes');
    maker = await openReleased(mr);
  });

  it("cancelAll from Flow A's key: every old quote skipped as cancelled; no signature until the new version is final; then quotes at it, and a new one fills", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const old = (await mr.book(game.gameId)).filter(mine);
    expect(old).toHaveLength(2);
    mr.finalLag(3n);
    await mr.rig.write(mr.rig.accounts.maker, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'cancelAll', [mr.account]);
    const version = await mr.rig.read<bigint>(mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 's_version', [mr.account]);
    for (const q of old) {
      const r = await probe(q, (await mr.rig.time()) + 1n);
      expect(r.filled).toBe(false);
      expect((r as { reason: string }).reason).toMatch(/NothingFilled/);
    }
    const at = mr.events(maker).length;
    const arrivedAt = mr.courier.arrived.length;
    await maker.pass();
    expect(since(at).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    const postedBeforeFinal = postsArrived(mr, arrivedAt);
    mr.finalLag(0n);
    await maker.pass();
    await maker.pass();
    const fresh = since(at).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString());
    console.log(`# after the cancel turned final: ${JSON.stringify(since(at).filter((e) => e.kind !== 'stopAnswer' && e.kind !== 'postAnswer').map((e) => [e.kind, e.reason ?? e.hold ?? e.state ?? e.status ?? null, e.key ?? e.gameId ?? null]).slice(-20))}`);
    expect(fresh.length).toBeGreaterThan(0);
    for (const e of fresh) expect(splitNonce(BigInt((e.order as { nonce: string }).nonce)).version).toBe(version);
    const r = await mr.takeFinal({ gameId: game.gameId, scorer: mr.rig.addresses.spread, lineTicks: -35, positionType: 1, oddsTick: 196, risk: CENT });
    expect(r.state).toBe('confirmed');
    expect(postedBeforeFinal).toBe(0);
    expect(postsArrived(mr, arrivedAt, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it('a restart on a frozen header: no hash the old maker signed is posted again; the replacement waits for a new second, then goes up at once', async () => {
    mr.finalLag(0n);
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const old = new Set((await mr.book(game.gameId)).filter(mine).map((q) => q.orderHash.toLowerCase()));
    expect(old.size).toBe(2);
    const frozen = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    mr.holdNodeAt(frozen);
    onTestFailed(() => mr.holdNodeAt(null));
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    const before = mr.events(maker).length;
    maker = await mr.restart(maker);
    await maker.pass();
    await maker.pass();
    const posted = mr.courier.seen.flatMap((s, i) => (i >= from && s.method === 'POST' && s.path === '/v1/orders' ? [mr.courier.bodies[i] as { order: { gameId: string } }] : []));
    expect(posted.filter((b) => b.order.gameId === game.gameId.toString())).toEqual([]);
    expect((await mr.book(game.gameId)).filter(mine)).toEqual([]);
    const whileFrozen = { signed: signedSince(before, game.gameId).length, posts: postsArrived(mr, arrivedFrom, { gameId: game.gameId }) };
    mr.holdNodeAt(null);
    await mr.rig.increaseTime(1n);
    await mr.rig.mine(1);
    await maker.pass();
    const fresh = (await mr.book(game.gameId)).filter(mine);
    expect(fresh).toHaveLength(2);
    for (const q of fresh) expect(old.has(q.orderHash.toLowerCase())).toBe(false);
    const signedHere = mr.events(maker).slice(before).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString());
    expect(signedHere.length).toBeGreaterThan(0);
    for (const e of signedHere) expect(old.has(String(e.orderHash).toLowerCase())).toBe(false);
    expect(whileFrozen).toEqual({ signed: 0, posts: 0 });
    expect(postsArrived(mr, arrivedFrom, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it("the life's mode: at the start, a quote signed two hours before its start and stopped at the courier still fills an hour later; at ten minutes, the same quote is skipped once its ten minutes end", async () => {
    mr.finalLag(0n);
    mr.holdNodeAt(null);
    maker = await mr.restart(maker, { life: 'start' });
    await maker.pass();
    const startOnly = await mr.tiedGame({ odds: { moneyline: null, total: null }, dateIn: 2n * HOUR + 600n });
    await maker.pass();
    const [q] = (await mr.book(startOnly.gameId)).filter((x) => mine(x) && x.positionType === 0);
    if (q === undefined) throw new Error('no quote at the start mode');
    expect(BigInt(q.expiry)).toBeLessThanOrEqual(startOnly.start);
    expect(BigInt(q.expiry)).toBeGreaterThan((await mr.rig.time()) + HOUR);
    await maker.shutdown();
    expect((await mr.record(q.orderHash)).ended).toBe('stopped');
    expect(await probe(q, (await mr.rig.time()) + HOUR)).toMatchObject({ filled: true });

    maker = await mr.restart(maker, { life: 'ten-minutes' });
    await maker.pass();
    const tenMinutes = await mr.tiedGame({ odds: { moneyline: null, total: null }, dateIn: 2n * HOUR + 600n });
    await maker.pass();
    const [p] = (await mr.book(tenMinutes.gameId)).filter((x) => mine(x) && x.positionType === 0);
    if (p === undefined) throw new Error('no quote at ten minutes');
    const h = BigInt(String((mr.events(maker).filter((e) => e.kind === 'quoteSigned' && String(e.orderHash).toLowerCase() === p.orderHash.toLowerCase())[0]?.H as { time: string }).time));
    expect(BigInt(p.expiry)).toBe(h + 600n);
    await maker.shutdown();
    const late = await probe(p, BigInt(p.expiry));
    expect(late.filled).toBe(false);
    expect((late as { reason: string }).reason).toMatch(/NothingFilled/);
  });

  it('raiseFloor on the spread line to T: an order numbered T − 1 there is skipped, one numbered T fills, and one numbered T − 1 on the moneyline still fills', async () => {
    const game = await mr.tiedGame({ odds: { total: null } });
    const abi = mr.rig.abis.OspexMatching as Abi;
    const { matching, spread, moneyline } = mr.rig.addresses;
    const version = await mr.rig.read<bigint>(matching, abi, 's_version', [mr.account]);
    const T = (await mr.rig.time()) + FLOOR_AHEAD;
    await mr.rig.write(mr.rig.accounts.maker, matching, abi, 'raiseFloor', [mr.account, game.gameId, spread, SPREAD_LINE, T]);
    expect(await mr.rig.read<bigint>(matching, abi, 'getFloor', [mr.account, game.gameId, spread, SPREAD_LINE])).toBe(T);
    const numbered = (n: bigint): bigint => packNonce(version, OWN_GRANT, n);
    const onSpread = { gameId: game.gameId, scorer: spread, lineTicks: SPREAD_LINE, positionType: 0 as const, oddsTick: FLOOR_TICK, risk: CENT };
    const below = await mr.crossSigned({ ...onSpread, nonce: numbered(T - 1n) }, { oddsTick: CROSSING[FLOOR_TICK] ?? 0, risk: CENT });
    expect(below.filled).toBe(false);
    expect(errorName((below as { reason: string }).reason)).toMatch(/NothingFilled/);
    expect(await mr.crossSigned({ ...onSpread, nonce: numbered(T) }, { oddsTick: CROSSING[FLOOR_TICK] ?? 0, risk: CENT })).toMatchObject({ filled: true });
    const onMoneyline = { ...onSpread, scorer: moneyline, lineTicks: 0, nonce: numbered(T - 1n) };
    expect(await mr.crossSigned(onMoneyline, { oddsTick: CROSSING[FLOOR_TICK] ?? 0, risk: CENT })).toMatchObject({ filled: true });
  });
});

describe('a post delayed past a lost disk, on a rig of its own', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_late');
    maker = await openReleased(mr, { life: 'start' });
  });

  it('the lost instance, in the start-only mode, signs q1 and its posts never reach the courier; the records deleted, the restart in the default mode holds and signs nothing; q1 then arrives and is listed alone, and a Cross fills it alone; the hand step, final, skips q1 as cancelled, and the maker posts at the new version', async () => {
    await maker.pass();
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const from = mr.courier.seen.length;
    mr.courier.once('POST', '/v1/orders', { block: true });
    mr.courier.once('POST', '/v1/orders', { block: true });
    await maker.pass();
    const late = mr.courier.seen.flatMap((s, i) => (i >= from && s.method === 'POST' && s.path === '/v1/orders' && s.taken === 'block' ? [mr.courier.bodies[i]] : []));
    expect(late).toHaveLength(2);
    expect(await ownQuotes([game])).toEqual([]);
    for (const name of readdirSync(maker.stateDir)) rmSync(join(maker.stateDir, name), { recursive: true, force: true });
    const arrivedLost = mr.courier.arrived.length;
    maker = await mr.restart(maker, { life: 'ten-minutes' });
    await maker.pass();
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(mr.events(maker).filter((e) => e.kind === 'recordsLost')).toHaveLength(1);
    const postedWhileHeld = postsArrived(mr, arrivedLost);
    const admitted: string[] = [];
    for (const body of late) {
      const res = await fetch(`${mr.courier.url}/v1/orders`, { method: 'POST', headers: LATE_HEADERS, body: JSON.stringify(body) });
      expect(res.status).toBe(201);
      admitted.push(String(((await res.json()) as { orderHash?: unknown }).orderHash).toLowerCase());
    }
    const arrivedAfterReplay = mr.courier.arrived.length;
    await maker.pass();
    const listed = await ownQuotes([game]);
    console.log(`# after q1 arrived: ${JSON.stringify(listed.map((q) => [q.positionType, q.oddsTick, q.remaining]))}`);
    expect(listed.map((q) => q.orderHash.toLowerCase()).sort()).toEqual([...admitted].sort());
    expect(mr.events(maker).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    const postedAfterReplay = postsArrived(mr, arrivedAfterReplay);
    const q1 = listed.find((q) => q.positionType === 0) as QuoteOnBook;
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    expect((await mr.position(game.gameId, mr.rig.addresses.spread, SPREAD_LINE, 0)).risk).toBe(A_CENT_AT_204);
    expect((await mr.position(game.gameId, mr.rig.addresses.spread, SPREAD_LINE, 1)).risk).toBe(0n);
    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'resumed')).toHaveLength(1);
    const skipped = await probe(q1, (await mr.rig.time()) + 1n);
    expect(skipped.filled).toBe(false);
    expect((skipped as { reason: string }).reason).toMatch(/NothingFilled/);
    const version = await mr.rig.read<bigint>(mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 's_version', [mr.account]);
    const signed = mr.events(maker).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString());
    expect(signed.length).toBeGreaterThan(0);
    for (const e of signed) expect(splitNonce(BigInt((e.order as { nonce: string }).nonce)).version).toBe(version);
    expect([postedWhileHeld, postedAfterReplay]).toEqual([0, 0]);
    expect(postsArrived(mr, arrivedAfterReplay, { gameId: game.gameId })).toBeGreaterThan(0);
  });
});

/** The posts of quotes that arrived at the courier while a restart was held, on every game, and those of one game's quotes from the restart on. */
interface HeldPosts {
  whileHeld: number;
  onGame: number;
}

/**
 * Deletes the records and restarts in `life`: held with nothing signed; the hand step, final, ends it once; the game's
 * quotes signed at the new version are returned, with the posts that arrived while held and the game's posts.
 */
async function releasedIn(life: 'ten-minutes' | 'five-minutes' | 'start', game: GameFixture): Promise<{ signed: EventLine[]; posts: HeldPosts }> {
  for (const name of readdirSync(maker.stateDir)) rmSync(join(maker.stateDir, name), { recursive: true, force: true });
  const arrivedLost = mr.courier.arrived.length;
  maker = await mr.restart(maker, { life });
  await maker.pass();
  await maker.pass();
  expect(mr.events(maker).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
  expect(mr.events(maker).filter((e) => e.kind === 'recordsLost')).toHaveLength(1);
  const postedWhileHeld = postsArrived(mr, arrivedLost);
  expect(await mr.handStep(maker)).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
  await mr.rig.mine(1);
  await maker.pass();
  await maker.pass();
  expect(mr.events(maker).filter((e) => e.kind === 'resumed')).toHaveLength(1);
  const version = await mr.rig.read<bigint>(mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 's_version', [mr.account]);
  const signed = mr.events(maker).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString());
  console.log(`# ${life}: ${JSON.stringify(signed.map((e) => [(e.order as { expiry: string }).expiry, (e.H as { time: string }).time]))}; the written start ${game.start}`);
  expect(signed).toHaveLength(QUOTES_PER_SPREAD_GAME);
  for (const e of signed) expect(splitNonce(BigInt((e.order as { nonce: string }).nonce)).version).toBe(version);
  return { signed, posts: { whileHeld: postedWhileHeld, onGame: postsArrived(mr, arrivedLost, { gameId: game.gameId }) } };
}

describe("the hold's release in the five-minute and start-only modes, and with the box's clock an hour ahead, on a rig of its own", () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_each_mode');
    maker = await openReleased(mr);
  });

  it('five minutes: the hand step, final, ends the hold, and the quotes go up at the new version, each expiring five minutes after its header', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const { signed, posts } = await releasedIn('five-minutes', game);
    for (const e of signed) {
      expect(BigInt((e.order as { expiry: string }).expiry)).toBe(BigInt((e.H as { time: string }).time) + FIVE_MINUTES_SECONDS);
    }
    expect(posts.whileHeld).toBe(0);
    expect(posts.onGame).toBeGreaterThan(0);
  });

  it('the start only: the hand step, final, ends the hold, and the quotes go up at the new version, each expiring at the written start', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const { signed, posts } = await releasedIn('start', game);
    for (const e of signed) expect(BigInt((e.order as { expiry: string }).expiry)).toBe(game.start);
    expect(posts.whileHeld).toBe(0);
    expect(posts.onGame).toBeGreaterThan(0);
  });

  it("the box's clock an hour ahead of the chain, ten minutes: the hand step, final, ends the hold, and the quotes go up at the new version, each signed an hour or more past its header's time and expiring ten minutes after it", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    const setFrom = await mr.rig.time();
    vi.setSystemTime(Number((setFrom + CASE_BLOCKS_SECONDS + HOUR) * 1000n));
    let counted: HeldPosts | null = null;
    try {
      const { signed, posts } = await releasedIn('ten-minutes', game);
      counted = posts;
      console.log(`# the clock an hour ahead: ${JSON.stringify(signed.map((e) => [e.at, (e.H as { time: string }).time]))}`);
      console.log(`# the clock's margin over the hour: ${JSON.stringify(signed.map((e) => (BigInt(Math.floor(Date.parse(e.at) / 1000)) - BigInt((e.H as { time: string }).time) - HOUR).toString()))} s; the header past the head the clock was set from: ${JSON.stringify(signed.map((e) => (BigInt((e.H as { time: string }).time) - setFrom).toString()))} s`);
      for (const e of signed) {
        const header = BigInt((e.H as { time: string }).time);
        expect(BigInt(Math.floor(Date.parse(e.at) / 1000))).toBeGreaterThanOrEqual(header + HOUR);
        expect(BigInt((e.order as { expiry: string }).expiry)).toBe(header + TEN_MINUTES_SECONDS);
      }
    } finally {
      vi.useRealTimers();
    }
    expect(counted?.whileHeld).toBe(0);
    expect(counted?.onGame).toBeGreaterThan(0);
  });
});

const TEN_MINUTES_SECONDS = 600n;
/**
 * How far this case's own blocks move the chain after it sets the box's clock: the hand step's block and the one mined
 * after it, each a second past the last, since the rig's chain runs ahead of its node's clock. The box's clock is set
 * this much more than an hour ahead, so that it is an hour or more ahead of the header that signs.
 */
const CASE_BLOCKS_SECONDS = 2n;
/** How far the lost instance's header is ahead of the one the restart's node is held at: half of a ten-minute life. */
const NODE_AHEAD_SECONDS = 300n;
/** The event kinds that would show the hold ended: a release record, "resumed", or a new signature. */
const RELEASE_KINDS: ReadonlySet<string> = new Set(['holdOperationEnded', 'resumed', 'quoteSigned']);

/** A new spread game the running maker quotes: its quote on the first side, as the book lists it. */
async function lostQ1(): Promise<QuoteOnBook> {
  const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
  await maker.pass();
  const q1 = (await ownQuotes([game])).find((q) => q.positionType === 0);
  if (q1 === undefined) throw new Error('the lost instance listed no q1');
  return q1;
}

/** The records deleted and a maker started on the folder in `life`, with any other settings given. */
async function lose(life: string, more: Record<string, unknown> = {}): Promise<void> {
  for (const name of readdirSync(maker.stateDir)) rmSync(join(maker.stateDir, name), { recursive: true, force: true });
  maker = await mr.restart(maker, { life, ...more });
}

/** The release lines in the restarted maker's records: none while it is held. */
const released = (): EventLine[] => mr.events(maker).filter((e) => RELEASE_KINDS.has(e.kind));

/** Chain time moved past `start` plus `life`, a block mined, and two passes. */
async function pastLife(start: bigint, life: bigint): Promise<void> {
  await mr.rig.increaseTime(start + life + 1n - (await mr.rig.time()));
  await mr.rig.mine(1);
  await maker.pass();
  await maker.pass();
}

/** Flow A's version on the matching contract at the latest block. */
async function versionNow(): Promise<bigint> {
  return mr.rig.read<bigint>(mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 's_version', [mr.account]);
}

/** The version a quote the running maker signed is signed at, from its own signed event. */
function signedVersion(q: QuoteOnBook): bigint {
  const e = mr.events(maker).find((x) => x.kind === 'quoteSigned' && String(x.orderHash).toLowerCase() === q.orderHash.toLowerCase());
  if (e === undefined) throw new Error(`no signed event for ${q.orderHash}`);
  return splitNonce(BigInt((e.order as { nonce: string }).nonce)).version;
}

/** The block a transaction is mined in, from its receipt once the node has mined it. */
async function blockOf(txHash: Hex): Promise<bigint> {
  return BigInt((await receiptOnceMined(mr.rig, txHash)).blockNumber);
}

/** The test's hand step, final: q1 is then skipped as cancelled, the maker resumes once, and signs only after the release. */
async function endedByHand(q1: QuoteOnBook): Promise<void> {
  expect(await mr.handStep(maker)).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
  await mr.rig.mine(1);
  await maker.pass();
  await maker.pass();
  const lines = mr.events(maker);
  expect(lines.filter((e) => e.kind === 'resumed')).toHaveLength(1);
  const releasedAt = lines.findIndex((e) => e.kind === 'holdOperationEnded');
  expect(releasedAt).toBeGreaterThan(-1);
  expect(lines.findIndex((e) => e.kind === 'quoteSigned')).toBeGreaterThan(releasedAt);
  const skipped = await probe(q1, (await mr.rig.time()) + 1n);
  expect(skipped.filled).toBe(false);
  expect((skipped as { reason: string }).reason).toMatch(/NothingFilled/);
}

describe("the hold's negative phases, on a rig of its own: no life and no node behind ends it", () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_hold');
    maker = await openReleased(mr, { life: 'start' });
  });

  it("a changed life, start-only to the default: the chain passes the restart's own ten minutes; still held, nothing signed, and q1 still fills; the hand step, final, ends it", async () => {
    const q1 = await lostQ1();
    const arrivedLost = mr.courier.arrived.length;
    await lose('ten-minutes');
    await maker.pass();
    const start = await mr.rig.time();
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'recordsLost')).toHaveLength(1);
    await pastLife(start, TEN_MINUTES_SECONDS);
    console.log(`# start to the default, past ten minutes: ${mr.events(maker).map((e) => e.kind).join(', ')}`);
    expect(released()).toEqual([]);
    const postedWhileHeld = postsArrived(mr, arrivedLost);
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    await endedByHand(q1);
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedLost)).toBeGreaterThan(0);
  });

  it("a changed life, ten minutes to five: the chain passes the restart's own five minutes while q1's ten are live; still held, nothing signed, and q1 still fills; the hand step, final, ends it", async () => {
    const q1 = await lostQ1();
    expect(BigInt(q1.expiry) - (await mr.rig.time())).toBeGreaterThan(FIVE_MINUTES_SECONDS + 2n);
    const arrivedLost = mr.courier.arrived.length;
    await lose('five-minutes');
    await maker.pass();
    const start = await mr.rig.time();
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'recordsLost')).toHaveLength(1);
    await pastLife(start, FIVE_MINUTES_SECONDS);
    console.log(`# ten to five, past five minutes: ${mr.events(maker).map((e) => e.kind).join(', ')}; q1 expires ${q1.expiry}, the chain at ${await mr.rig.time()}`);
    expect(released()).toEqual([]);
    const postedWhileHeld = postsArrived(mr, arrivedLost);
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    await endedByHand(q1);
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedLost)).toBeGreaterThan(0);
  });

  it("a lost node ahead: q1 signed from a header the restart's node has not reached; the chain passes the restart's own start plus ten minutes while q1 is live; still held, nothing signed, and q1 still fills; the hand step, final, ends it", async () => {
    maker = await mr.restart(maker, { life: 'ten-minutes' });
    await maker.pass();
    await mr.rig.mine(1);
    const behind = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    const behindTime = await mr.rig.time();
    await mr.rig.increaseTime(NODE_AHEAD_SECONDS);
    await mr.rig.mine(1);
    const q1 = await lostQ1();
    mr.holdNodeAt(behind);
    onTestFailed(() => mr.holdNodeAt(null));
    const arrivedLost = mr.courier.arrived.length;
    await lose('ten-minutes');
    await maker.pass();
    await maker.pass();
    const heldLines = mr.events(maker);
    console.log(`# the restart on the node behind: ${heldLines.map((e) => e.kind).join(', ')}`);
    mr.holdNodeAt(null);
    await pastLife(behindTime, TEN_MINUTES_SECONDS);
    console.log(`# past the restart's own start plus ten minutes: ${mr.events(maker).map((e) => e.kind).join(', ')}; q1 expires ${q1.expiry}, the chain at ${await mr.rig.time()}`);
    expect(BigInt(q1.expiry)).toBeGreaterThan((await mr.rig.time()) + 1n);
    expect(mr.events(maker).filter((e) => e.kind === 'recordsLost')).toHaveLength(1);
    expect(released()).toEqual([]);
    const postedWhileHeld = postsArrived(mr, arrivedLost);
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    await endedByHand(q1);
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedLost)).toBeGreaterThan(0);
  });

  it("a stale version with a slow clock: q1 signed at v1 after a cancel C; the restart's first reads from a node before C, the test process's clock an hour behind C's block; then C shown final at a coherent cut: still held, since C is not the hold's operation; q1 still fills; the hand step, final, ends it", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const beforeC = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    await mr.rig.write(mr.rig.accounts.maker, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'cancelAll', [mr.account]);
    const v1 = await versionNow();
    const cTime = await mr.rig.time();
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    const q1 = (await ownQuotes([game])).find((q) => q.positionType === 0);
    if (q1 === undefined) throw new Error('the lost instance listed no q1 at v1');
    expect(signedVersion(q1)).toBe(v1);
    mr.holdNodeAt(beforeC);
    onTestFailed(() => mr.holdNodeAt(null));
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(Number((cTime - HOUR) * 1000n));
    const arrivedLost = mr.courier.arrived.length;
    try {
      await lose('ten-minutes');
      await maker.pass();
      await maker.pass();
      console.log(`# the restart before C, the clock an hour behind: ${mr.events(maker).map((e) => e.kind).join(', ')}`);
      expect(released()).toEqual([]);
      mr.holdNodeAt(null);
      await mr.rig.mine(1);
      await maker.pass();
      await maker.pass();
      console.log(`# C shown final: ${mr.events(maker).map((e) => e.kind).join(', ')}`);
      expect(mr.events(maker).filter((e) => e.kind === 'recordsLost')).toHaveLength(1);
      expect(released()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    const postedWhileHeld = postsArrived(mr, arrivedLost);
    expect(await versionNow()).toBe(v1);
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    await endedByHand(q1);
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedLost)).toBeGreaterThan(0);
  });

  it("F above a pre-cancel H: the hand step's cancel mined in block K; a pass reads H at K − 1 and F at K: still held, with q1 already skipped as cancelled; the first pass whose H holds the receipt releases", async () => {
    const q1 = await lostQ1();
    const arrivedLost = mr.courier.arrived.length;
    await lose('ten-minutes');
    await maker.pass();
    await maker.pass();
    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
    if (step.kind !== 'sent') return;
    const k = await blockOf(step.txHash);
    mr.holdNodeAt(k - 1n);
    mr.finalAt(k);
    onTestFailed(() => {
      mr.holdNodeAt(null);
      mr.finalLag(0n);
    });
    await maker.pass();
    console.log(`# H at K − 1, F at K: ${mr.events(maker).map((e) => e.kind).join(', ')}`);
    expect(released()).toEqual([]);
    const postedWhileHeld = postsArrived(mr, arrivedLost);
    const skipped = await probe(q1, (await mr.rig.time()) + 1n);
    expect(skipped.filled).toBe(false);
    expect((skipped as { reason: string }).reason).toMatch(/NothingFilled/);
    mr.holdNodeAt(null);
    mr.finalLag(0n);
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    const lines = mr.events(maker);
    expect(lines.filter((e) => e.kind === 'resumed')).toHaveLength(1);
    const releasedAt = lines.findIndex((e) => e.kind === 'holdOperationEnded');
    expect(releasedAt).toBeGreaterThan(-1);
    expect(lines.findIndex((e) => e.kind === 'quoteSigned')).toBeGreaterThan(releasedAt);
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedLost)).toBeGreaterThan(0);
  });
});

/** How far behind the head the final block is held while a cancel's block must stay above it. */
const ABOVE_F_LAG = 5n;
/** Seconds the surviving branch's next block is moved, so that it is another block at the dropped one's number. */
const OTHER_BLOCK_SECONDS = 9n;

/** A transaction, its receipt and its block's header as one branch of the chain gave them. */
interface BranchAnswers {
  tx: unknown;
  receipt: Pick<RawReceipt, 'blockHash' | 'blockNumber'>;
  header: unknown;
}

/** The maker's node answers for a transaction and its block from `branch`, whatever the chain holds; returns the undo. */
function servedFrom(branch: BranchAnswers, txHash: Hex): () => void {
  const want = txHash.toLowerCase();
  const block = branch.receipt.blockHash.toLowerCase();
  return intercepting(mr.node, (c) => {
    const first = String(c.params[0] ?? '').toLowerCase();
    if (c.method === 'eth_getTransactionReceipt' && first === want) return { result: branch.receipt };
    if (c.method === 'eth_getTransactionByHash' && first === want) return { result: branch.tx };
    if (c.method === 'eth_getBlockByHash' && first === block) return { result: branch.header };
    return undefined;
  });
}

/** A transaction as the chain holds it now: itself, its receipt and its block's header. */
async function answersFor(txHash: Hex): Promise<BranchAnswers> {
  const receipt = (await mr.rig.rpc('eth_getTransactionReceipt', [txHash])) as BranchAnswers['receipt'];
  return { receipt, tx: await mr.rig.rpc('eth_getTransactionByHash', [txHash]), header: await mr.rig.rpc('eth_getBlockByHash', [receipt.blockHash, false]) };
}

/** The first transaction of the latest block. */
async function latestTx(): Promise<Hex> {
  const block = (await mr.rig.rpc('eth_getBlockByNumber', ['latest', false])) as { transactions: Hex[] };
  const tx = block.transactions[0];
  if (tx === undefined) throw new Error('the latest block holds no transaction');
  return tx;
}

/** A transaction and a block of another chain, as a node there would answer for them: made up. */
const FOREIGN_TX: Hex = `0x${'f0'.repeat(32)}`;
const FOREIGN_BLOCK: Hex = `0x${'f1'.repeat(32)}`;
const FOREIGN_CHAIN_ID = '0x1';

const rawSends = (): number => mr.node.forwarded.filter((c) => c.method === 'eth_sendRawTransaction').length;

const versionOfSigned = (e: EventLine): bigint => splitNonce(BigInt((e.order as { nonce: string }).nonce)).version;

/** The hold ended once, its release record before the first signature, and q1 skipped as cancelled. */
async function releasedOnce(q1: QuoteOnBook): Promise<EventLine[]> {
  const lines = mr.events(maker);
  expect(lines.filter((e) => e.kind === 'resumed')).toHaveLength(1);
  const releasedAt = lines.findIndex((e) => e.kind === 'holdOperationEnded');
  expect(releasedAt).toBeGreaterThan(-1);
  expect(lines.findIndex((e) => e.kind === 'quoteSigned')).toBeGreaterThan(releasedAt);
  const skipped = await probe(q1, (await mr.rig.time()) + 1n);
  expect(skipped.filled).toBe(false);
  expect((skipped as { reason: string }).reason).toMatch(/NothingFilled/);
  return lines;
}

describe('the hold across a reorganised chain, on a rig of its own', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_reorg');
    maker = await openReleased(mr, { life: 'ten-minutes' });
  });

  it("an orphaned receipt: the hand step's cancel mined in a block the chain drops before it is final; that receipt served from the dropped branch, which does not hold F: still held; not included again: still held, and the hand step refuses a second operation; the same transaction included again on the surviving branch, final there, ends the hold", async () => {
    const q1 = await lostQ1();
    const arrivedLost = mr.courier.arrived.length;
    await lose('ten-minutes');
    await maker.pass();
    await maker.pass();
    mr.finalLag(ABOVE_F_LAG);
    const snap = (await mr.rig.rpc('evm_snapshot', [])) as string;
    const sendsFrom = mr.node.forwarded.length;
    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
    if (step.kind !== 'sent') return;
    const raw = mr.node.forwarded.slice(sendsFrom).find((c) => c.method === 'eth_sendRawTransaction')?.params[0];
    if (typeof raw !== 'string') throw new Error('the hand step sent no raw transaction through the node');
    const receipt = await receiptOnceMined(mr.rig, step.txHash);
    const dropped: BranchAnswers = { receipt, tx: await mr.rig.rpc('eth_getTransactionByHash', [step.txHash]), header: await mr.rig.rpc('eth_getBlockByHash', [receipt.blockHash, false]) };
    await mr.rig.mine(1);
    await maker.pass();
    expect(released()).toEqual([]);
    await mr.rig.rpc('evm_revert', [snap]);
    await mr.rig.increaseTime(OTHER_BLOCK_SECONDS);
    await mr.rig.mine(Number(ABOVE_F_LAG) + 2);
    expect(await mr.rig.rpc('eth_getTransactionReceipt', [step.txHash])).toBeNull();
    mr.finalLag(0n);
    const unserve = servedFrom(dropped, step.txHash);
    await maker.pass();
    await maker.pass();
    unserve();
    console.log(`# the receipt on the dropped branch: ${JSON.stringify(mr.events(maker).filter((e) => e.kind === 'holdOperationRead').slice(-1))}`);
    expect(released()).toEqual([]);
    await maker.pass();
    await maker.pass();
    console.log(`# not included again: ${JSON.stringify(mr.events(maker).filter((e) => e.kind === 'holdOperationRead').slice(-1))}`);
    expect(released()).toEqual([]);
    const postedWhileHeld = postsArrived(mr, arrivedLost);
    expect(await mr.handStep(maker)).toMatchObject({ kind: 'refused', reason: 'operationOpen', n: 1 });
    await mr.rig.rpc('eth_sendRawTransaction', [raw]);
    expect(await blockOf(step.txHash)).toBeGreaterThan(BigInt(receipt.blockNumber));
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    await releasedOnce(q1);
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedLost)).toBeGreaterThan(0);
  });

  it("the same parent, E and E′: a cancel in E sets w while E stays above F, and the lost instance signs nothing at w; E dropped and the records lost; the restart's hand step lands in E′, another child of the same parent, sets w again and ends the hold; the first signature at w follows the release, and a Cross fills only the new quote", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const q1 = (await ownQuotes([game])).find((q) => q.positionType === 0);
    if (q1 === undefined) throw new Error('the lost instance listed no q1');
    const v = await versionNow();
    mr.finalLag(ABOVE_F_LAG);
    const parent = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    const snap = (await mr.rig.rpc('evm_snapshot', [])) as string;
    await mr.rig.write(mr.rig.accounts.maker, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'cancelAll', [mr.account]);
    const w = await versionNow();
    expect(w).toBeGreaterThan(v);
    const e = (await mr.rig.rpc('eth_getBlockByNumber', [toHex(parent + 1n), false])) as { hash: string; timestamp: Hex };
    const arrivedE = mr.courier.arrived.length;
    const postsAtW = (from: number): number =>
      mr.courier.arrived.slice(from).filter((a) => {
        const nonce = (a.body as { order?: OrderSeen } | null)?.order?.nonce;
        return a.method === 'POST' && a.path === ORDERS_PATH && nonce !== undefined && splitNonce(BigInt(nonce)).version === w;
      }).length;
    await maker.pass();
    await maker.pass();
    const lostAtW = mr.events(maker).filter((x) => x.kind === 'quoteSigned' && versionOfSigned(x) === w);
    console.log(`# the lost instance with E above F: ${lostAtW.length} signatures at w`);
    expect(lostAtW).toEqual([]);
    const postedAtW = postsAtW(arrivedE);
    await mr.rig.rpc('evm_revert', [snap]);
    await mr.rig.rpc('evm_setNextBlockTimestamp', [toHex(BigInt(e.timestamp) + OTHER_BLOCK_SECONDS)]);
    const arrivedLost = mr.courier.arrived.length;
    await lose('ten-minutes');
    await maker.pass();
    await maker.pass();
    expect(released()).toEqual([]);
    const postedWhileHeld = postsArrived(mr, arrivedLost);
    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
    if (step.kind !== 'sent') return;
    const ePrime = await receiptOnceMined(mr.rig, step.txHash);
    expect(BigInt(ePrime.blockNumber)).toBe(parent + 1n);
    expect(ePrime.blockHash).not.toBe(e.hash);
    expect(await versionNow()).toBe(w);
    mr.finalLag(0n);
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    const lines = await releasedOnce(q1);
    const atW = lines.filter((x) => x.kind === 'quoteSigned' && versionOfSigned(x) === w);
    expect(atW.length).toBeGreaterThan(0);
    const fresh = (await ownQuotes([game])).find((q) => q.positionType === 0);
    if (fresh === undefined) throw new Error('no new quote at w on the first side');
    expect(fresh.orderHash).not.toBe(q1.orderHash);
    expect(await probe(fresh, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    expect([postedAtW, postedWhileHeld]).toEqual([0, 0]);
    expect(postsAtW(arrivedLost)).toBeGreaterThan(0);
  });

  it("a hash that is not the hold's: the hand step's operation recorded and its broadcast withheld; the node then answers for its hash with C, a historical final cancelAll of Flow A at the version now final with q1 live at it, with another hold's operation, with another account's cancelAll, and with one from another chain: each refused, still held, its operation unchanged, nothing signed, and no second send; q1 still fills; the withheld transaction sent at last, final, ends the hold", async () => {
    const q0 = await lostQ1();
    await lose('ten-minutes');
    await maker.pass();
    const first = await mr.handStep(maker);
    if (first.kind !== 'sent') throw new Error(`the first hold's hand step: ${JSON.stringify(first)}`);
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    await releasedOnce(q0);
    const otherHold = await answersFor(first.txHash);
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await mr.rig.write(mr.rig.accounts.maker, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'cancelAll', [mr.account]);
    const c = await answersFor(await latestTx());
    await mr.rig.write(mr.rig.accounts.stranger, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'cancelAll', [mr.rig.accounts.stranger.address]);
    const otherAccount = await answersFor(await latestTx());
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    const q1 = (await ownQuotes([game])).find((q) => q.positionType === 0);
    if (q1 === undefined) throw new Error('no q1 at the version C set');
    expect(signedVersion(q1)).toBe(await versionNow());
    await lose('ten-minutes');
    await maker.pass();
    const withheld: string[] = [];
    const release = intercepting(mr.node, (call) => {
      if (call.method !== 'eth_sendRawTransaction') return undefined;
      withheld.push(String(call.params[0]));
      return { error: { code: -32000, message: 'withheld by the test' } };
    });
    const step = await mr.handStep(maker);
    release();
    expect(step).toMatchObject({ kind: 'sent', n: 1 });
    if (step.kind !== 'sent') return;
    expect(step.broadcast).not.toBe('accepted');
    expect(withheld).toHaveLength(1);
    const recorded = readOperation(maker.stateDir, step.holdId);
    const foreign: BranchAnswers = {
      tx: { ...(c.tx as Record<string, unknown>), hash: FOREIGN_TX, chainId: FOREIGN_CHAIN_ID },
      receipt: { ...c.receipt, blockHash: FOREIGN_BLOCK },
      header: null,
    };
    const candidates: Array<[string, BranchAnswers]> = [
      ['C', c],
      ['another hold', otherHold],
      ['another account', otherAccount],
      ['another chain', foreign],
    ];
    const arrivedHeld = mr.courier.arrived.length;
    const postedPerAnswer: Array<[string, number]> = [];
    for (const [name, candidate] of candidates) {
      const sends = rawSends();
      const undo = servedFrom(candidate, step.txHash);
      const arrivedHere = mr.courier.arrived.length;
      await maker.pass();
      await maker.pass();
      undo();
      console.log(`# ${name}: ${JSON.stringify(mr.events(maker).filter((e) => e.kind === 'holdOperationRead').at(-1))}`);
      expect(released()).toEqual([]);
      postedPerAnswer.push([name, postsArrived(mr, arrivedHere)]);
      expect(readOperation(maker.stateDir, step.holdId)).toEqual(recorded);
      expect(await mr.handStep(maker)).toMatchObject({ kind: 'refused', reason: 'operationOpen', n: 1 });
      expect(rawSends()).toBe(sends);
    }
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    await mr.rig.rpc('eth_sendRawTransaction', [withheld[0]]);
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    await releasedOnce(q1);
    expect(postedPerAnswer).toEqual(candidates.map(([name]) => [name, 0]));
    expect(postsArrived(mr, arrivedHeld)).toBeGreaterThan(0);
  });
});

/** Gas above a cancelAll's intrinsic and calldata floor cost, about 22,100, and below what its call spends: mined, and reverted. */
const OUT_OF_GAS = 25_000n;
/** Gas enough for any one call the test sends to the matching contract. */
const GAS_ENOUGH = 300_000n;
/** The program a restarted maker runs for each report: it appends the report's kind and line, as JSON, to the file it is given. */
const REPORT_PROGRAM = "import { appendFileSync } from 'node:fs';\nappendFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)) + '\\n');\n";

/** The folder that holds the report program and the file it writes. */
let reportFolder = '';
/** The file the report program writes, one report a line. */
let reportFile = '';

/** The reports run for one hold's operation, each its kind and line, in order. */
function operationReports(holdId: string): string[][] {
  if (!existsSync(reportFile)) return [];
  const all = readFileSync(reportFile, 'utf8').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as string[]);
  return all.filter((r) => String(r[1]).startsWith(`hold ${holdId}: `));
}

/** A q1 the running maker lists; then its records deleted, and a restart in the ten-minute life that holds and runs the report program. */
async function heldWithReports(): Promise<QuoteOnBook> {
  const q1 = await lostQ1();
  await lose('ten-minutes', { reportCommand: [process.execPath, join(reportFolder, 'report.mjs'), reportFile] });
  await maker.pass();
  return q1;
}

/**
 * The test's own transaction made the hold's operation 1: sent while the chain does not mine, then claimed for Flow A on
 * this chain and matching contract under the hold's id, and its hash recorded. The chain mines again only when told.
 */
async function asOperation(who: RigAccount, data: Hex, gas: bigint): Promise<{ holdId: string; txHash: Hex; recorded: OperationRead }> {
  const lost = mr.events(maker).filter((e) => e.kind === 'recordsLost').at(-1);
  if (lost === undefined) throw new Error('the restart made no hold');
  const holdId = String(lost.holdId);
  const set = maker.deps.set;
  await mr.rig.rpc('evm_setAutomine', [false]);
  const txHash = await mr.rig.wallet(who).sendTransaction({ to: mr.rig.addresses.matching, data, gas });
  expect(claimOperation(maker.stateDir, { holdId, n: 1, account: getAddress(mr.account), chainId: set.chainId, matching: getAddress(set.matching) })).toEqual({ kind: 'made' });
  expect(recordTransaction(maker.stateDir, holdId, 1, txHash)).toEqual({ kind: 'made' });
  return { holdId, txHash, recorded: readOperation(maker.stateDir, holdId) };
}

/** The chain mining again: what waits mined in one block, then each transaction mined as it comes. */
async function miningAgain(): Promise<void> {
  await mr.rig.mine(1);
  await mr.rig.rpc('evm_setAutomine', [true]);
}

/** A transaction's receipt status, as the chain gives it once it has mined the transaction. */
async function statusOf(txHash: Hex): Promise<string> {
  return (await receiptOnceMined(mr.rig, txHash)).status;
}

/** Two passes, held: no release record and no new signature, and the operation as recorded. Returns the hold's last reading. */
async function heldTwoPasses(holdId: string, recorded: OperationRead): Promise<EventLine | undefined> {
  await maker.pass();
  await maker.pass();
  expect(released()).toEqual([]);
  expect(readOperation(maker.stateDir, holdId)).toEqual(recorded);
  return mr.events(maker).filter((e) => e.kind === 'holdOperationRead' && e.holdId === holdId).at(-1);
}

/** The hand step run again while the operation is open: refused, with no second send. */
async function noSecondSend(): Promise<void> {
  const sends = rawSends();
  expect(await mr.handStep(maker)).toMatchObject({ kind: 'refused', reason: 'operationOpen', n: 1 });
  expect(rawSends()).toBe(sends);
}

describe('a receipt that does not prove it, on a rig of its own', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_receipt');
    maker = await openReleased(mr, { life: 'ten-minutes' });
    reportFolder = mkdtempSync(join(tmpdir(), 'maker-reports-'));
    reportFile = join(reportFolder, 'reports.ndjson');
    writeFileSync(join(reportFolder, 'report.mjs'), REPORT_PROGRAM);
  });
  afterEach(async () => {
    await mr.rig.rpc('evm_setAutomine', [true]);
  });
  afterAll(() => {
    rmSync(reportFolder, { recursive: true, force: true });
  });

  it("pending: the hold's operation a cancelAll of Flow A's that the chain has not mined: still held, nothing signed, no report but the hold's, the operation kept, and the hand step run again sends nothing; mined and final, it ends the hold", async () => {
    const q1 = await heldWithReports();
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    const op = await asOperation(mr.rig.accounts.maker, cancelAllInput(mr.account), GAS_ENOUGH);
    const arrivedHeld = mr.courier.arrived.length;
    const reading = await heldTwoPasses(op.holdId, op.recorded);
    const postedHeld = postsArrived(mr, arrivedHeld);
    console.log(`# pending: ${JSON.stringify(reading)}`);
    expect(reading).toMatchObject({ branch: 'notResolved', reason: `${op.txHash} is pending` });
    await noSecondSend();
    expect(operationReports(op.holdId)).toEqual([]);
    await miningAgain();
    expect(await statusOf(op.txHash)).toBe('0x1');
    await maker.pass();
    await maker.pass();
    await releasedOnce(q1);
    expect(postedHeld).toBe(0);
    expect(postsArrived(mr, arrivedHeld)).toBeGreaterThan(0);
  });

  it("reverted: the hold's operation a cancelAll of Flow A's mined and reverted, final: still held, nothing signed, reported with \"run the step again\", and q1 still fills; the hand step run again makes operation 2, which, final, ends the hold", async () => {
    const q1 = await heldWithReports();
    const op = await asOperation(mr.rig.accounts.maker, cancelAllInput(mr.account), OUT_OF_GAS);
    await miningAgain();
    expect(await statusOf(op.txHash)).toBe('0x0');
    const block = await blockOf(op.txHash);
    const arrivedHeld = mr.courier.arrived.length;
    const reading = await heldTwoPasses(op.holdId, op.recorded);
    const postedHeld = postsArrived(mr, arrivedHeld);
    console.log(`# reverted: ${JSON.stringify(reading)}`);
    expect(reading).toMatchObject({ branch: 'runAgain', reason: `${op.txHash} reverted in final block ${block}` });
    expect(operationReports(op.holdId)).toEqual([['held', `hold ${op.holdId}: ${op.txHash} reverted in final block ${block}; run the step again`]]);
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    expect(await mr.handStep(maker)).toMatchObject({ kind: 'sent', holdId: op.holdId, n: 2, broadcast: 'accepted' });
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    await releasedOnce(q1);
    expect(postedHeld).toBe(0);
    expect(postsArrived(mr, arrivedHeld)).toBeGreaterThan(0);
  });

  it("another account: the hold's operation the stranger's own cancelAll, final: still held, nothing signed, reported as reconciliation required, the operation kept, q1 still fills, and the hand step run again sends nothing", async () => {
    const q1 = await heldWithReports();
    const stranger = mr.rig.accounts.stranger;
    const op = await asOperation(stranger, cancelAllInput(stranger.address), GAS_ENOUGH);
    await miningAgain();
    expect(await statusOf(op.txHash)).toBe('0x1');
    const why = `the transaction is sent from ${getAddress(stranger.address)}, not the account ${getAddress(mr.account)}`;
    const arrivedHeld = mr.courier.arrived.length;
    const reading = await heldTwoPasses(op.holdId, op.recorded);
    const postedHeld = postsArrived(mr, arrivedHeld);
    console.log(`# another account: ${JSON.stringify(reading)}`);
    expect(reading).toMatchObject({ branch: 'reconcile', reason: why });
    expect(operationReports(op.holdId)).toEqual([['held', `hold ${op.holdId}: ${why}; reconciliation required`]]);
    await noSecondSend();
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    expect(postedHeld).toBe(0);
  });

  it("another call: the hold's operation raiseFloor from Flow A's key, on a line q1 is not on, final: still held, nothing signed, reported as reconciliation required, the operation kept, q1 still fills, and the hand step run again sends nothing", async () => {
    maker = await openReleased(mr, { life: 'ten-minutes' });
    const q1 = await heldWithReports();
    const floor = encodeFunctionData({
      abi: mr.rig.abis.OspexMatching as Abi,
      functionName: 'raiseFloor',
      args: [mr.account, mr.rig.gameId, mr.rig.addresses.moneyline, 0, (await mr.rig.time()) + FLOOR_AHEAD],
    });
    const op = await asOperation(mr.rig.accounts.maker, floor, GAS_ENOUGH);
    await miningAgain();
    expect(await statusOf(op.txHash)).toBe('0x1');
    const why = `the transaction's call is not cancelAll(${getAddress(mr.account)})`;
    const arrivedHeld = mr.courier.arrived.length;
    const reading = await heldTwoPasses(op.holdId, op.recorded);
    const postedHeld = postsArrived(mr, arrivedHeld);
    console.log(`# another call: ${JSON.stringify(reading)}`);
    expect(reading).toMatchObject({ branch: 'reconcile', reason: why });
    expect(operationReports(op.holdId)).toEqual([['held', `hold ${op.holdId}: ${why}; reconciliation required`]]);
    await noSecondSend();
    expect(await probe(q1, (await mr.rig.time()) + 1n)).toMatchObject({ filled: true });
    expect(postedHeld).toBe(0);
  });
});

/** One quote's reservation as the maker's state file holds it, read from the folder the maker runs on. */
function storedOf(hash: Hex): StoredReservation | undefined {
  const loaded = loadState(maker.stateDir);
  if (loaded.kind !== 'state') throw new Error(`the state in ${maker.stateDir} is ${loaded.kind}`);
  return loaded.state.reservations.find((s) => s.orderHash.toLowerCase() === hash.toLowerCase());
}

/** Each quote the maker signed on one side of a game since an event line, as its line and its risk. */
function signedOnSide(from: number, gameId: bigint, side: 0 | 1): Array<[number, bigint]> {
  return since(from).flatMap((e): Array<[number, bigint]> => {
    const o = e.order as { gameId?: string; positionType?: number; lineTicks?: number; riskAmount?: string } | undefined;
    return e.kind === 'quoteSigned' && o?.gameId === gameId.toString() && Number(o.positionType) === side ? [[Number(o.lineTicks), BigInt(String(o.riskAmount))]] : [];
  });
}

/** The spread at the golden −3.5 with its prices moved to −115 and −105: each quote on it is replaced on the same line. */
const REPRICED = { ...MOVED, homeLine: -3.5, awayLine: 3.5, homeOddsAmerican: -115, awayOddsAmerican: -105 };

const stopAnswersOf = (from: number, hash: Hex): EventLine[] => since(from).filter((e) => e.kind === 'stopAnswer' && String(e.hash).toLowerCase() === hash.toLowerCase());

describe('a hand-off kept across a kill, on a rig of its own', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_handoff');
    maker = await openReleased(mr);
  });

  it("a cent's Cross mined and not final when the prices move, B's stop answered with its hand-off, then the maker killed: the restart keeps B handed off with that transaction and stops it no more; B still counted on its line, so nothing on B while the Cross's block is above F, as A is replaced; B replaced, less the cent, and its reservation dropped, at the pass that shows the Cross final", async () => {
    const spread = mr.rig.addresses.spread;
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const first = await ownQuotes([game]);
    expect(first.map((q) => [q.lineTicks, q.positionType]).sort()).toEqual([
      [SPREAD_LINE, 0],
      [SPREAD_LINE, 1],
    ]);
    const b = first.find((q) => q.positionType === 1) as QuoteOnBook;
    const size = BigInt(b.remaining);
    const below = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    mr.stack.proxy.setFinal(below);
    mr.finalAt(below);
    let postedOnB: number | null = null;
    try {
      const bet = await mr.takeUntil({ gameId: game.gameId, scorer: spread, lineTicks: SPREAD_LINE, positionType: 0, oddsTick: CROSSING[FLOOR_TICK] ?? 0, risk: CENT }, 'pending');
      expect(bet.state).toBe('pending');
      expect((await mr.position(game.gameId, spread, SPREAD_LINE, 1)).risk).toBe(A_CENT_AT_204);
      await mr.serve(game.key, { spread: REPRICED });
      const moved = mr.events(maker).length;
      await maker.pass();
      const answer = stopAnswersOf(moved, b.orderHash);
      console.log(`# the price move's answer for B: ${JSON.stringify(answer.map((e) => [e.status, e.handOff]))}`);
      expect(answer).toHaveLength(1);
      expect(answer[0]).toMatchObject({ status: 'stopped', handOff: { txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });
      const txHash = (answer[0]?.handOff as { txHash: Hex }).txHash;
      expect(BigInt((await receiptOnceMined(mr.rig, txHash)).blockNumber)).toBeGreaterThan(below);
      maker = await mr.restart(maker);
      expect(storedOf(b.orderHash)).toMatchObject({ state: 'handedOff', handOffTx: txHash, handOffFinal: false });
      const restarted = mr.events(maker).length;
      const arrivedRestarted = mr.courier.arrived.length;
      for (let i = 0; i < 2; i++) {
        await mr.rig.mine(1);
        await maker.pass();
      }
      console.log(`# above F, after the restart: B signed ${JSON.stringify(signedOnSide(restarted, game.gameId, 1).map(String))}, A signed ${JSON.stringify(signedOnSide(restarted, game.gameId, 0).map(String))}`);
      expect(stopAnswersOf(restarted, b.orderHash)).toEqual([]);
      expect(signedOnSide(restarted, game.gameId, 1)).toEqual([]);
      expect(signedOnSide(restarted, game.gameId, 0)).toEqual([[SPREAD_LINE, size]]);
      expect(storedOf(b.orderHash)).toMatchObject({ state: 'handedOff', handOffTx: txHash, handOffFinal: false });
      postedOnB = postsArrived(mr, arrivedRestarted, { gameId: game.gameId, side: 1 });
    } finally {
      mr.stack.proxy.setFinal(null);
      mr.stack.proxy.finalFollows(0n);
      mr.finalLag(0n);
    }
    await mr.rig.mine(1);
    const shown = mr.events(maker).length;
    const arrivedShown = mr.courier.arrived.length;
    await maker.pass();
    console.log(`# the pass that shows the Cross final: B signed ${JSON.stringify(signedOnSide(shown, game.gameId, 1).map(String))}`);
    expect(storedOf(b.orderHash)).toBeUndefined();
    expect(signedOnSide(shown, game.gameId, 1)).toEqual([[SPREAD_LINE, size - A_CENT_AT_204]]);
    expect(postedOnB).toBe(0);
    expect(postsArrived(mr, arrivedShown, { gameId: game.gameId, side: 1 })).toBeGreaterThan(0);
  });
});

/** The courier's answer to a post it admits to the book. */
const ADMITTED = 201;
/** The moneyline's line: it has none. */
const MONEYLINE_LINE = 0;
/** A market's two sides, by their position types. */
const BOTH_SIDES = [0, 1];
/** A receipt's status when its transaction succeeded. */
const SUCCEEDED = '0x1';
/** The node's answer to a broadcast the test withholds. */
const WITHHELD = { error: { code: -32000, message: 'withheld by the test' } };
/** What the read phase finds of a receipt whose block is above the final tip. */
const NOT_FINAL = { kind: 'notFinal' } as const;

/** An order as the maker's quoteSigned line and the courier's post both carry it. */
interface OrderSeen {
  gameId: string;
  scorer: string;
  lineTicks: number;
  positionType: number;
  riskAmount: string;
  nonce: string;
}

/** Whether an order is on a market's line: its scorer and its line. */
const onLine = (o: OrderSeen, scorer: Address, lineTicks: number): boolean => getAddress(o.scorer) === getAddress(scorer) && Number(o.lineTicks) === lineTicks;

/** The orders the maker signed for one game since event line `from`. */
function signedSince(from: number, gameId: bigint): OrderSeen[] {
  return since(from).flatMap((e) => (e.kind === 'quoteSigned' && (e.order as OrderSeen).gameId === gameId.toString() ? [e.order as OrderSeen] : []));
}

/** The orders posted to the courier from request `from` on, of one game where one is named, each with the courier's answer. */
function postedSince(from: number, gameId?: bigint): Array<{ status: number; order: OrderSeen }> {
  return mr.courier.seen.flatMap((s, i) => {
    if (i < from || s.method !== 'POST' || s.path !== ORDERS_PATH) return [];
    const order = (mr.courier.bodies[i] as { order: OrderSeen }).order;
    return gameId === undefined || order.gameId === gameId.toString() ? [{ status: s.status, order }] : [];
  });
}

/** The hold as the maker's state file holds it, read from the folder the maker runs on. */
function savedHold(): unknown {
  const loaded = loadState(maker.stateDir);
  if (loaded.kind !== 'state') throw new Error(`the state in ${maker.stateDir} is ${loaded.kind}`);
  return loaded.state.hold;
}

/** The hold saved with a reading: its id, and the reading as the judge's branch and reason. */
const heldWith = (holdId: string, reading: EventLine | undefined): { id: string; lastRead: string } => ({ id: holdId, lastRead: `${String(reading?.branch)}: ${String(reading?.reason)}` });

/**
 * The seam between what the maker's node answered and the maker's own judge of the hold, a fixture at that boundary:
 * each read phase is the maker's own, of the hash `readTx` in place of the operation's where one is given, and once it
 * completes, the hand step's facts it returns take `facts`' fields before the pass judges them. No coherent node
 * returns facts so changed. Returns the undo, which puts the maker's read phase back.
 */
function factsSeam(facts: { txHash?: Hex; finality?: typeof NOT_FINAL }, readTx?: Hex): () => void {
  const deps = maker.deps;
  const own = deps.read;
  deps.read = async (input, started) => {
    const phase = await own(readTx === undefined ? input : { ...input, holdTx: readTx }, started);
    if (phase.kind !== 'read' || phase.result.handStep === null) return phase;
    return { ...phase, result: { ...phase.result, handStep: { ...phase.result.handStep, ...facts } } };
  };
  return () => {
    deps.read = own;
  };
}

/**
 * The maker's signer watched: at each signature it makes, the hold its state file holds at that moment. Returns what
 * was seen and the undo, which puts the maker's signer back.
 */
function holdAtEachSignature(): { seen: unknown[]; undo: () => void } {
  const deps = maker.deps;
  const own = deps.signer;
  const seen: unknown[] = [];
  deps.signer = {
    address: own.address,
    signTypedData: (args) => {
      seen.push(savedHold());
      return own.signTypedData(args);
    },
  };
  return {
    seen,
    undo: () => {
      deps.signer = own;
    },
  };
}

/** Two passes that read the hold's own operation as it is: the hold ends once, and no signature is made before its end is saved. */
async function releasedSaved(q1: QuoteOnBook): Promise<void> {
  const watch = holdAtEachSignature();
  try {
    await maker.pass();
    await maker.pass();
  } finally {
    watch.undo();
  }
  await releasedOnce(q1);
  expect(watch.seen.length).toBeGreaterThan(0);
  for (const hold of watch.seen) expect(hold).toBeNull();
  expect(savedHold()).toBeNull();
}

/** A fresh spread game the maker quotes after a cancelAll C from Flow A's key; then the records lost, and a restart that holds. Returns q1 and C. */
async function heldAfterC(): Promise<{ q1: QuoteOnBook; c: Hex }> {
  const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
  await mr.rig.write(mr.rig.accounts.maker, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'cancelAll', [mr.account]);
  const c = await latestTx();
  await mr.rig.mine(1);
  await maker.pass();
  await maker.pass();
  const q1 = (await ownQuotes([game])).find((q) => q.positionType === 0);
  if (q1 === undefined) throw new Error('no q1 at the version C set');
  expect(signedVersion(q1)).toBe(await versionNow());
  await lose('ten-minutes');
  await maker.pass();
  return { q1, c };
}

describe('each guard seen alone, on a rig of its own', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_alone');
    maker = await openReleased(mr, { life: 'ten-minutes' });
  });
  afterEach(() => {
    mr.finalLag(0n);
  });

  it("a cancelAll from Flow A's key sets w above F, and a fresh game has room: held for the version, nothing signed or posted at w; once w is final, both sides signed at w at the full size and admitted", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await mr.rig.mine(Number(ABOVE_F_LAG));
    const v = await versionNow();
    mr.finalLag(ABOVE_F_LAG);
    await mr.rig.write(mr.rig.accounts.maker, mr.rig.addresses.matching, mr.rig.abis.OspexMatching as Abi, 'cancelAll', [mr.account]);
    const w = await versionNow();
    expect(w).toBeGreaterThan(v);
    const at = mr.events(maker).length;
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    await maker.pass();
    await maker.pass();
    const postedWhileHeld = postsArrived(mr, arrivedFrom, { gameId: game.gameId });
    console.log(`# w above F: ${JSON.stringify(since(at).filter((e) => e.kind === 'held'))}`);
    expect(signedSince(at, game.gameId)).toEqual([]);
    expect(postedSince(from, game.gameId)).toEqual([]);
    expect(since(at).filter((e) => e.kind === 'held' && e.hold === 'version')).toMatchObject([{ state: 'held', versionAtH: w.toString(), versionAtFinalTip: v.toString() }]);
    mr.finalLag(0n);
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    const signed = signedSince(at, game.gameId);
    expect(signed.map((o) => Number(o.positionType)).sort()).toEqual(BOTH_SIDES);
    for (const o of signed) {
      expect(splitNonce(BigInt(o.nonce)).version).toBe(w);
      expect(BigInt(o.riskAmount)).toBe(maker.deps.settings.size);
    }
    const posted = postedSince(from, game.gameId);
    expect(posted.map((p) => [Number(p.order.positionType), p.status]).sort()).toEqual(BOTH_SIDES.map((side) => [side, ADMITTED]));
    for (const p of posted) {
      expect(splitNonce(BigInt(p.order.nonce)).version).toBe(w);
      expect(BigInt(p.order.riskAmount)).toBe(maker.deps.settings.size);
    }
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedFrom, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it("raiseFloor on a fresh spread line above H's time: that line held for its floor, nothing signed or posted on it while the moneyline is signed and admitted; a second under the floor, still nothing; at the floor, both sides signed numbered at the floor and admitted", async () => {
    const { matching, spread, moneyline } = mr.rig.addresses;
    const game = await mr.tiedGame({ odds: { total: null } });
    const T = (await mr.rig.time()) + FLOOR_AHEAD;
    await mr.rig.write(mr.rig.accounts.maker, matching, mr.rig.abis.OspexMatching as Abi, 'raiseFloor', [mr.account, game.gameId, spread, SPREAD_LINE, T]);
    const onSpread = (o: OrderSeen): boolean => onLine(o, spread, SPREAD_LINE);
    const at = mr.events(maker).length;
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    await maker.pass();
    const postedUnderFloor = postsArrived(mr, arrivedFrom, { gameId: game.gameId, scorer: spread, lineTicks: SPREAD_LINE });
    console.log(`# under the floor: ${JSON.stringify(since(at).filter((e) => e.kind === 'held'))}`);
    expect(signedSince(at, game.gameId).filter(onSpread)).toEqual([]);
    expect(postedSince(from, game.gameId).filter((p) => onSpread(p.order))).toEqual([]);
    const floors = since(at).filter((e) => e.kind === 'held' && e.hold === 'floor');
    expect(floors).toMatchObject([{ state: 'held', floor: T.toString() }]);
    expect(BigInt(String(floors[0]?.hTime))).toBeLessThan(T);
    expect(signedSince(at, game.gameId).filter((o) => onLine(o, moneyline, MONEYLINE_LINE)).length).toBeGreaterThan(0);
    expect(postedSince(from, game.gameId).filter((p) => onLine(p.order, moneyline, MONEYLINE_LINE) && p.status === ADMITTED).length).toBeGreaterThan(0);
    await mr.rig.setNextBlockTime(T - 1n);
    await mr.rig.mine(1);
    expect(await mr.rig.time()).toBe(T - 1n);
    const arrivedBelowFloor = mr.courier.arrived.length;
    await maker.pass();
    expect(signedSince(at, game.gameId).filter(onSpread)).toEqual([]);
    const postedBelowFloor = postsArrived(mr, arrivedBelowFloor, { gameId: game.gameId, scorer: spread, lineTicks: SPREAD_LINE });
    await mr.rig.setNextBlockTime(T);
    await mr.rig.mine(1);
    expect(await mr.rig.time()).toBe(T);
    const atFloor = mr.courier.seen.length;
    await maker.pass();
    const signed = signedSince(at, game.gameId).filter(onSpread);
    expect(signed.map((o) => Number(o.positionType)).sort()).toEqual(BOTH_SIDES);
    for (const o of signed) expect(splitNonce(BigInt(o.nonce)).orderNumber).toBe(T);
    const posted = postedSince(atFloor, game.gameId).filter((p) => onSpread(p.order));
    expect(posted.map((p) => [Number(p.order.positionType), p.status]).sort()).toEqual(BOTH_SIDES.map((side) => [side, ADMITTED]));
    expect(postedBelowFloor).toBe(0);
    expect(postsArrived(mr, arrivedBelowFloor, { gameId: game.gameId, scorer: spread, lineTicks: SPREAD_LINE })).toBeGreaterThan(0);
    expect(postedUnderFloor).toBe(0);
  });

  it("a receipt not final with every version equal, a fixture at the read's boundary: the hand step's cancel succeeded and is final, and its block is given to the judge as above the final tip: still held, the hold and the operation as saved, nothing signed or posted; the same cut read as it is ends the hold once, saved before any signature", async () => {
    const q1 = await lostQ1();
    await lose('ten-minutes');
    await maker.pass();
    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
    if (step.kind !== 'sent') return;
    await mr.rig.mine(1);
    const k = await blockOf(step.txHash);
    const head = await mr.rig.rpc('eth_blockNumber', []);
    const recorded = readOperation(maker.stateDir, step.holdId);
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    const undo = factsSeam({ finality: NOT_FINAL });
    let reading: EventLine | undefined;
    try {
      reading = await heldTwoPasses(step.holdId, recorded);
    } finally {
      undo();
    }
    const postedHeld = postsArrived(mr, arrivedFrom);
    console.log(`# the block given as above the final tip: ${JSON.stringify(reading)}`);
    expect(reading).toMatchObject({ branch: 'notResolved', reason: `the receipt's block ${k} is above the final tip` });
    expect(savedHold()).toEqual(heldWith(step.holdId, reading));
    expect(postedSince(from)).toEqual([]);
    expect(await mr.rig.rpc('eth_blockNumber', [])).toBe(head);
    await releasedSaved(q1);
    expect(postedHeld).toBe(0);
    expect(postsArrived(mr, arrivedFrom)).toBeGreaterThan(0);
  });

  it("a transaction that is not the hold's own, a fixture at the read's boundary: operation B recorded and its broadcast withheld, and C a final cancelAll from Flow A's key at the version now final; B's facts given C's transaction: still held, the hold and the operation as saved, nothing signed or posted, and no second send; B sent and final ends the hold once, saved before any signature", async () => {
    const { q1, c } = await heldAfterC();
    const withheld: string[] = [];
    const release = intercepting(mr.node, (call) => {
      if (call.method !== 'eth_sendRawTransaction') return undefined;
      withheld.push(String(call.params[0]));
      return WITHHELD;
    });
    const step = await mr.handStep(maker);
    release();
    expect(step).toMatchObject({ kind: 'sent', n: 1 });
    if (step.kind !== 'sent') return;
    expect(step.broadcast).not.toBe('accepted');
    expect(withheld).toHaveLength(1);
    const recorded = readOperation(maker.stateDir, step.holdId);
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    const undo = factsSeam({ txHash: step.txHash }, c);
    let reading: EventLine | undefined;
    try {
      reading = await heldTwoPasses(step.holdId, recorded);
    } finally {
      undo();
    }
    const postedHeld = postsArrived(mr, arrivedFrom);
    console.log(`# B's facts with C's transaction: ${JSON.stringify(reading)}`);
    expect(reading).toMatchObject({ branch: 'reconcile', reason: `the transaction read is ${c}, not the operation's ${step.txHash}` });
    expect(savedHold()).toEqual(heldWith(step.holdId, reading));
    expect(postedSince(from)).toEqual([]);
    await noSecondSend();
    await mr.rig.rpc('eth_sendRawTransaction', [withheld[0]]);
    await mr.rig.mine(1);
    await releasedSaved(q1);
    expect(postedHeld).toBe(0);
    expect(postsArrived(mr, arrivedFrom)).toBeGreaterThan(0);
  });

  it("facts that are not the hold's own, a fixture at the read's boundary: operation B mined and final, and C a final cancelAll from Flow A's key before it; C's facts given B's transaction: still held, the hold and the operation as saved, nothing signed or posted, and no second send; B's own facts end the hold once, saved before any signature", async () => {
    const { q1, c } = await heldAfterC();
    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', n: 1, broadcast: 'accepted' });
    if (step.kind !== 'sent') return;
    await mr.rig.mine(1);
    expect(await statusOf(step.txHash)).toBe(SUCCEEDED);
    const recorded = readOperation(maker.stateDir, step.holdId);
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    const undo = factsSeam({ txHash: c });
    let reading: EventLine | undefined;
    try {
      reading = await heldTwoPasses(step.holdId, recorded);
    } finally {
      undo();
    }
    const postedHeld = postsArrived(mr, arrivedFrom);
    console.log(`# C's facts with B's transaction: ${JSON.stringify(reading)}`);
    expect(reading).toMatchObject({ branch: 'notResolved', reason: `operation 1's transaction ${step.txHash} was not read at this cut` });
    expect(savedHold()).toEqual(heldWith(step.holdId, reading));
    expect(postedSince(from)).toEqual([]);
    const sends = rawSends();
    expect(await mr.handStep(maker)).toMatchObject({ kind: 'refused', reason: 'released', n: 1 });
    expect(rawSends()).toBe(sends);
    await releasedSaved(q1);
    expect(postedHeld).toBe(0);
    expect(postsArrived(mr, arrivedFrom)).toBeGreaterThan(0);
  });
});

describe('a start stop with no known answer, on a rig of its own', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_restart_unanswered');
    maker = await openReleased(mr, { life: 'ten-minutes' });
  });

  it("a restart whose start stop is delivered and its answer lost, beside a fresh tied game that every other gate lets through: a complete pass with that stop still open, nothing signed and nothing posted, the fresh game's included; once that stop is answered, the fresh game's two sides signed at the full size and admitted", async () => {
    const old = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const quoted = (await ownQuotes([old])).map((q) => q.orderHash.toLowerCase()).sort();
    expect(quoted).toHaveLength(QUOTES_PER_SPREAD_GAME);
    expect(maker.state().reservations.filter((s) => s.state === 'live').map((s) => s.orderHash.toLowerCase()).sort()).toEqual(quoted);
    const fresh = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    maker = await mr.restart(maker);
    const head = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    const at = mr.events(maker).length;
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    mr.courier.once('POST', '/v1/stops', { drop: true });
    const first = await maker.pass();
    const postedFirstPass = postsArrived(mr, arrivedFrom);
    const read = since(at).filter((e) => e.kind === 'startStops');
    console.log(`# the start's stop with no answer: ${JSON.stringify({ first, read, answers: since(at).filter((e) => e.kind === 'stopAnswer'), open: [...maker.memory.start.open] })}`);
    expect(first.kind).toBe('complete');
    expect(maker.state().hold).toBeNull();
    expect(read).toMatchObject([{ state: 'read', unknown: 0 }]);
    expect(BigInt(String(read[0]?.block))).toBeLessThanOrEqual(head);
    expect(BigInt(String(await mr.rig.rpc('eth_blockNumber', [])))).toBe(head);
    expect(mr.courier.seen.slice(from).filter((s) => s.path === '/v1/stops').map((s) => [s.status, s.taken])).toEqual([[200, 'drop']]);
    expect(stopRequestsSince(from).map((s) => s.hashes.map((h) => h.toLowerCase()).sort())).toEqual([quoted]);
    expect(since(at).filter((e) => e.kind === 'stopAnswer')).toMatchObject([{ answer: 'unresolved' }]);
    expect(maker.memory.start.inventory).toBe('done');
    expect([...maker.memory.start.open].sort()).toEqual(quoted);
    expect(since(at).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(postedSince(from)).toEqual([]);
    const at2 = mr.events(maker).length;
    const from2 = mr.courier.seen.length;
    const second = await maker.pass();
    console.log(`# that stop answered: ${JSON.stringify({ second, answers: since(at2).filter((e) => e.kind === 'stopAnswer') })}`);
    expect(second.kind).toBe('complete');
    expect(stopRequestsSince(from2).map((s) => s.hashes.map((h) => h.toLowerCase()).sort())).toEqual([quoted]);
    expect(since(at2).filter((e) => e.kind === 'stopAnswer').map((e) => [String(e.hash).toLowerCase(), e.status]).sort()).toEqual(quoted.map((h) => [h, 'already stopped']));
    expect(maker.memory.start.open.size).toBe(0);
    const signed = signedSince(at2, fresh.gameId);
    expect(signed.map((o) => Number(o.positionType)).sort()).toEqual(BOTH_SIDES);
    for (const o of signed) expect(BigInt(o.riskAmount)).toBe(maker.deps.settings.size);
    const posted = postedSince(from2, fresh.gameId);
    expect(posted.map((p) => [Number(p.order.positionType), p.status]).sort()).toEqual(BOTH_SIDES.map((side) => [side, ADMITTED]));
    expect(lastIndex(from2, '/v1/stops')).toBeLessThan(firstIndex(from2, ORDERS_PATH));
    expect(postedFirstPass).toBe(0);
    expect(postsArrived(mr, arrivedFrom, { gameId: fresh.gameId })).toBeGreaterThan(0);
  });
});
