// The cap never pulls, cancels or blocks a fill. The cap is set to 0.05 USDC, 50,000 units, and the trip is made by
// cent bets against Flow A's spread quotes at 204: each fills 9,600 of its risk. The oracle is the chain's positions,
// the book's literal remainders, and the message's own three numbers read from them at the trip.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { budgetId, budgetOf, coinText, consumedSinceTrip, frozenRoom, isAdmittedAtCap } from '../../src/policy/cap.js';
import { CENT, GOLDEN, MOVED, MOVED_LINE, openReleased, postsArrived, postsOn, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig, type QuoteOnBook } from './maker.js';

const CROSS_204 = 196;
const CAP = '0.05';
const CAP_UNITS = 50_000n;
const COIN_DECIMALS = 6;

let mr: MakerRig;
let maker: MakerOnRig;
let game: GameFixture;
let held: EventLine;
let residual: bigint;

beforeAll(async () => {
  mr = await startMakerRig('mm_cap');
  maker = await openReleased(mr, { cap: CAP });
});
afterAll(async () => {
  await mr?.close();
});

const mine = (q: QuoteOnBook): boolean => q.account.toLowerCase() === mr.account.toLowerCase();

async function own(gameId: bigint): Promise<QuoteOnBook[]> {
  return (await mr.book(gameId)).filter(mine);
}

async function cent(gameId: bigint, side: 0 | 1, lineTicks = -35): Promise<void> {
  const r = await mr.takeFinal({ gameId, scorer: mr.rig.addresses.spread, lineTicks, positionType: side === 0 ? 1 : 0, oddsTick: CROSS_204, risk: CENT });
  expect(r.state).toBe('confirmed');
}

async function matched(gameId: bigint, lineTicks = -35): Promise<bigint> {
  const spread = mr.rig.addresses.spread;
  return (await mr.position(gameId, spread, lineTicks, 0)).risk + (await mr.position(gameId, spread, lineTicks, 1)).risk;
}

describe('the cap', () => {
  it('fills bring the matched total past the cap: held once, with the message word for word from the trip’s own numbers; a standing quote still fills after the trip', async () => {
    game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    expect(await own(game.gameId)).toHaveLength(2);
    while ((await matched(game.gameId)) < CAP_UNITS) await cent(game.gameId, 0);
    const atTrip = await matched(game.gameId);
    const atTripBook = await own(game.gameId);
    expect(atTripBook.length).toBeGreaterThan(0);
    residual = atTripBook.reduce((sum, q) => sum + BigInt(q.remaining), 0n);
    await maker.pass();
    const caps = mr.events(maker).filter((e) => e.kind === 'capHeld');
    expect(caps).toHaveLength(1);
    held = caps[0] as EventLine;
    expect(held).toMatchObject({ matchedAtTrip: atTrip.toString(), threshold: CAP_UNITS.toString(), residualAtTrip: residual.toString() });
    expect(held.message).toBe(
      `The maker has stopped adding quotes: ${coinText(atTrip, COIN_DECIMALS)} USDC of its money is matched in games not yet over, ` +
        `and its limit is ${coinText(CAP_UNITS, COIN_DECIMALS)}. Its quotes already up stay up and can still be taken, at their current prices, ` +
        `for at most ${coinText(residual, COIN_DECIMALS)} USDC more. To raise the limit, set \`cap\` higher in the config and restart it.`,
    );
    expect(maker.printed.some((p) => p.includes(String(held.message)))).toBe(true);
    await cent(game.gameId, 1);
    expect(await matched(game.gameId)).toBe(atTrip + 9_600n);
  });

  it('after the trip each standing quote is listed again after its acknowledged replacement, at ten and at twenty minutes, and Flow A never stands for more than the frozen residual less what has filled since', async () => {
    for (const minutes of [1n, 2n]) {
      const onBook = await own(game.gameId);
      expect(onBook.length).toBeGreaterThan(0);
      const expiry = onBook.reduce((a, q) => (BigInt(q.expiry) < a ? BigInt(q.expiry) : a), 2n ** 64n);
      await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 1n);
      await mr.rig.mine(1);
      await maker.pass();
      await maker.pass();
      const listed = await own(game.gameId);
      console.log(`# at ${minutes * 10n} minutes: ${JSON.stringify(listed.map((q) => [q.positionType, q.remaining]))}`);
      expect(listed.map((q) => q.positionType).sort()).toEqual([0, 1]);
      const consumed = (await matched(game.gameId)) - BigInt(String(held.matchedAtTrip));
      const standing = listed.reduce((sum, q) => sum + BigInt(q.remaining), 0n);
      expect(standing).toBeLessThanOrEqual(residual - consumed);
    }
  });

  it('after the trip a game verified later gets no quote, room a fill frees is not posted, and a move’s replacement carries only the room released', async () => {
    const later = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const laterOpened = mark();
    await maker.pass();
    expect(await own(later.gameId)).toEqual([]);
    const before = (await own(game.gameId)).reduce((sum, q) => sum + BigInt(q.remaining), 0n);
    await cent(game.gameId, 1);
    const freed = mark();
    await maker.pass();
    await maker.pass();
    const afterBook = await own(game.gameId);
    expect(afterBook.length).toBeGreaterThan(0);
    const after = afterBook.reduce((sum, q) => sum + BigInt(q.remaining), 0n);
    expect(after).toBeLessThanOrEqual(before - 9_600n);
    const whileFreed = signedAndPosted(freed, game.gameId);
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    const moved = await own(game.gameId);
    console.log(`# the move: ${JSON.stringify(moved.map((q) => [q.lineTicks, q.positionType, q.remaining]))}`);
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.every((q) => q.lineTicks === -40)).toBe(true);
    expect(moved.reduce((sum, q) => sum + BigInt(q.remaining), 0n)).toBeLessThanOrEqual(after);
    const onLater = signedAndPosted(laterOpened, later.gameId);
    expect(whileFreed).toEqual({ signed: 0, posts: 0 });
    expect(onLater).toEqual({ signed: 0, posts: 0 });
    const moving = signedAndPosted(freed, game.gameId);
    expect(moving.signed).toBeGreaterThan(0);
    expect(moving.posts).toBeGreaterThan(0);
  });

  it('the cap raised in the config and the maker restarted: new games are quoted again', async () => {
    maker = await mr.restart(maker, { cap: '50' });
    await maker.pass();
    const fresh = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    expect(await own(fresh.gameId)).toHaveLength(2);
    expect(mr.events(maker).filter((e) => e.kind === 'capReleased')).toHaveLength(1);
  });
});

