// Never two numbers up at once: a quote's replacement is posted only after the courier's known answer to its stop.
// The maker's courier requests pass a proxy that counts each where the courier receives it, and can lose an answer,
// block a request before the courier, make up an answer, or hold a request. After every admitted post the test reads
// the courier's book over HTTP before the maker hears the answer. The order of stops and posts is read from the
// courier's own records.

import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest';

import { MOVED, openReleased, ownOn, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig } from './maker.js';

/** Past the default life: a quote signed before it is expired after it. */
const PAST_LIFE = 601n;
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
    const from = mr.courier.seen.length;
    const firstEvent = mr.events(maker).length;
    mr.courier.once('POST', '/v1/stops', { drop: true });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200 drop']);
    await maker.pass();
    await maker.pass();
    mr.courier.afterAnswer = null;
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200 drop', 'POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
    expect(reads).toEqual([['-40'], ['-40']]);
    const answers = eventsSince(firstEvent).filter((e) => e.kind === 'stopAnswer' && typeof e.hash === 'string');
    expect(answers.map((e) => [e.hash, e.status])).toEqual(old.map((h) => [h, 'already stopped']));
  });

  it('the stop blocked before the courier: no new post, the old quotes still listed; once a stop has an answer for each hash, the new line', async () => {
    const { game } = await quotedGame();
    const reads = watchBook(game);
    const from = mr.courier.seen.length;
    mr.courier.once('POST', '/v1/stops', { block: true });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 0 block']);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([
      [-35, 0, 204],
      [-35, 1, 204],
    ]);
    await maker.pass();
    await maker.pass();
    mr.courier.afterAnswer = null;
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 0 block', 'POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
    expect(reads).toEqual([['-40'], ['-40']]);
  });

  it('the stop blocked and a made-up 200 whose results each carry one key more: no new post until a later stop has a known answer, and the book never lists both lines', async () => {
    const { game, old } = await quotedGame();
    const reads = watchBook(game);
    const from = mr.courier.seen.length;
    mr.courier.once('POST', '/v1/stops', { answer: { status: 200, body: { account: mr.account, results: old.map((h) => ({ orderHash: h, status: 'stopped', more: true })) } } });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 0 answer']);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread).map((q) => q[0])).toEqual([-35, -35]);
    await maker.pass();
    await maker.pass();
    mr.courier.afterAnswer = null;
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 0 answer', 'POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
    expect(reads).toEqual([['-40'], ['-40']]);
  });

  it("the stop committed at the courier, its genuine answer given one key more on each result: no post that pass; the answer as given: the post", async () => {
    const { game, old } = await quotedGame();
    const from = mr.courier.seen.length;
    mr.courier.once('POST', '/v1/stops', { rewrite: (body) => ({ ...(body as object), results: (body as { results: object[] }).results.map((r) => ({ ...r, more: true })) }) });
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200 rewrite']);
    for (const h of old) expect(await mr.record(h)).toMatchObject({ ended: 'stopped' });
    await maker.pass();
    await maker.pass();
    expect(stopsAndPosts(from)).toEqual(['POST /v1/stops 200 rewrite', 'POST /v1/stops 200', 'POST /v1/orders 201', 'POST /v1/orders 201']);
  });


  it('a new post held before admission, its read-back 404: no second quote is signed on that side meanwhile; released, the book lists one quote a side', async () => {
    const { game } = await quotedGame();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const from = mr.courier.seen.length;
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
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([
      [-40, 0, 204],
      [-40, 1, 204],
    ]);
  });

  it('a post refused EXPIRED: recorded, the side empty; not signed again from the same header, and signed again from a newer one', async () => {
    const { game } = await quotedGame();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstEvent = mr.events(maker).length;
    await mr.serve(game.key, { spread: MOVED });
    mr.courier.once('POST', '/v1/orders', { hold: held });
    const pass = maker.pass();
    for (let i = 0; i < 200 && !eventsSince(firstEvent).some((e) => e.kind === 'quoteSigned'); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await mr.rig.increaseTime(PAST_LIFE);
    release();
    await pass;
    const lines = eventsSince(firstEvent);
    const signed = lines.filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString());
    const refused = lines.filter((e) => e.kind === 'postAnswer' && e.code === 'EXPIRED');
    expect(refused.length).toBeGreaterThanOrEqual(1);
    const refusedHashes = new Set(refused.map((e) => String(e.orderHash)));
    const refusedSides = signed.filter((e) => refusedHashes.has(String(e.orderHash))).map((e) => (e.order as { positionType: number }).positionType);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread).filter((q) => refusedSides.includes(q[1]))).toEqual([]);
    const h = BigInt((signed[0]?.H as { number: string }).number);

    mr.holdNodeAt(h);
    onTestFailed(() => mr.holdNodeAt(null));
    const atSame = mr.events(maker).length;
    await maker.pass();
    mr.holdNodeAt(null);
    const again = eventsSince(atSame).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString() && refusedSides.includes((e.order as { positionType: number }).positionType));
    expect(again).toEqual([]);

    const atNewer = mr.events(maker).length;
    await maker.pass();
    const resigned = eventsSince(atNewer).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString() && refusedSides.includes((e.order as { positionType: number }).positionType));
    expect(resigned.length).toBe(refusedSides.length);
    expect(BigInt((resigned[0]?.H as { number: string }).number)).toBeGreaterThan(h);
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
    await maker.pass();
    await mr.rig.increaseTime(1n);
    await mr.rig.mine(1);
    await maker.pass();
    expect(stopsAndPosts(atStart)[0]).toBe('POST /v1/stops 200');
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([]);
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
