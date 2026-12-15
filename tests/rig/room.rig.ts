// It never signs past its size or its directional limit: the room a restart reads back, the line's threshold, a fill
// that lands between a pass's header and its stop's answer, and the immediate pass that may sign a replacement only
// from a header past the stop. Each game here quotes the spread alone, −3.5 at 204 on both sides; the bettor's cent
// crosses a quote at 196. One cent fills 96 lots of the quote: 9,600 of Flow A's risk against 9,984 of its profit.

import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest';

import { CENT, openReleased, ownOn, postsArrived, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig } from './maker.js';

const CROSS_204 = 196;
/** One cent's fill of a quote at 204, in Flow A's risk. */
const CENT_FILL = 9_600n;
const THRESHOLD = 1_000_000n;
/** A tick long enough for an ordinary pass to end inside it, so the loop waits there for a block past the stop. */
const LONG_TICK = 20;
/** A hand-off no courier made: its transaction and bet hashes are made up. */
const FAKE_TX = `0x${'ab'.repeat(32)}`;
const FAKE_BET = `0x${'cd'.repeat(32)}`;

let mr: MakerRig;
let maker: MakerOnRig;

beforeAll(async () => {
  mr = await startMakerRig('mm_room');
  maker = await openReleased(mr);
});
afterAll(async () => {
  await mr?.close();
});

const spreadOnly = async (): Promise<GameFixture> => mr.tiedGame({ odds: { moneyline: null, total: null } });

/** Flow A's quote on one side of a game's spread: its tick and remaining stake, or nothing. */
async function sideOf(gameId: bigint, side: 0 | 1): Promise<Array<[number, string]>> {
  return (await mr.book(gameId)).filter((q) => q.positionType === side && q.account.toLowerCase() === mr.account.toLowerCase()).map((q) => [q.oddsTick, q.remaining]);
}

/** One cent bet against Flow A's quote on `side`, filling at most `lots` of it. */
async function cent(gameId: bigint, side: 0 | 1, lots = 96n): Promise<void> {
  const risk = ((lots * 104n + 99n) / 100n) * 100n;
  const r = await mr.takeFinal({ gameId, scorer: mr.rig.addresses.spread, lineTicks: -35, positionType: side === 0 ? 1 : 0, oddsTick: CROSS_204, risk: risk > CENT ? CENT : risk });
  expect(r.state).toBe('confirmed');
}

/** Cents against Flow A's quote on `side` until it has none left. */
async function whole(gameId: bigint, side: 0 | 1): Promise<void> {
  for (;;) {
    const q = await sideOf(gameId, side);
    if (q.length === 0 || q[0]?.[1] === '0') return;
    await cent(gameId, side);
  }
}

/** Flow A's filled risk on a game's spread, both sides, read from the chain. */
async function filled(gameId: bigint): Promise<bigint> {
  const spread = mr.rig.addresses.spread;
  return (await mr.position(gameId, spread, -35, 0)).risk + (await mr.position(gameId, spread, -35, 1)).risk;
}

/** Waits until the maker's records since `from` hold a stop's answer for every hash given. */
async function stopsAnswered(m: MakerOnRig, from: number, hashes: readonly string[]): Promise<void> {
  expect(hashes.length).toBeGreaterThan(0);
  for (let i = 0; i < 600; i++) {
    const answered = new Set(mr.events(m).slice(from).filter((e) => e.kind === 'stopAnswer').map((e) => String(e.hash).toLowerCase()));
    if (hashes.every((h) => answered.has(h.toLowerCase()))) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no stop's answer for ${hashes.join(', ')}`);
}

const signedFor = (lines: readonly EventLine[], gameId: bigint): EventLine[] => lines.filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === gameId.toString());

/** How often, and how many times, a wait on the rig's own events looks again: 30 seconds in all. */
const WAIT_POLL_MS = 50;
const WAIT_POLLS = 600;

/** Waits until `ready` is true; throws, naming what it waited for, if it never is. */
async function until(what: string, ready: () => boolean): Promise<void> {
  for (let i = 0; i < WAIT_POLLS; i++) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
  }
  throw new Error(`never seen: ${what}`);
}

/** The courier block after the stop that the maker's saved state holds for each quote given; throws if one has none. */
function blocksAfterStop(m: MakerOnRig, hashes: readonly string[]): bigint[] {
  if (hashes.length === 0) throw new Error('the premise: no stopped quote to read');
  const saved = new Map(m.state().reservations.map((s) => [s.orderHash.toLowerCase(), s.courierBlockAfterStop]));
  return hashes.map((h) => {
    const block = saved.get(h.toLowerCase());
    if (block === undefined || block === null) throw new Error(`the premise: no courier block after the stop is saved for ${h}`);
    return block;
  });
}