const DIME = 100_000n;
/** What a cent of the taker's fills of a quote at 204: 96 lots of 100. */
const A_CENT_AT_204 = 9_600n;
/** A dime quote at 204 after a cent has filled it. */
const DIME_LESS_A_CENT = DIME - A_CENT_AT_204;
/** How far before a quote's expiry its renewal is driven: within one pass of it at the rig's tick, as the renewals above. */
const BEFORE_EXPIRY = 1n;
const LINE = -35;
/** The spread at −5 on both sides at −110: the second move. */
const FURTHER = { ...MOVED, homeLine: -5, awayLine: 5 };
const FURTHER_LINE = -50;
/** B's dime at the trip, less the cent filled before the first move and the cent of the held Cross. */
const DIME_LESS_TWO_CENTS = DIME - 2n * A_CENT_AT_204;
/** How long a test looks for a request at the courier, in steps of `LOOK_MS`. */
const LOOKS = 600;
const LOOK_MS = 50;

describe('the frozen budget on a same-market post, on a rig of its own: room that a fill on the other side frees is never added', () => {
  let g: GameFixture;

  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_cap_frozen');
    maker = await openReleased(mr, { cap: CAP });
  });

  const orderOf = (e: EventLine): { gameId?: unknown; positionType?: unknown; riskAmount?: unknown; lineTicks?: unknown } =>
    (e.order ?? {}) as { gameId?: unknown; positionType?: unknown; riskAmount?: unknown; lineTicks?: unknown };

  const signedAt = (lines: readonly EventLine[]): Array<[number, bigint]> => lines.map((e) => [Number(orderOf(e).lineTicks), BigInt(String(orderOf(e).riskAmount))]);

  async function listedOn(gameId: bigint): Promise<Array<[number, number, bigint]>> {
    return (await own(gameId)).map((q) => [q.lineTicks, q.positionType, BigInt(q.remaining)]);
  }

  async function filledOn(gameId: bigint, lineTicks: number, side: 0 | 1, risk: bigint): Promise<void> {
    for (let i = 0; i < LOOKS; i++) {
      if ((await mr.position(gameId, mr.rig.addresses.spread, lineTicks, side)).risk === risk) return;
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
    throw new Error(`Flow A's risk on line ${lineTicks} side ${side} never reached ${risk}`);
  }

  async function betState(hash: string, want: string): Promise<string> {
    let state = '';
    for (let i = 0; i < LOOKS; i++) {
      state = String((await mr.record(hash)).state);
      if (state === want) return state;
      await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
    }
    return state;
  }

  function signedOn(from: number, gameId: bigint, side: 0 | 1): EventLine[] {
    return mr.events(maker).slice(from).filter((e) => e.kind === 'quoteSigned' && String(orderOf(e).gameId) === gameId.toString() && Number(orderOf(e).positionType) === side);
  }

  function postsOn(from: number, gameId: bigint, side: 0 | 1): number {
    return mr.courier.seen.filter((s, i) => {
      const order = (mr.courier.bodies[i] as { order?: { gameId?: unknown; positionType?: unknown } } | undefined)?.order;
      return i >= from && s.method === 'POST' && s.path === '/v1/orders' && String(order?.gameId) === gameId.toString() && Number(order?.positionType) === side;
    }).length;
  }

  async function nothingOnA(gameId: bigint, step: string, drive: () => Promise<void>): Promise<void> {
    const seen = mr.courier.seen.length;
    const lines = mr.events(maker).length;
    await drive();
    const onA = signedOn(lines, gameId, 0);
    const listed = await own(gameId);
    console.log(`# ${step}: A signed ${JSON.stringify(onA.map((e) => orderOf(e).riskAmount))}, A posts ${postsOn(seen, gameId, 0)}; listed ${JSON.stringify(listed.map((q) => [q.positionType, q.remaining]))}`);
    expect(onA).toEqual([]);
    expect(postsOn(seen, gameId, 0)).toBe(0);
    expect(listed.filter((q) => q.positionType === 0)).toEqual([]);
    expect(listed.filter((q) => q.positionType === 1).map((q) => BigInt(q.remaining))).toEqual([DIME_LESS_A_CENT]);
  }

  it("A filled whole trips the cap at 100,000 with B's 100,000 left; a cent of B frees 9,984 on A, 9,900 posted without the freeze, and A gets nothing through two passes, a clean restart and a renewal, while B keeps 90,400", async () => {
    const spread = mr.rig.addresses.spread;
    g = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const first = await own(g.gameId);
    expect(first.map((q) => [q.positionType, q.oddsTick, BigInt(q.remaining)]).sort()).toEqual([
      [0, 204, DIME],
      [1, 204, DIME],
    ]);
    const a = first.find((q) => q.positionType === 0) as QuoteOnBook;
    while ((await mr.position(g.gameId, spread, LINE, 0)).risk < DIME) {
      expect(await mr.crossOld(a.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT })).toMatchObject({ filled: true });
    }
    expect((await mr.position(g.gameId, spread, LINE, 0)).risk).toBe(DIME);
    await maker.pass();
    const trip = mr.events(maker).filter((e) => e.kind === 'capHeld');
    expect(trip).toHaveLength(1);
    expect(trip[0]).toMatchObject({ matchedAtTrip: DIME.toString(), residualAtTrip: DIME.toString() });
    await cent(g.gameId, 1);
    expect((await mr.position(g.gameId, spread, LINE, 1)).risk).toBe(A_CENT_AT_204);
    const arrivedCent = mr.courier.arrived.length;

    await nothingOnA(g.gameId, 'two passes after the cent', async () => {
      await maker.pass();
      await maker.pass();
    });
    const postedAfterCent = postsArrived(mr, arrivedCent, { gameId: g.gameId, side: 0 });
    maker = await mr.restart(maker, { cap: CAP });
    const arrivedRestart = mr.courier.arrived.length;
    await nothingOnA(g.gameId, 'a clean restart, then two passes', async () => {
      await maker.pass();
      await maker.pass();
    });
    const postedAfterRestart = postsArrived(mr, arrivedRestart, { gameId: g.gameId, side: 0 });
    const lines = mr.events(maker).length;
    const arrivedRenewal = mr.courier.arrived.length;
    await nothingOnA(g.gameId, 'the renewal of B', async () => {
      const onBook = await own(g.gameId);
      expect(onBook.length).toBeGreaterThan(0);
      const expiry = onBook.reduce((a, q) => (BigInt(q.expiry) < a ? BigInt(q.expiry) : a), 2n ** 64n);
      await mr.rig.increaseTime(expiry - (await mr.rig.time()) - BEFORE_EXPIRY);
      await mr.rig.mine(1);
      await maker.pass();
      await maker.pass();
    });
    const postedAtRenewal = postsArrived(mr, arrivedRenewal, { gameId: g.gameId, side: 0 });
    expect(signedOn(lines, g.gameId, 1).map((e) => BigInt(String(orderOf(e).riskAmount)))).toEqual([DIME_LESS_A_CENT]);
    expect([postedAfterCent, postedAfterRestart, postedAtRenewal]).toEqual([0, 0, 0]);
    expect(postsArrived(mr, arrivedRenewal, { gameId: g.gameId, side: 1 })).toBeGreaterThan(0);
  });

  it("control, a replacement only after genuine release: the number moves, B's stop is answered with no hand-off; no replacement at the pass of the stop, and B's 90,400 at the new line at the next pass, while A gets nothing", async () => {
    await mr.serve(g.key, { spread: MOVED });
    const seen = mr.courier.seen.length;
    const lines = mr.events(maker).length;
    const arrivedMove = mr.courier.arrived.length;
    await maker.pass();
    const stops = mr.events(maker).slice(lines).filter((e) => e.kind === 'stopAnswer');
    console.log(`# the move's stops: ${JSON.stringify(stops.map((e) => [e.status, e.reason, e.handOff]))}`);
    expect(stops.map((e) => [e.status, e.handOff])).toEqual([['stopped', null]]);
    expect(signedOn(lines, g.gameId, 1)).toEqual([]);
    expect(await listedOn(g.gameId)).toEqual([]);
    const postedAtStop = postsArrived(mr, arrivedMove, { gameId: g.gameId, side: 1 });
    await mr.rig.mine(1);
    await maker.pass();
    console.log(`# the pass after the stop: B signed ${JSON.stringify(signedAt(signedOn(lines, g.gameId, 1)).map(String))}`);
    const postedOnA = postsArrived(mr, arrivedMove, { gameId: g.gameId, side: 0 });
    expect(signedOn(lines, g.gameId, 0)).toEqual([]);
    expect(postsOn(seen, g.gameId, 0)).toBe(0);
    expect(signedAt(signedOn(lines, g.gameId, 1))).toEqual([[MOVED_LINE, DIME_LESS_A_CENT]]);
    expect(await listedOn(g.gameId)).toEqual([[MOVED_LINE, 1, DIME_LESS_A_CENT]]);
    expect(postedAtStop).toBe(0);
    expect(postsArrived(mr, arrivedMove, { gameId: g.gameId, side: 1 })).toBeGreaterThan(0);
    expect(postedOnA).toBe(0);
  });

  it("control, an unresolved hand-off kept across a moved key: a cent's Cross mined and not final when the number moves again, B's stop answered with its hand-off; nothing at the new line while the Cross's block is above F, then B's 80,800 once it is final, while A gets nothing", async () => {
    const spread = mr.rig.addresses.spread;
    const below = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    mr.stack.proxy.setFinal(below);
    mr.finalAt(below);
    const bet = await mr.take({ gameId: g.gameId, scorer: spread, lineTicks: MOVED_LINE, positionType: 0, oddsTick: CROSS_204, risk: CENT });
    expect(bet.status).toBe(202);
    await filledOn(g.gameId, MOVED_LINE, 1, A_CENT_AT_204);
    expect(await betState(String(bet.body.orderHash), 'pending')).toBe('pending');
    await mr.serve(g.key, { spread: FURTHER });
    const seen = mr.courier.seen.length;
    const lines = mr.events(maker).length;
    const arrivedMove = mr.courier.arrived.length;
    await maker.pass();
    const stops = mr.events(maker).slice(lines).filter((e) => e.kind === 'stopAnswer');
    console.log(`# the second move's stops: ${JSON.stringify(stops.map((e) => [e.status, e.reason, e.handOff]))}`);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ status: 'stopped', handOff: { txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) } });
    for (let i = 0; i < 2; i++) {
      await mr.rig.mine(1);
      await maker.pass();
    }
    console.log(`# above F: signed ${JSON.stringify(signedAt(mr.events(maker).slice(lines).filter((e) => e.kind === 'quoteSigned')).map(String))}`);
    expect(signedOn(lines, g.gameId, 0)).toEqual([]);
    expect(signedOn(lines, g.gameId, 1)).toEqual([]);
    expect(await listedOn(g.gameId)).toEqual([]);
    const postedAboveF = postsArrived(mr, arrivedMove, { gameId: g.gameId, side: 1 });
    mr.stack.proxy.setFinal(null);
    mr.stack.proxy.finalFollows(0n);
    mr.finalLag(0n);
    await mr.rig.mine(1);
    await maker.pass();
    expect(await betState(String(bet.body.orderHash), 'confirmed')).toBe('confirmed');
    console.log(`# final: B signed ${JSON.stringify(signedAt(signedOn(lines, g.gameId, 1)).map(String))}`);
    const postedOnA = postsArrived(mr, arrivedMove, { gameId: g.gameId, side: 0 });
    expect(signedOn(lines, g.gameId, 0)).toEqual([]);
    expect(postsOn(seen, g.gameId, 0)).toBe(0);
    expect(signedAt(signedOn(lines, g.gameId, 1))).toEqual([[FURTHER_LINE, DIME_LESS_TWO_CENTS]]);
    expect(await listedOn(g.gameId)).toEqual([[FURTHER_LINE, 1, DIME_LESS_TWO_CENTS]]);
    expect(postedAboveF).toBe(0);
    expect(postsArrived(mr, arrivedMove, { gameId: g.gameId, side: 1 })).toBeGreaterThan(0);
    expect(postedOnA).toBe(0);
  });
});

