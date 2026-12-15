// Never two numbers up at once: a quote's replacement is posted only after the courier's known answer to its stop.
// The maker's courier requests pass a proxy that counts each where the courier receives it, and can lose an answer,
// block a request before the courier, make up an answer, or hold a request. After every admitted post the test reads
// the courier's book over HTTP before the maker hears the answer. The order of stops and posts is read from the
// courier's own records.

import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';

import { rawHeader } from './chain.js';
import { MOVED, MOVED_LINE, openReleased, ownOn, postsArrived, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig } from './maker.js';

/** A tick long enough for an ordinary pass to end inside it, so the loop waits there for a block past the stop. */
const LONG_TICK = 20;
/** The courier's path for a quote's post. */
const POST_PATH = '/v1/orders';
/** The courier's status for a post it admits, and for one its budget holds. */
const ADMITTED = 201;
const TOO_MANY = 429;
/** The courier's answer when an account's posting budget is spent, in the shape its own budget gives. */
const BUDGET_HELD = { error: "The account's posting budget is spent; try again after the seconds given.", code: 'RATE_LIMIT_EXCEEDED', budget: 'account', retryAfterSeconds: 30 };
/** Two games, a spread each, a quote a side: the posts of one pass. */
const POSTS_A_PASS = 4;
/** A game whose start comes before the default game's: its date this many seconds from now, not a day. */
const SOONER_START = 7_200n;
/** MOVED's line at another price, far enough from −110 a side that both sides' ticks, and so the orders' hashes, change. */
const REPRICED = { ...MOVED, homeOddsAmerican: -130, awayOddsAmerican: 110 };
/** Answers given in place of the courier's by the EXPIRED case: one for each side's post. */
const EXPIRED_ANSWERS = 2;

let mr: MakerRig;
let maker: MakerOnRig;

beforeAll(async () => {
  mr = await startMakerRig('mm_two');
  maker = await openReleased(mr);
});
afterAll(async () => {
  await mr?.close();
});

/** A game tied and quoted; its spread quotes' hashes on the book. */
async function quotedGame(): Promise<{ game: GameFixture; old: Hex[] }> {
  const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
  await maker.pass();
  const book = await mr.book(game.gameId);
  const old = book.filter((q) => q.lineTicks === -35).map((q) => q.orderHash);
  if (old.length !== 2) throw new Error(`the game's spread quotes: ${JSON.stringify(book)}`);
  return { game, old };
}

/** Each admitted post's book read, for one game: the spread lines Flow A shows there. */
function watchBook(game: GameFixture): string[][] {
  const reads: string[][] = [];
  mr.courier.afterAnswer = async (method, path, status) => {
    if (method !== 'POST' || path !== '/v1/orders' || status !== 201) return;
    const lines = [...new Set(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread).map((q) => String(q[0])))].sort();
    reads.push(lines);
  };
  return reads;
}

const since = (n: number) => mr.courier.seen.slice(n).map((s) => `${s.method} ${s.path.split('?')[0]} ${s.status}${s.taken === null ? '' : ` ${s.taken}`}`);
const stopsAndPosts = (n: number) => since(n).filter((s) => s.startsWith('POST'));
const eventsSince = (n: number): EventLine[] => mr.events(maker).slice(n);
/** A game's quoteSigned lines among these, on the sides given. */
const signedOn = (lines: EventLine[], game: GameFixture, sides: number[]): EventLine[] =>
  lines.filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString() && sides.includes((e.order as { positionType: number }).positionType));
/** The posts of a game's quotes on the sides given, among the requests from `from` on: each one's status. */
const postsOn = (from: number, game: GameFixture, sides: number[]): number[] =>
  mr.courier.seen.flatMap((s, i) => {
    const order = (mr.courier.bodies[i] as { order?: { gameId: string; positionType: number } } | null)?.order;
    return i >= from && s.method === 'POST' && s.path === POST_PATH && order !== undefined && order.gameId === game.gameId.toString() && sides.includes(order.positionType) ? [s.status] : [];
  });

/**
 * A made-up answer in the shape of the courier's own EXPIRED refusal of a post, at the chain's time now: the case that
 * gives it does not advance the chain to earn one, so the courier's block stays at the header that signed.
 */