describe('the room it signs', () => {
  it('eleven cents take the Bucks side whole: no Bucks quote after a kill and start; none either with the records gone, once the hand step has ended the hold', async () => {
    const game = await spreadOnly();
    const opened = mark();
    await maker.pass();
    const quoted = signedAndPosted(opened, game.gameId, 0);
    await whole(game.gameId, 0);
    expect(await mr.position(game.gameId, mr.rig.addresses.spread, -35, 0)).toEqual({ risk: 100_000n, profit: 104_000n });
    const emptied = mark();
    await maker.pass();
    expect(await sideOf(game.gameId, 0)).toEqual([]);

    maker = await mr.restart(maker);
    await maker.pass();
    await maker.pass();
    expect(await sideOf(game.gameId, 0)).toEqual([]);
    expect(await sideOf(game.gameId, 1)).toEqual([[204, '100000']]);
    const beforeLoss = signedAndPosted(emptied, game.gameId, 0);

    for (const name of readdirSync(maker.stateDir)) rmSync(join(maker.stateDir, name), { recursive: true, force: true });
    const lost: Mark = { lines: 0, arrived: mr.courier.arrived.length };
    maker = await mr.restart(maker);
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'recordsLost')).toHaveLength(1);
    expect(mr.events(maker).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', broadcast: 'accepted' });
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'resumed')).toHaveLength(1);
    expect(await sideOf(game.gameId, 0)).toEqual([]);
    expect(await sideOf(game.gameId, 1)).toEqual([[204, '100000']]);
    const afterLoss = signedAndPosted(lost, game.gameId, 0);
    expect(beforeLoss).toEqual({ signed: 0, posts: 0 });
    expect(afterLoss).toEqual({ signed: 0, posts: 0 });
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });

  it("the line's threshold: once Flow A's filled risk on the line reaches 1,000,000, its quotes leave the book at the next pass and do not return; room signed before it may still fill", async () => {
    const game = await spreadOnly();
    const opened = mark();
    await maker.pass();
    for (let round = 0; round < 4; round++) {
      await whole(game.gameId, 0);
      await whole(game.gameId, 1);
      await maker.pass();
    }
    expect(await filled(game.gameId)).toBe(800_000n);
    await whole(game.gameId, 0);
    await maker.pass();
    for (let i = 0; i < 5; i++) await cent(game.gameId, 1);
    await cent(game.gameId, 1, 20n);
    expect(await filled(game.gameId)).toBe(950_000n);
    await maker.pass();
    const bucks = await sideOf(game.gameId, 0);
    expect(bucks).toHaveLength(1);
    await whole(game.gameId, 1);
    expect(await filled(game.gameId)).toBe(THRESHOLD);
    await cent(game.gameId, 0);
    expect(await filled(game.gameId)).toBe(THRESHOLD + CENT_FILL);
    const reached = mark();
    await maker.pass();
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([]);
    const at = mr.events(maker).length;
    await mr.rig.increaseTime(600n);
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    expect(signedFor(mr.events(maker).slice(at), game.gameId)).toEqual([]);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([]);
    const pastThreshold = signedAndPosted(reached, game.gameId);
    expect(pastThreshold).toEqual({ signed: 0, posts: 0 });
    const quoted = signedAndPosted(opened, game.gameId);
    expect(quoted.signed).toBeGreaterThan(0);
    expect(quoted.posts).toBeGreaterThan(0);
  });

  it("a cent mined between the pass's header and its stop's answer, the stop held: the replacement, signed by the immediate pass from a header past the stop, is 90,400", async () => {
    maker = await mr.restart(maker, { passSeconds: LONG_TICK });
    await maker.pass();
    const game = await spreadOnly();
    await maker.pass();
    const old = (await mr.book(game.gameId)).filter((q) => q.account.toLowerCase() === mr.account.toLowerCase());
    expect(old).toHaveLength(2);
    const expiry = BigInt(old[0]?.expiry ?? '0');
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 10n);
    await mr.rig.mine(1);
    let release: () => void = () => undefined;
    mr.courier.once('POST', '/v1/stops', { hold: new Promise<void>((resolve) => (release = resolve)) });
    const from = mr.events(maker).length;
    const looping = maker.loop(1, new AbortController().signal);
    for (let i = 0; i < 600 && mr.courier.holding === 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mr.courier.holding).toBe(1);
    await cent(game.gameId, 0);
    expect(await mr.position(game.gameId, mr.rig.addresses.spread, -35, 0)).toEqual({ risk: CENT_FILL, profit: 9_984n });
    release();
    await stopsAnswered(maker, from, old.map((q) => q.orderHash));
    await mr.rig.mine(1);
    const loop = await looping;
    const lines = mr.events(maker).slice(from);
    console.log(`# the loop: ${JSON.stringify(loop)}; ${lines.map((e) => e.kind).join(', ')}`);
    expect(loop.immediate).toBe(1);
    const immediateAt = lines.findIndex((e) => e.kind === 'immediatePass');
    const bucks = signedFor(lines, game.gameId).filter((e) => (e.order as { positionType: number }).positionType === 0);
    expect(bucks.map((e) => (e.order as { riskAmount: string }).riskAmount)).toEqual(['90400']);
    expect(lines.indexOf(bucks[0] as EventLine)).toBeGreaterThan(immediateAt);
    expect(await sideOf(game.gameId, 0)).toEqual([[204, '90400']]);
  });

  it('the immediate pass on a header below the courier block after the stop: no replacement, the side empty; the first pass past that block posts it', async () => {
    const game = await spreadOnly();
    await maker.pass();
    const old = (await mr.book(game.gameId)).filter((q) => q.account.toLowerCase() === mr.account.toLowerCase());
    const expiry = BigInt(old[0]?.expiry ?? '0');
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 10n);
    await mr.rig.mine(1);
    const below = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    mr.holdNodeAt(below, { headerOnly: true });
    onTestFailed(() => mr.holdNodeAt(null));
    let letStopsGo: () => void = () => undefined;
    let letImmediateGo: () => void = () => undefined;
    mr.courier.once('POST', '/v1/stops', { hold: new Promise<void>((resolve) => (letStopsGo = resolve)) });
    const from = mr.events(maker).length;
    const arrivedLoop = mr.courier.arrived.length;
    const looping = maker.loop(1, new AbortController().signal);
    onTestFailed(async () => {
      letStopsGo();
      letImmediateGo();
      await looping.catch(() => undefined);
    });
    await until("the ordinary pass's stops held at the courier's proxy", () => mr.courier.holding === 1);
    mr.courier.once('GET', '/v1/status', { hold: new Promise<void>((resolve) => (letImmediateGo = resolve)) });
    await mr.rig.mine(1);
    letStopsGo();
    const woken = (): EventLine | undefined => mr.events(maker).slice(from).find((e) => e.kind === 'immediatePass');
    await until("the immediate pass held at its first courier read", () => woken() !== undefined && mr.courier.holding === 1);
    const afterStop = blocksAfterStop(maker, old.map((q) => q.orderHash));
    const woke = woken();
    console.log(`# the premise: the held header ${below}; the courier block after the stop ${afterStop.join(', ')}; the immediate pass woke at ${String(woke?.block)}`);
    for (const block of afterStop) expect(below, 'the premise: the held header below the courier block after the stop').toBeLessThan(block);
    const highest = afterStop.reduce((a, b) => (b > a ? b : a));
    expect(BigInt(String(woke?.block)), "the premise: the immediate pass's wake-up read at or past the courier block after the stop").toBeGreaterThanOrEqual(highest);
    letImmediateGo();
    await stopsAnswered(maker, from, old.map((q) => q.orderHash));
    await mr.rig.mine(2);
    const loop = await looping;
    const lines = mr.events(maker).slice(from);
    console.log(`# the loop held below: ${JSON.stringify(loop)}; ${lines.map((e) => e.kind).join(', ')}`);
    expect(loop.immediate).toBe(1);
    expect(signedFor(lines, game.gameId)).toEqual([]);
    expect(await sideOf(game.gameId, 0)).toEqual([]);
    expect(await sideOf(game.gameId, 1)).toEqual([]);
    const postedBelow = postsArrived(mr, arrivedLoop, { gameId: game.gameId });
    mr.holdNodeAt(null);
    await maker.pass();
    expect(signedFor(mr.events(maker).slice(from), game.gameId)).toHaveLength(2);
    for (const e of signedFor(mr.events(maker).slice(from), game.gameId)) expect(BigInt((e.H as { number: string }).number), "the next pass's header at or past the courier block after the stop").toBeGreaterThanOrEqual(highest);
    expect(await sideOf(game.gameId, 0)).toEqual([[204, '100000']]);
    expect(await sideOf(game.gameId, 1)).toEqual([[204, '100000']]);
    expect(postedBelow).toBe(0);
    expect(postsArrived(mr, arrivedLoop, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it('control: on a healthy node the replacement is admitted in the immediate pass, with its times recorded, and the records show one immediate pass between two ticks', async () => {
    const game = await spreadOnly();
    await maker.pass();
    const old = (await mr.book(game.gameId)).filter((q) => q.account.toLowerCase() === mr.account.toLowerCase());
    const expiry = BigInt(old[0]?.expiry ?? '0');
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 10n);
    await mr.rig.mine(1);
    const from = mr.events(maker).length;
    const looping = maker.loop(1, new AbortController().signal);
    await stopsAnswered(maker, from, old.map((q) => q.orderHash));
    await mr.rig.mine(1);
    const loop = await looping;
    const lines = mr.events(maker).slice(from);
    expect(loop.immediate).toBe(1);
    expect(lines.filter((e) => e.kind === 'immediatePass')).toHaveLength(1);
    const immediateAt = lines.findIndex((e) => e.kind === 'immediatePass');
    const signed = signedFor(lines, game.gameId);
    expect(signed).toHaveLength(2);
    for (const e of signed) expect(lines.indexOf(e)).toBeGreaterThan(immediateAt);
    expect(lines[immediateAt]).toMatchObject({ kind: 'immediatePass' });
    console.log(`# the immediate pass's line: ${JSON.stringify(lines[immediateAt])}`);
    expect(await sideOf(game.gameId, 0)).toEqual([[204, '100000']]);
  });

  it('a re-sign’s stop answered stopped with an unresolved hand-off, the answer faked: each handed-off quote stays counted on its line, and no fresh quote is signed beside it while it is unresolved', async () => {
    maker = await mr.restart(maker, { passSeconds: LONG_TICK });
    await maker.pass();
    const game = await spreadOnly();
    const arrivedOpen = mr.courier.arrived.length;
    await maker.pass();
    const old = (await mr.book(game.gameId)).filter((q) => q.account.toLowerCase() === mr.account.toLowerCase());
    expect(old).toHaveLength(2);
    const ours = new Set(old.map((q) => q.orderHash.toLowerCase()));
    mr.courier.once('POST', '/v1/stops', {
      rewrite: (body) => ({
        ...(body as object),
        results: (body as { results: Array<{ orderHash: string }> }).results.map((r) => (ours.has(r.orderHash.toLowerCase()) ? { ...r, handOff: { txHash: FAKE_TX, state: 'uncertain', bet: FAKE_BET } } : r)),
      }),
    });
    const at = mr.events(maker).length;
    const arrivedAt = mr.courier.arrived.length;
    const expiry = old.reduce((a, q) => (BigInt(q.expiry) < a ? BigInt(q.expiry) : a), 2n ** 64n);
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 10n);
    await mr.rig.mine(1);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    const lines = mr.events(maker).slice(at);
    console.log(`# the hand-off's lines: ${JSON.stringify(lines.map((e) => [e.kind, e.status ?? e.state ?? null, (e.order as { riskAmount?: string } | undefined)?.riskAmount ?? null]))}`);
    expect(lines.filter((e) => e.kind === 'stopAnswer' && ours.has(String(e.hash).toLowerCase()))).toHaveLength(2);
    expect(lines.filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString())).toEqual([]);
    expect(postsArrived(mr, arrivedAt, { gameId: game.gameId })).toBe(0);
    expect(postsArrived(mr, arrivedOpen, { gameId: game.gameId })).toBeGreaterThan(0);
  });
});

/** Where the maker's record and the courier's arrivals stand: a phase's signatures and posts are counted from a mark. */
interface Mark {
  lines: number;
  arrived: number;
}

function mark(): Mark {
  return { lines: mr.events(maker).length, arrived: mr.courier.arrived.length };
}

/** Flow A's signatures, and its posts as they arrived at the courier, on a game or on one side of it, since a mark. */
function signedAndPosted(from: Mark, gameId: bigint, side?: 0 | 1): { signed: number; posts: number } {
  const signed = signedFor(mr.events(maker).slice(from.lines), gameId).filter((e) => side === undefined || Number((e.order as { positionType?: unknown }).positionType) === side);
  return { signed: signed.length, posts: postsArrived(mr, from.arrived, { gameId, side }) };
}