/** A night of 13 games, each quoted on its three markets at a dime a side: 78 quotes, 7.80 gross and 3.90 netted. */
const NIGHT_GAMES = 13;
const NIGHT_QUOTES = 78;
const NIGHT_CAP = '3';
const NIGHT_GROSS = 7_800_000n;
const NIGHT_NETTED = 3_900_000n;

describe('open quotes are not matched stakes, on a rig of its own: a cap of 3 USDC under 13 games of quotes, no fill', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_cap_open');
    maker = await openReleased(mr, { cap: NIGHT_CAP });
  });

  it('78 quotes stand, 7.80 gross and 3.90 netted, with nothing filled: the cap does not trip on quoting alone, through two passes with a block mined before each', async () => {
    const games: GameFixture[] = [];
    for (let i = 0; i < NIGHT_GAMES; i++) games.push(await mr.tiedGame());
    await maker.pass();
    for (let i = 0; i < 2; i++) {
      await mr.rig.mine(1);
      await maker.pass();
    }
    const listed = await Promise.all(games.map((g) => own(g.gameId)));
    const quotes = listed.flat();
    const gross = quotes.reduce((sum, q) => sum + BigInt(q.remaining), 0n);
    const larger = new Map<string, bigint>();
    listed.forEach((onGame, i) => {
      for (const q of onGame) {
        const line = `${i}:${q.scorer}:${q.lineTicks}`;
        const left = BigInt(q.remaining);
        if (left > (larger.get(line) ?? 0n)) larger.set(line, left);
      }
    });
    const netted = [...larger.values()].reduce((sum, v) => sum + v, 0n);
    const trips = mr.events(maker).filter((e) => e.kind === 'capHeld');
    console.log(`# the night: ${quotes.length} quotes on ${larger.size} lines, ${gross} gross, ${netted} netted; capHeld lines ${JSON.stringify(trips)}`);
    expect(quotes).toHaveLength(NIGHT_QUOTES);
    expect(gross).toBe(NIGHT_GROSS);
    expect(netted).toBe(NIGHT_NETTED);
    expect(trips).toEqual([]);
  });
});