async function expiredAnswer(): Promise<{ status: number; body: unknown }> {
  const chainTime = await mr.rig.time();
  return { status: 422, body: { error: "This order's expiry is at or under the chain's time plus one: it can fill in no later block.", code: 'EXPIRED', chainTime: chainTime.toString() } };
}

/** Spends each armed answer that no request took since `from`, so that none answers a later case's post. */
async function spendAnswers(from: number, armed: number): Promise<void> {
  const taken = mr.courier.seen.slice(from).filter((s) => s.taken === 'answer').length;
  for (let i = taken; i < armed; i++) await fetch(`${mr.courier.url}${POST_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}

/** How often, and how many times, a test looks for the stops' answers among the maker's lines while its loop runs. */
const STOP_LOOK_MS = 50;
const STOP_LOOKS = 300;

/** The rig mines only on a transaction: once each hash given has its stop's answer among the lines from `from`, one block, past the stop. */
async function blockPastStops(from: number, hashes: readonly Hex[]): Promise<void> {
  for (let i = 0; i < STOP_LOOKS; i++) {
    const answered = new Set(eventsSince(from).filter((e) => e.kind === 'stopAnswer').map((e) => String(e.hash).toLowerCase()));
    if (hashes.every((h) => answered.has(h.toLowerCase()))) break;
    await new Promise((resolve) => setTimeout(resolve, STOP_LOOK_MS));
  }
  await mr.rig.mine(1);
}

describe('never two numbers up at once', () => {
  it('a move from −3.5 to −4: both old stops committed before either new post is admitted, and no book read after an admission lists both lines', async () => {
    const { game, old } = await quotedGame();
    const reads = watchBook(game);
    const from = mr.courier.seen.length;
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    mr.courier.afterAnswer = null;
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
    expect(reads).toEqual([['-40'], ['-40']]);
    const book = await mr.book(game.gameId);
    expect(ownOn(mr, book, mr.rig.addresses.spread)).toEqual([
      [-40, 0, 204],
      [-40, 1, 204],
    ]);
    const stoppedAt = await Promise.all(old.map(async (h) => mr.record(h)));
    const posted = await Promise.all(book.map(async (q) => mr.record(q.orderHash)));
    for (const s of stoppedAt) expect(s).toMatchObject({ ended: 'stopped' });
    const lastStop = Math.max(...stoppedAt.map((s) => Date.parse(String(s.endedAt))));
    const firstPost = Math.min(...posted.map((p) => Date.parse(String(p.receivedAt))));
    expect(lastStop).toBeLessThanOrEqual(firstPost);
  });

  it("the stop delivered and its answer lost: no new post that pass; the next sends the stop again, hears 'already stopped', then posts", async () => {
    const { game, old } = await quotedGame();
    const reads = watchBook(game);
    onTestFinished(() => {
      mr.courier.afterAnswer = null;
    });
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    const firstEvent = mr.events(maker).length;
    mr.courier.once('POST', '/v1/stops', { drop: true });
    await mr.serve(game.key, { spread: MOVED });
    const lost = await maker.pass();
    const postedLost = postsArrived(mr, arrivedFrom);
    const header = (await rawHeader(mr.rig, 'latest')).number;
    const newLine = eventsSince(firstEvent).filter((e) => {
      const order = e.order as { gameId: string; lineTicks: number };
      return e.kind === 'quoteSigned' && order.gameId === game.gameId.toString() && order.lineTicks === MOVED_LINE;
    });
    const posts = since(from).filter((s) => s.startsWith(`POST ${POST_PATH} `));
    console.log(`# the stop's answer lost, at the header ${header}: that pass ${lost.kind}; its requests ${JSON.stringify(since(from))}; ${newLine.length} signed on the new line, ${posts.length} posted`);
    expect(lost.kind).toBe('complete');
    expect(newLine).toEqual([]);
    expect(posts).toEqual([]);
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200 drop']);
    await maker.pass();
    await maker.pass();
    mr.courier.afterAnswer = null;
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200 drop', 'POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
    expect(reads).toEqual([['-40'], ['-40']]);
    const answers = eventsSince(firstEvent).filter((e) => e.kind === 'stopAnswer' && typeof e.hash === 'string');
    expect(answers.map((e) => [e.hash, e.status])).toEqual(old.map((h) => [h, 'already stopped']));
    expect(postedLost).toBe(0);
    expect(postsArrived(mr, arrivedFrom, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it('the stop blocked before the courier: no new post, the old quotes still listed; once a stop has an answer for each hash, the new line', async () => {
    const { game } = await quotedGame();
    const reads = watchBook(game);
    const from = mr.courier.seen.length;
    const firstEvent = mr.events(maker).length;
    const arrivedFrom = mr.courier.arrived.length;
    mr.courier.once('POST', '/v1/stops', { block: true });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 0 block']);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([
      [-35, 0, 204],
      [-35, 1, 204],
    ]);
    const blocked = { signed: signedOn(eventsSince(firstEvent), game, [0, 1]).length, posts: postsArrived(mr, arrivedFrom, { gameId: game.gameId }) };
    await maker.pass();
    await maker.pass();
    mr.courier.afterAnswer = null;
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 0 block', 'POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
    expect(reads).toEqual([['-40'], ['-40']]);
    expect(blocked).toEqual({ signed: 0, posts: 0 });
    expect(signedOn(eventsSince(firstEvent), game, [0, 1]).length).toBeGreaterThan(0);
    expect(postsArrived(mr, arrivedFrom, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it('the stop blocked and a made-up 200 whose results each carry one key more: no new post until a later stop has a known answer, and the book never lists both lines', async () => {
    const { game, old } = await quotedGame();
    const reads = watchBook(game);
    const from = mr.courier.seen.length;
    const firstEvent = mr.events(maker).length;
    const arrivedFrom = mr.courier.arrived.length;
    mr.courier.once('POST', '/v1/stops', { answer: { status: 200, body: { account: mr.account, results: old.map((h) => ({ orderHash: h, status: 'stopped', more: true })) } } });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 0 answer']);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread).map((q) => q[0])).toEqual([-35, -35]);
    const madeUp = { signed: signedOn(eventsSince(firstEvent), game, [0, 1]).length, posts: postsArrived(mr, arrivedFrom, { gameId: game.gameId }) };
    await maker.pass();
    await maker.pass();
    mr.courier.afterAnswer = null;
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 0 answer', 'POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
    expect(reads).toEqual([['-40'], ['-40']]);
    expect(madeUp).toEqual({ signed: 0, posts: 0 });
    expect(signedOn(eventsSince(firstEvent), game, [0, 1]).length).toBeGreaterThan(0);
    expect(postsArrived(mr, arrivedFrom, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it("the stop committed at the courier, its genuine answer given one key more on each result: no post that pass; the answer as given: the post", async () => {
    const { game, old } = await quotedGame();
    const from = mr.courier.seen.length;
    const firstEvent = mr.events(maker).length;
    const arrivedFrom = mr.courier.arrived.length;
    mr.courier.once('POST', '/v1/stops', { rewrite: (body) => ({ ...(body as object), results: (body as { results: object[] }).results.map((r) => ({ ...r, more: true })) }) });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200 rewrite']);
    for (const h of old) expect(await mr.record(h)).toMatchObject({ ended: 'stopped' });
    const rewritten = { signed: signedOn(eventsSince(firstEvent), game, [0, 1]).length, posts: postsArrived(mr, arrivedFrom, { gameId: game.gameId }) };
    await maker.pass();
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200 rewrite', 'POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
    expect(rewritten).toEqual({ signed: 0, posts: 0 });
    expect(signedOn(eventsSince(firstEvent), game, [0, 1]).length).toBeGreaterThan(0);
    expect(postsArrived(mr, arrivedFrom, { gameId: game.gameId })).toBeGreaterThan(0);
  });


  it('a new post held before admission, its read-back 404: no second quote is signed on that side meanwhile; released, the book lists one quote a side', async () => {
    const { game } = await quotedGame();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    const firstEvent = mr.events(maker).length;
    await mr.serve(game.key, { spread: MOVED });
    mr.courier.once('POST', '/v1/orders', { hold: held });
    await maker.pass();
    await maker.pass();
    const signed = eventsSince(firstEvent).filter((e) => e.kind === 'quoteSigned');
    expect(signed).toHaveLength(2);
    release();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await maker.pass();
    console.log(`# the requests: ${JSON.stringify(since(from))}`);
    expect(eventsSince(firstEvent).filter((e) => e.kind === 'quoteSigned').map((e) => e.orderHash)).toEqual(signed.map((e) => e.orderHash));
    const quoteKey = (order: unknown): string => QUOTE_FIELDS.map((k) => String(((order ?? {}) as Record<string, unknown>)[k])).join(' ');
    const own = new Set(signed.map((e) => quoteKey(e.order)));
    const ofSigned = mr.courier.arrived.slice(arrivedFrom).filter((a) => own.has(quoteKey((a.body as { order?: unknown } | null)?.order))).length;
    const otherPosts = postsArrived(mr, arrivedFrom, { gameId: game.gameId }) - ofSigned;
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([
      [-40, 0, 204],
      [-40, 1, 204],
    ]);
    expect(otherPosts).toBe(0);
    expect(postsArrived(mr, arrivedFrom, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it("a post answered EXPIRED, by a made-up answer in the courier's shape with the chain not advanced: recorded, the side empty; at the same header, the price changed so that each order has another hash, nothing signed or posted on that side; signed again from a newer one", async () => {
    const { game } = await quotedGame();
    const firstEvent = mr.events(maker).length;
    const from = mr.courier.seen.length;
    const answer = await expiredAnswer();
    await mr.serve(game.key, { spread: MOVED });
    for (let i = 0; i < EXPIRED_ANSWERS; i++) mr.courier.once('POST', POST_PATH, { answer });
    let postedAgainArrived: number | null = null;
    let resignedArrived: number | null = null;
    try {
      await maker.pass();
      const lines = eventsSince(firstEvent);
      const signed = lines.filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString());
      const refused = lines.filter((e) => e.kind === 'postAnswer' && e.code === 'EXPIRED');
      expect(refused.length).toBeGreaterThanOrEqual(1);
      const refusedHashes = new Set(refused.map((e) => String(e.orderHash)));
      const refusedSides = signed.filter((e) => refusedHashes.has(String(e.orderHash))).map((e) => (e.order as { positionType: number }).positionType);
      expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread).filter((q) => refusedSides.includes(q[1]))).toEqual([]);
      const h = BigInt((signed[0]?.H as { number: string }).number);

      mr.holdNodeAt(h);
      await mr.serve(game.key, { spread: REPRICED });
      const atSame = mr.events(maker).length;
      const seenAtSame = mr.courier.seen.length;
      const arrivedAtSame = mr.courier.arrived.length;
      const onRefused = (from: number): number => refusedSides.reduce((n, side) => n + postsArrived(mr, from, { gameId: game.gameId, side: side === 0 ? 0 : 1 }), 0);
      const same = await maker.pass();
      mr.holdNodeAt(null);
      const again = signedOn(eventsSince(atSame), game, refusedSides);
      const postedAgain = postsOn(seenAtSame, game, refusedSides);
      postedAgainArrived = onRefused(arrivedAtSame);
      console.log(`# refused at the header ${h} on sides ${JSON.stringify(refusedSides)}, its requests ${JSON.stringify(since(from).slice(0, seenAtSame - from))}; the pass held at ${h} with the price changed: ${same.kind}, ${again.length} signed and ${postedAgain.length} posted on those sides`);
      expect(same.kind).toBe('complete');
      expect(again).toEqual([]);
      expect(postedAgain).toEqual([]);

      await mr.rig.mine(1);
      const atNewer = mr.events(maker).length;
      await maker.pass();
      const resigned = signedOn(eventsSince(atNewer), game, refusedSides);
      expect(resigned.length).toBe(refusedSides.length);
      expect(BigInt((resigned[0]?.H as { number: string }).number)).toBeGreaterThan(h);
      const tickOf = (es: EventLine[], side: number): number[] => es.filter((e) => (e.order as { positionType: number }).positionType === side).map((e) => (e.order as { oddsTick: number }).oddsTick);
      for (const side of refusedSides) expect(tickOf(resigned, side)).not.toEqual(tickOf(signed, side));
      expect(BigInt(String(resigned[0]?.courierBlock))).toBeLessThanOrEqual(h);
      resignedArrived = onRefused(arrivedAtSame);
    } finally {
      mr.holdNodeAt(null);
      await spendAnswers(from, EXPIRED_ANSWERS);
    }
    expect(postedAgainArrived).toBe(0);
    expect(resignedArrived).toBeGreaterThan(0);
  });

  it('the maker killed between the stops’ answer and its posts, which never reach the courier: the next start sends its stops first; the line waits while those two posts have no known answer, and once they expire the new line goes up, one quote a side', async () => {
    const { game } = await quotedGame();
    const from = mr.courier.seen.length;
    mr.courier.once('POST', '/v1/orders', { block: true });
    mr.courier.once('POST', '/v1/orders', { block: true });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200', 'POST /v1/orders 0 block', 'POST /v1/orders 0 block']);
    const lost = mr.events(maker).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string; lineTicks: number }).gameId === game.gameId.toString() && (e.order as { lineTicks: number }).lineTicks === -40);
    expect(lost).toHaveLength(2);
    maker = await mr.restart(maker);
    const atStart = mr.courier.seen.length;
    const restartedAt = mr.events(maker).length;
    const arrivedAtStart = mr.courier.arrived.length;
    await maker.pass();
    await mr.rig.increaseTime(1n);
    await mr.rig.mine(1);
    await maker.pass();
    expect(stopsAndPosts(atStart)[0]).toBe('POST /v1/stops 200');
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([]);
    const waiting = { signed: signedOn(eventsSince(restartedAt), game, [0, 1]).length, posts: postsArrived(mr, arrivedAtStart, { gameId: game.gameId }) };
    const expiry = lost.reduce((a, e) => (BigInt((e.order as { expiry: string }).expiry) > a ? BigInt((e.order as { expiry: string }).expiry) : a), 0n);
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) + 1n);
    await mr.rig.mine(1);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([
      [-40, 0, 204],
      [-40, 1, 204],
    ]);
    expect(waiting).toEqual({ signed: 0, posts: 0 });
    expect(signedOn(eventsSince(restartedAt), game, [0, 1]).length).toBeGreaterThan(0);
    expect(postsArrived(mr, arrivedAtStart, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it('a re-sign at the same line and price: the old stop commits before the new quote is admitted, and the new quote comes from the immediate pass', async () => {
    maker = await mr.restart(maker, { passSeconds: LONG_TICK });
    await maker.pass();
    const { game, old } = await quotedGame();
    const expiry = BigInt((await mr.book(game.gameId)).find((q) => q.orderHash === old[0])?.expiry ?? '0');
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 10n);
    await mr.rig.mine(1);
    const firstEvent = mr.events(maker).length;
    const looping = maker.loop(1, new AbortController().signal);
    await blockPastStops(firstEvent, old);
    const loop = await looping;
    const lines = eventsSince(firstEvent);
    console.log(`# the re-sign's loop: ${JSON.stringify(loop)}; its lines: ${lines.map((e) => `${e.kind}${e.kind === 'stopAnswer' ? `:${String(e.reason)}:${String(e.status)}` : ''}`).join(', ')}`);
    expect(loop.immediate).toBe(1);
    const immediateAt = lines.findIndex((e) => e.kind === 'immediatePass');
    const signedHere = lines.map((e, i) => [e, i] as const).filter(([e]) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString());
    expect(immediateAt).toBeGreaterThan(-1);
    expect(signedHere.map(([e]) => [(e.order as { lineTicks: number }).lineTicks, (e.order as { oddsTick: number }).oddsTick]).sort()).toEqual([
      [-35, 204],
      [-35, 204],
    ]);
    for (const [, i] of signedHere) expect(i).toBeGreaterThan(immediateAt);
    const book = await mr.book(game.gameId);
    const stopped = await Promise.all(old.map(async (h) => mr.record(h)));
    const posted = await Promise.all(book.map(async (q) => mr.record(q.orderHash)));
    for (const s of stopped) expect(s).toMatchObject({ ended: 'stopped' });
    expect(Math.max(...stopped.map((s) => Date.parse(String(s.endedAt))))).toBeLessThanOrEqual(Math.min(...posted.map((p) => Date.parse(String(p.receivedAt)))));
    expect(ownOn(mr, book, mr.rig.addresses.spread)).toEqual([
      [-35, 0, 204],
      [-35, 1, 204],
    ]);
  });
});

describe("the courier's budget, on a rig of its own", () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_two_budget');
    maker = await openReleased(mr);
  });

  it("every post of a pass answered 429 for the account's budget: one held record for the episode, nothing on the book; held again the next pass, no second record; once the budget refills after its seconds, every quote goes up, the game with the soonest start first each time", async () => {
    const later = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const sooner = await mr.tiedGame({ odds: { moneyline: null, total: null }, dateIn: SOONER_START });
    const ours = new Set([later.gameId.toString(), sooner.gameId.toString()]);
    const lines = mr.events(maker).length;
    const postedGames = (from: number): string[] =>
      mr.courier.seen.flatMap((s, i) => (i >= from && s.method === 'POST' && s.path === POST_PATH ? [String((mr.courier.bodies[i] as { order: { gameId: string } }).order.gameId)] : [])).filter((g) => ours.has(g));
    const heldRecords = (): EventLine[] => eventsSince(lines).filter((e) => e.kind === 'held' && e.hold === 'budget');
    const held = async (): Promise<string[]> => {
      for (let i = 0; i < POSTS_A_PASS; i++) mr.courier.once('POST', POST_PATH, { answer: { status: TOO_MANY, body: BUDGET_HELD } });
      const from = mr.courier.seen.length;
      await maker.pass();
      return postedGames(from);
    };
    const first = await held();
    expect(heldRecords()).toHaveLength(1);
    expect(heldRecords()[0]).toMatchObject({ hold: 'budget', key: 'account', state: 'held', retryAfterSeconds: BUDGET_HELD.retryAfterSeconds });
    expect([...(await mr.book(sooner.gameId)), ...(await mr.book(later.gameId))]).toEqual([]);
    await mr.rig.mine(1);
    const second = await held();
    expect(heldRecords()).toHaveLength(1);
    await mr.rig.increaseTime(BigInt(BUDGET_HELD.retryAfterSeconds));
    await mr.rig.mine(1);
    const from = mr.courier.seen.length;
    await maker.pass();
    const third = postedGames(from);
    const answers = mr.courier.seen.slice(from).filter((s) => s.method === 'POST' && s.path === POST_PATH).map((s) => s.status);
    console.log(`# the games posted, pass by pass: ${JSON.stringify([first, second, third])}; the third pass's answers ${JSON.stringify(answers)}; budget records ${heldRecords().length}`);
    const soonestFirst = [sooner.gameId.toString(), sooner.gameId.toString(), later.gameId.toString(), later.gameId.toString()];
    expect([first, second, third]).toEqual([soonestFirst, soonestFirst, soonestFirst]);
    expect(answers).toEqual(Array.from({ length: POSTS_A_PASS }, () => ADMITTED));
    expect(heldRecords()).toHaveLength(1);
    expect(ownOn(mr, await mr.book(sooner.gameId), mr.rig.addresses.spread)).toEqual([
      [-35, 0, 204],
      [-35, 1, 204],
    ]);
    expect(ownOn(mr, await mr.book(later.gameId), mr.rig.addresses.spread)).toEqual([
      [-35, 0, 204],
      [-35, 1, 204],
    ]);
  });
});

describe("the start's stops after a move whose posts the courier never received, on a rig of its own", () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_two_lost_posts');
    maker = await openReleased(mr);
  });

  it("a move's two replacement posts blocked before the courier, unexpired and at the current version, then a restart with no shutdown: the start's stops name the quotes the courier carries and neither of the two it never received; those two are absent from the courier, and Flow A's budget row is the same before and after each start stop", async () => {
    const { databasePool } = await import('./courier.js');
    const { splitNonce } = await import('@ospex/rules');
    const pool = databasePool(mr.stack.databaseUrl);
    onTestFinished(async () => {
      await pool.end();
    });
    const budgetRow = async (): Promise<string> => JSON.stringify((await pool.query('SELECT budget::text AS budget, budget_at FROM accounts WHERE account = $1', [mr.account.toLowerCase()])).rows[0] ?? null);
    const control = (await quotedGame()).old.map((h) => h.toLowerCase());
    const { game } = await quotedGame();
    const from = mr.courier.seen.length;
    mr.courier.once('POST', POST_PATH, { block: true });
    mr.courier.once('POST', POST_PATH, { block: true });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200', 'POST /v1/orders 0 block', 'POST /v1/orders 0 block']);
    const matching = mr.rig.abis.OspexMatching;
    if (matching === undefined) throw new Error('no matching contract ABI on the rig');
    const version = await mr.rig.read<bigint>(mr.rig.addresses.matching, matching, 's_version', [mr.account]);
    const now = await mr.rig.time();
    const held = maker.state().reservations.filter((s) => s.gameId === game.gameId && s.state === 'unresolved');
    expect(held.map((s) => s.lineTicks)).toEqual([MOVED_LINE, MOVED_LINE]);
    for (const s of held) {
      expect(s.expiry).toBeGreaterThan(now);
      expect(splitNonce(s.nonce).version).toBe(version);
    }
    const never = held.map((s) => s.orderHash.toLowerCase());
    maker = await mr.restart(maker);
    expect(maker.memory.signatures.size).toBe(0);
    const rows: Array<{ before: string; after: string; statuses: string[] }> = [];
    let pending: string | null = null;
    const own = { beforeForward: mr.courier.beforeForward, afterAnswer: mr.courier.afterAnswer };
    onTestFinished(() => {
      mr.courier.beforeForward = own.beforeForward;
      mr.courier.afterAnswer = own.afterAnswer;
    });
    mr.courier.beforeForward = async (method, path) => {
      if (method === 'POST' && path === '/v1/stops') pending = await budgetRow();
    };
    mr.courier.afterAnswer = async (method, path, _status, body) => {
      if (method !== 'POST' || path !== '/v1/stops' || pending === null) return;
      rows.push({ before: pending, after: await budgetRow(), statuses: ((body as { results?: Array<{ status: string }> } | null)?.results ?? []).map((r) => r.status) });
      pending = null;
    };
    const atStart = mr.courier.seen.length;
    const at = mr.events(maker).length;
    const report = await maker.pass();
    const named = mr.courier.seen.flatMap((s, i) => (i >= atStart && s.method === 'POST' && s.path === '/v1/stops' ? (mr.courier.bodies[i] as { orderHashes: string[] }).orderHashes.map((h) => h.toLowerCase()) : []));
    console.log(`# the start's stops after the lost posts: ${JSON.stringify({ report, named, never, answers: rows.map((r) => r.statuses) })}`);
    expect(report.kind).toBe('complete');
    expect(eventsSince(at).filter((e) => e.kind === 'startStops')).toMatchObject([{ state: 'read' }]);
    expect(named).toEqual(expect.arrayContaining(control));
    expect(named.filter((h) => never.includes(h))).toEqual([]);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      for (const status of r.statuses) expect(['stopped', 'already stopped']).toContain(status);
      expect(r.after).toBe(r.before);
    }
    const lookups = mr.courier.seen.flatMap((s, i) => (i >= atStart && s.method === 'GET' && never.some((h) => s.path === `/v1/orders/${h}`) ? [s.status] : []));
    expect(lookups).toEqual([404, 404]);
    for (const h of never) expect(await mr.record(h)).toMatchObject({ code: 'UNKNOWN_ORDER' });
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([]);
    expect(maker.state().reservations.filter((s) => s.gameId === game.gameId && never.includes(s.orderHash.toLowerCase())).map((s) => s.state)).toEqual(['unresolved', 'unresolved']);
  });
});