import { readCut, type LineKey } from '../../src/chain/index.js';
import { asReservation, bookOf, resignDue } from '../../src/loop/decide.js';
import { tripOf } from '../../src/loop/pass.js';
import { filledByHash, lineOfFill, LOT_UNITS, lotFloor, sideRoom } from '../../src/policy/ledger.js';
import { nodeFor, rawHeader } from './chain.js';

/** The tick Flow A quotes the golden spread at, on both sides. */
const QUOTED_TICK = 204;

/** The golden spread's line at −115 and −105: the same line at another price, so a live quote's tick moves while its line stays. */
const REPRICED = { ...MOVED, homeLine: GOLDEN.spread.homeLine, awayLine: -GOLDEN.spread.homeLine, homeOddsAmerican: -115, awayOddsAmerican: -105 };

/** Each quote the maker signed on one side of a game since its event numbered `from`: the quote's place and its stake. */
function placedSince(from: number, gameId: bigint, side: 0 | 1): Array<[string, bigint]> {
  return mr
    .events(maker)
    .slice(from)
    .flatMap((e): Array<[string, bigint]> => {
      const order = (e.order ?? {}) as { gameId?: unknown; positionType?: unknown; riskAmount?: unknown };
      return e.kind === 'quoteSigned' && String(order.gameId) === gameId.toString() && Number(order.positionType) === side ? [[String(e.place), BigInt(String(order.riskAmount))]] : [];
    });
}

/** Each stop answered since the maker's event numbered `from`: the stopped hash in lower case, the answer's status and the stop's reason. */
function stopsSince(from: number): Array<[string, unknown, unknown]> {
  return mr
    .events(maker)
    .slice(from)
    .filter((e) => e.kind === 'stopAnswer')
    .map((e) => [String(e.hash).toLowerCase(), e.status, e.reason]);
}

/** The number of the chain's latest block. */
async function latestNumber(): Promise<bigint> {
  return BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
}

/**
 * One side's room as the pass sizes it, read at the latest block, which is final on this rig: whether the trip admits
 * the side, the ledger's ordinary room from the chain's cut with the maker's fills and counted signatures, and the
 * trip's frozen room after the fills since the trip.
 */
async function roomsAt(line: LineKey, side: 0 | 1): Promise<{ header: bigint; admitted: boolean; ordinary: bigint; frozen: bigint }> {
  const H = await rawHeader(mr.rig, 'latest');
  const answer = await readCut(nodeFor(mr.rig.url), maker.deps.set, { H, finalTip: H }, { account: mr.account, trackedGames: [], lines: [line], signLines: [] });
  if (answer.kind !== 'cut') throw new Error(`no cut at block ${H.number}: ${answer.detail}`);
  const state = maker.state();
  const filled = filledByHash(state.fills);
  const counted = state.reservations.map((s) => asReservation(s, filled.get(s.orderHash.toLowerCase()) ?? 0n));
  const book = bookOf(line, answer.cut, state.fills, counted, H.number);
  if (book === null) throw new Error(`the cut at block ${H.number} has no book for the line`);
  const trip = tripOf(state.capTrip);
  if (trip === null) throw new Error('the maker keeps no trip');
  const capFills = state.fills.filter((f) => f.canonical).map((f) => ({ line: lineOfFill(f.fill), side: f.fill.makerPositionType === 0 ? (0 as const) : (1 as const), makerRisk: f.fill.makerRisk, blockNumber: f.fill.blockNumber }));
  const { size, directionalLimit } = maker.deps.settings;
  return {
    header: H.number,
    admitted: isAdmittedAtCap(trip, line, side),
    ordinary: sideRoom(book, side, size, directionalLimit),
    frozen: lotFloor(frozenRoom(trip, budgetOf(line, side), consumedSinceTrip(trip, capFills), counted)),
  };
}

/**
 * A live quote's renewal as the maker's own rule reads it at a header's time: the life renews, the expiry is before the
 * game's written start and the feed's earliest start, the header is before the expiry and within one pass of it.
 */