describe("a move's stops awaited before anything is signed, on a rig of its own", () => {
  const RIG = 'mm_two_stops_wait';
  const POST = 'POST';
  const STOPS_PATH = '/v1/stops';
  const HELD = 'hold';
  const COMPLETE = 'complete';
  const STOP_ANSWERED = 200;
  const STOPPED = 'stopped';
  const STOP_ANSWER = 'stopAnswer';
  const QUOTE_SIGNED = 'quoteSigned';
  const BOTH_SIDES = [0, 1];

  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig(RIG);
    maker = await openReleased(mr);
  });

  it("a move's stop held at the courier while a second game is free to quote: until the stop has its answer the pass signs nothing and posts nothing, on either game; once it is answered, both old quotes are stopped and counted, and then both games' quotes are signed and posted", async () => {
    const { REQUEST_TIMEOUT_MS } = await import('../../src/loop/limits.js');
    const { game, old } = await quotedGame();
    const other = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await mr.serve(game.key, { spread: MOVED });
    expect(mr.courier.holding).toBe(0);
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let orderPosts = 0;
    const own = mr.courier.beforeForward;
    mr.courier.beforeForward = async (method, path) => {
      if (method === POST && path === POST_PATH) orderPosts += 1;
    };
    const from = mr.courier.seen.length;
    const arrivedFrom = mr.courier.arrived.length;
    let postedWhileHeld: number | null = null;
    const at = mr.events(maker).length;
    mr.courier.once(POST, STOPS_PATH, { hold });
    const startedMs = Date.now();
    const passing = maker.pass();
    const pass = { settled: false };
    void passing.then(
      () => {
        pass.settled = true;
      },
      () => {
        pass.settled = true;
      },
    );
    try {
      let turns = 0;
      while (mr.courier.holding === 0 && !pass.settled) {
        turns += 1;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const lines = eventsSince(at);
      const held = {
        holding: mr.courier.holding,
        settled: pass.settled,
        elapsedMs: Date.now() - startedMs,
        turns,
        stopAnswers: lines.filter((e) => e.kind === STOP_ANSWER).length,
        signed: lines.filter((e) => e.kind === QUOTE_SIGNED).length,
        posts: orderPosts,
      };
      console.log(`# while the move's stop is held: ${JSON.stringify(held)}`);
      postedWhileHeld = postsArrived(mr, arrivedFrom);
      if (held.holding === 0 || held.settled || held.stopAnswers !== 0 || held.elapsedMs >= REQUEST_TIMEOUT_MS) throw new Error(`the move's stop is not held unanswered at the courier: ${JSON.stringify(held)}`);
      expect({ signed: held.signed, posts: held.posts }).toEqual({ signed: 0, posts: 0 });
      release();
      const report = await passing;
      const after = eventsSince(at);
      expect(report).toMatchObject({ kind: COMPLETE, stopped: old.length });
      expect(after.filter((e) => e.kind === STOP_ANSWER).map((e) => `${String(e.hash).toLowerCase()} ${String(e.status)}`).sort()).toEqual(old.map((h) => `${h.toLowerCase()} ${STOPPED}`).sort());
      for (const h of old) expect(await mr.record(h)).toMatchObject({ ended: STOPPED });
      expect(after.map((e) => e.kind).filter((kind) => kind === STOP_ANSWER || kind === QUOTE_SIGNED)).toEqual([...old.map(() => STOP_ANSWER), ...Array.from({ length: POSTS_A_PASS }, () => QUOTE_SIGNED)]);
      expect(stopsAndPosts(from)).toEqual([`${POST} ${STOPS_PATH} ${STOP_ANSWERED} ${HELD}`, ...Array.from({ length: POSTS_A_PASS }, () => `${POST} ${POST_PATH} ${ADMITTED}`)]);
      expect(orderPosts).toBe(POSTS_A_PASS);
      expect(signedOn(after, other, BOTH_SIDES)).toHaveLength(BOTH_SIDES.length);
      expect(postsOn(from, other, BOTH_SIDES)).toEqual(BOTH_SIDES.map(() => ADMITTED));
    } finally {
      release();
      await passing.catch(() => undefined);
      mr.courier.beforeForward = own;
    }
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedFrom, { gameId: other.gameId })).toBeGreaterThan(0);
  });
});

/** The fields that make a quote the quote it is, as an order carries them in a quoteSigned line and in a post. */
const QUOTE_FIELDS = ['scorer', 'lineTicks', 'positionType', 'riskAmount', 'nonce'];