function renewalAt(expiry: bigint, hTime: bigint, game: GameFixture): Record<string, boolean> {
  const { life, passSeconds } = maker.deps.settings;
  const matchTime = maker.memory.matchTimes.get(game.gameId);
  return {
    lifeRenews: life !== 'start',
    beforeStart: expiry < game.start,
    beforeFeedStart: matchTime !== undefined && expiry < matchTime,
    beforeExpiry: hTime < expiry,
    withinOnePass: expiry - hTime <= BigInt(passSeconds),
    due: matchTime !== undefined && resignDue(life, expiry, hTime, passSeconds, game.start, matchTime),
  };
}

/** Every fact of `renewalAt` holds. */
const RENEWAL_DUE = { lifeRenews: true, beforeStart: true, beforeFeedStart: true, beforeExpiry: true, withinOnePass: true, due: true };

/** The trip the maker keeps, as its state holds it after its last pass; a throw when it keeps none. */
function keptTrip(): NonNullable<ReturnType<MakerOnRig['state']>['capTrip']> {
  const trip = maker.state().capTrip;
  if (trip === null) throw new Error('the maker keeps no trip');
  return trip;
}

describe('the frozen budget of a side partly filled at the trip, on a rig of its own: what its fills since the trip took is never posted again', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_cap_partly');
    maker = await openReleased(mr, { cap: CAP });
  });

  it("A part filled when the cap trips, 57,600 matched with 142,400 left; A's fills after the trip use up its 42,400, and B's final cent leaves room on A that the freeze alone holds back; repriced on the same line, B's stop is answered as a move and A gets nothing, then B gets 90,400; nothing on A through a clean restart and B's renewal, with the same trip and allotments throughout", async () => {
    const spread = mr.rig.addresses.spread;
    const g = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const line = { gameId: g.gameId, scorer: spread, lineTicks: LINE };
    await maker.pass();
    const first = await own(g.gameId);
    expect(first.map((q) => [q.positionType, q.oddsTick, BigInt(q.remaining)]).sort()).toEqual([
      [0, QUOTED_TICK, DIME],
      [1, QUOTED_TICK, DIME],
    ]);
    const a = first.find((q) => q.positionType === 0) as QuoteOnBook;
    while ((await matched(g.gameId)) < CAP_UNITS) {
      expect(await mr.crossOld(a.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT })).toMatchObject({ filled: true });
    }
    const atTrip = await matched(g.gameId);
    const aLeft = BigInt((await own(g.gameId)).find((q) => q.positionType === 0)?.remaining ?? '0');
    expect(aLeft > 0n && aLeft < DIME).toBe(true);
    await maker.pass();
    const trips = mr.events(maker).filter((e) => e.kind === 'capHeld');
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({ matchedAtTrip: atTrip.toString(), residualAtTrip: (aLeft + DIME).toString() });
    expect(atTrip).not.toBe(aLeft + DIME);
    const trip = keptTrip();
    const allotted = new Map(trip.allotments.map((x) => [x.key, x.amount]));
    expect(allotted).toEqual(
      new Map([
        [budgetId(budgetOf(line, 0)), aLeft],
        [budgetId(budgetOf(line, 1)), DIME],
      ]),
    );

    while ((await mr.position(g.gameId, spread, LINE, 0)).risk < DIME) {
      expect(await mr.crossOld(a.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT })).toMatchObject({ filled: true });
    }
    expect((await mr.position(g.gameId, spread, LINE, 0)).risk - atTrip).toBe(aLeft);
    await cent(g.gameId, 1);
    expect((await mr.position(g.gameId, spread, LINE, 1)).risk).toBe(A_CENT_AT_204);
    let seen = mr.courier.seen.length;
    let from = mr.events(maker).length;
    const arrivedCent = mr.courier.arrived.length;
    await maker.pass();
    const postedAAfterCent = postsArrived(mr, arrivedCent, { gameId: g.gameId, side: 0 });
    const state = maker.state();
    const fills = state.fills.filter((f) => f.fill.gameId === g.gameId);
    console.log(`# the pass after B's cent: ${fills.length} fills, final tip ${state.finalSeen?.number}; A signed ${JSON.stringify(placedSince(from, g.gameId, 0).map(String))}`);
    expect(fills.length).toBeGreaterThan(0);
    expect(fills.every((f) => f.canonical && state.finalSeen !== null && f.fill.blockNumber <= state.finalSeen.number)).toBe(true);
    expect(state.reservations.filter((r) => r.orderHash.toLowerCase() === a.orderHash.toLowerCase())).toEqual([]);
    expect(placedSince(from, g.gameId, 0)).toEqual([]);
    expect(postsOn(mr, seen, g.gameId, 0)).toBe(0);

    const b = (await own(g.gameId)).find((q) => q.positionType === 1) as QuoteOnBook;
    await mr.serve(g.key, { spread: REPRICED });
    const rooms = await roomsAt(line, 0);
    console.log(`# A before the repriced pass, at block ${rooms.header}: admitted ${rooms.admitted}, ordinary room ${rooms.ordinary}, frozen room ${rooms.frozen}`);
    expect(rooms).toMatchObject({ admitted: true, frozen: 0n });
    expect(rooms.ordinary).toBeGreaterThanOrEqual(LOT_UNITS);
    seen = mr.courier.seen.length;
    from = mr.events(maker).length;
    const arrivedRepriced = mr.courier.arrived.length;
    await maker.pass();
    console.log(`# repriced on the same line: stops ${JSON.stringify(stopsSince(from))}; A signed ${JSON.stringify(placedSince(from, g.gameId, 0).map(String))}, A posts ${postsOn(mr, seen, g.gameId, 0)}`);
    expect(maker.memory.lastHeader).toBe(rooms.header);
    expect(stopsSince(from)).toEqual([[b.orderHash.toLowerCase(), 'stopped', 'move']]);
    expect(placedSince(from, g.gameId, 0)).toEqual([]);
    expect(postsOn(mr, seen, g.gameId, 0)).toBe(0);
    expect(placedSince(from, g.gameId, 1)).toEqual([]);
    const postedRepriced = postsArrived(mr, arrivedRepriced, { gameId: g.gameId, side: 1 });
    await mr.rig.mine(1);
    await maker.pass();
    const postedARepriced = postsArrived(mr, arrivedRepriced, { gameId: g.gameId, side: 0 });
    const bLeft = (allotted.get(budgetId(budgetOf(line, 1))) ?? 0n) - (await mr.position(g.gameId, spread, LINE, 1)).risk;
    console.log(`# the pass after the stop: B signed ${JSON.stringify(placedSince(from, g.gameId, 1).map(String))} of ${bLeft} left`);
    expect(bLeft).toBe(DIME_LESS_A_CENT);
    expect(placedSince(from, g.gameId, 1)).toEqual([['move', bLeft]]);
    expect(placedSince(from, g.gameId, 0)).toEqual([]);
    expect(postsOn(mr, seen, g.gameId, 0)).toBe(0);
    expect((await own(g.gameId)).map((q) => [q.lineTicks, q.positionType, BigInt(q.remaining)])).toEqual([[LINE, 1, bLeft]]);
    expect(keptTrip()).toEqual(trip);

    maker = await mr.restart(maker, { cap: CAP });
    seen = mr.courier.seen.length;
    from = mr.events(maker).length;
    const arrivedRestart = mr.courier.arrived.length;
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    const postedAAfterRestart = postsArrived(mr, arrivedRestart, { gameId: g.gameId, side: 0 });
    console.log(`# a clean restart: B signed ${JSON.stringify(placedSince(from, g.gameId, 1).map(String))}, A signed ${JSON.stringify(placedSince(from, g.gameId, 0).map(String))}, A posts ${postsOn(mr, seen, g.gameId, 0)}`);
    expect(placedSince(from, g.gameId, 0)).toEqual([]);
    expect(postsOn(mr, seen, g.gameId, 0)).toBe(0);
    expect(placedSince(from, g.gameId, 1)).toEqual([['new', bLeft]]);
    expect(keptTrip()).toEqual(trip);

    const renewing = (await own(g.gameId)).find((q) => q.positionType === 1) as QuoteOnBook;
    const expiry = BigInt(renewing.expiry);
    await mr.rig.setNextBlockTime(expiry - BEFORE_EXPIRY);
    await mr.rig.mine(1);
    expect(renewalAt(expiry, await mr.rig.time(), g)).toEqual(RENEWAL_DUE);
    seen = mr.courier.seen.length;
    from = mr.events(maker).length;
    const arrivedRenewal = mr.courier.arrived.length;
    await maker.pass();
    expect(stopsSince(from)).toEqual([[renewing.orderHash.toLowerCase(), 'stopped', 'resign']]);
    await maker.pass();
    const postedAAtRenewal = postsArrived(mr, arrivedRenewal, { gameId: g.gameId, side: 0 });
    console.log(`# B's renewal: B signed ${JSON.stringify(placedSince(from, g.gameId, 1).map(String))}, A signed ${JSON.stringify(placedSince(from, g.gameId, 0).map(String))}, A posts ${postsOn(mr, seen, g.gameId, 0)}`);
    expect(placedSince(from, g.gameId, 1)).toEqual([['resign', bLeft]]);
    expect(placedSince(from, g.gameId, 0)).toEqual([]);
    expect(postsOn(mr, seen, g.gameId, 0)).toBe(0);
    expect(keptTrip()).toEqual(trip);
    expect(postedRepriced).toBe(0);
    expect(postsArrived(mr, arrivedRepriced, { gameId: g.gameId, side: 1 })).toBeGreaterThan(0);
    expect([postedAAfterCent, postedARepriced, postedAAfterRestart, postedAAtRenewal]).toEqual([0, 0, 0, 0]);
  });
});

describe("a renewal after the trip, on a rig of its own: the next block's time set by the test, before the quotes' expiry and within one pass of it", () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_cap_renewal');
    maker = await openReleased(mr, { cap: CAP });
  });

  it("the cap trips at 57,600 with A's 42,400 and B's 100,000 left, and B takes a cent after it; one second before the quotes' expiry, at their ticks, both stops are answered as renewals with nothing signed at that pass; the next pass renews A at 42,400 and B at 90,400, each posted and listed within what the trip left it less what has filled since", async () => {
    const spread = mr.rig.addresses.spread;
    const g = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const line = { gameId: g.gameId, scorer: spread, lineTicks: LINE };
    await maker.pass();
    expect((await own(g.gameId)).map((q) => [q.positionType, q.oddsTick, BigInt(q.remaining)]).sort()).toEqual([
      [0, QUOTED_TICK, DIME],
      [1, QUOTED_TICK, DIME],
    ]);
    while ((await matched(g.gameId)) < CAP_UNITS) await cent(g.gameId, 0);
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'capHeld')).toHaveLength(1);
    const trip = keptTrip();
    const allotted = new Map(trip.allotments.map((x) => [x.key, x.amount]));
    const riskAtTrip = [(await mr.position(g.gameId, spread, LINE, 0)).risk, (await mr.position(g.gameId, spread, LINE, 1)).risk];
    expect(trip.matchedAtTrip).not.toBe(trip.residualAtTrip);
    await cent(g.gameId, 1);

    const quotes = await own(g.gameId);
    const expiry = BigInt(quotes[0]?.expiry ?? '0');
    expect(quotes.map((q) => [q.positionType, q.oddsTick, BigInt(q.expiry)]).sort()).toEqual([
      [0, QUOTED_TICK, expiry],
      [1, QUOTED_TICK, expiry],
    ]);
    await mr.rig.setNextBlockTime(expiry - BEFORE_EXPIRY);
    await mr.rig.mine(1);
    const hNumber = await latestNumber();
    const hTime = await mr.rig.time();
    console.log(`# the header before the renewal: ${hNumber} at ${hTime}, the quotes' expiry ${expiry}, the written start ${g.start}, the feed's start ${maker.memory.matchTimes.get(g.gameId)}`);
    expect(renewalAt(expiry, hTime, g)).toEqual(RENEWAL_DUE);
    const seen = mr.courier.seen.length;
    const from = mr.events(maker).length;
    const arrivedStopping = mr.courier.arrived.length;
    const stopping = await maker.pass();
    expect(stopping.kind).toBe('complete');
    expect(maker.memory.lastHeader).toBe(hNumber);
    expect(stopsSince(from).sort()).toEqual(quotes.map((q) => [q.orderHash.toLowerCase(), 'stopped', 'resign']).sort());
    expect([...placedSince(from, g.gameId, 0), ...placedSince(from, g.gameId, 1)]).toEqual([]);
    const old = new Set(quotes.map((q) => q.orderHash.toLowerCase()));
    const oldKept = () => maker.state().reservations.filter((s) => old.has(s.orderHash.toLowerCase()));
    const latest = await latestNumber();
    console.log(`# after the stops: ${JSON.stringify(oldKept().map((s) => [s.state, String(s.courierBlockAfterStop)]))}, the latest block ${latest}`);
    expect(oldKept().map((s) => s.state === 'stopped' && s.courierBlockAfterStop !== null && s.courierBlockAfterStop <= latest)).toEqual([true, true]);
    const postedStopping = postsArrived(mr, arrivedStopping, { gameId: g.gameId });
    const stopped = mr.events(maker).length;
    await maker.pass();
    expect(oldKept()).toEqual([]);
    const left = async (side: 0 | 1): Promise<bigint> => (allotted.get(budgetId(budgetOf(line, side))) ?? 0n) - ((await mr.position(g.gameId, spread, LINE, side)).risk - (riskAtTrip[side] ?? 0n));
    const [aLeft, bLeft] = [await left(0), await left(1)];
    console.log(`# the pass after the stops: A signed ${JSON.stringify(placedSince(stopped, g.gameId, 0).map(String))} of ${aLeft} left, B ${JSON.stringify(placedSince(stopped, g.gameId, 1).map(String))} of ${bLeft}`);
    expect(placedSince(stopped, g.gameId, 0)).toEqual([['resign', aLeft]]);
    expect(placedSince(stopped, g.gameId, 1)).toEqual([['resign', bLeft]]);
    expect([aLeft, bLeft]).toEqual([DIME - trip.matchedAtTrip, DIME_LESS_A_CENT]);
    expect(aLeft >= LOT_UNITS && bLeft >= LOT_UNITS).toBe(true);
    expect([postsOn(mr, seen, g.gameId, 0), postsOn(mr, seen, g.gameId, 1)]).toEqual([1, 1]);
    expect((await own(g.gameId)).map((q) => [q.positionType, q.oddsTick, BigInt(q.remaining)]).sort()).toEqual([
      [0, QUOTED_TICK, aLeft],
      [1, QUOTED_TICK, bLeft],
    ]);
    expect(keptTrip()).toEqual(trip);
    expect(postedStopping).toBe(0);
    expect(postsArrived(mr, arrivedStopping, { gameId: g.gameId })).toBeGreaterThan(0);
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
  const sides: Array<0 | 1> = side === undefined ? [0, 1] : [side];
  return { signed: sides.reduce<number>((n, s) => n + placedSince(from.lines, gameId, s).length, 0), posts: postsArrived(mr, from.arrived, { gameId, side }) };
}
