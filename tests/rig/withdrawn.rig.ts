// No quote stands on a number the board has taken away. The board's numbers are taken away in the fake feed, in the
// form it serves them: a market's prices null, and the whole market null. What a bettor could still take is asked of the
// real courier: its book, its record of the quote, and a bet on it, sent before the maker's next pass and after it.

import { getAddress, type Address } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { FeedOdds } from './feed.js';
import { CENT, intercepting, MOVED, MOVED_LINE, openReleased, ownOn, postsArrived, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig } from './maker.js';

/** The taker's tick against a quote at 204, and the golden spread's line. */
const CROSS_204 = 196;
const GOLDEN_LINE = -35;
/** The spread as the board serves it once it shows no number for it: every number null, its times kept. */
const NO_SPREAD: NonNullable<FeedOdds['spread']> = { ...MOVED, homeLine: null, awayLine: null, homeOddsAmerican: null, awayOddsAmerican: null };
/** The golden spread, as the board serves it when its number is back. */
const SPREAD_BACK: NonNullable<FeedOdds['spread']> = { ...MOVED, homeLine: -3.5, awayLine: 3.5 };
/** The golden spread's line at another price. */
const REPRICED: NonNullable<FeedOdds['spread']> = { ...SPREAD_BACK, homeOddsAmerican: -115, awayOddsAmerican: -105 };
const BOTH_AT_204 = [
  [GOLDEN_LINE, 0, 204],
  [GOLDEN_LINE, 1, 204],
];
const BOTH_REPRICED = [
  [GOLDEN_LINE, 0, 199],
  [GOLDEN_LINE, 1, 208],
];
const BOTH_AT_THE_MOVED_LINE = BOTH_AT_204.map(([, side, tick]) => [MOVED_LINE, side, tick]);
const MONEYLINE_QUOTES = [
  [0, 0, 157],
  [0, 1, 290],
];

let mr: MakerRig;
let maker: MakerOnRig;
let spread: Address;
let moneyline: Address;

beforeAll(async () => {
  mr = await startMakerRig('mm_withdrawn');
  maker = await openReleased(mr);
  spread = mr.rig.addresses.spread;
  moneyline = mr.rig.addresses.moneyline;
});
afterAll(async () => {
  await mr?.close();
});

/** The events of one kind that name a game. */
function linesFor(game: GameFixture, kind: string): EventLine[] {
  return mr.events(maker).filter((e) => e.kind === kind && e.gameId === game.gameId.toString());
}

/** Flow A's quotes on one market of a game, as the courier's book lists them now. */
async function onBook(game: GameFixture, scorer: Address): Promise<Array<[number, number, number]>> {
  return ownOn(mr, await mr.book(game.gameId), scorer);
}

/** The hashes of Flow A's quotes on one market of a game, as the courier's book lists them now, by side. */
async function hashesOn(game: GameFixture, scorer: Address): Promise<string[]> {
  const mine = (await mr.book(game.gameId)).filter((q) => getAddress(q.account) === mr.account && getAddress(q.scorer) === getAddress(scorer));
  return mine.sort((a, b) => a.positionType - b.positionType).map((q) => q.orderHash.toLowerCase());
}

const betOn = (game: GameFixture): Parameters<MakerRig['take']>[0] => ({ gameId: game.gameId, scorer: spread, lineTicks: GOLDEN_LINE, positionType: 1, oddsTick: CROSS_204, risk: CENT });

describe('a market whose number the board takes away', () => {
  it("prices null: a bet sent before the next pass fills against the quote; that pass pulls both of the market's quotes, the same bet after it fills nothing, each quote's record is ended by a stop, and the moneyline of the same game stands", async () => {
    const game = await mr.tiedGame({ odds: { total: null } });
    await maker.pass();
    const quotes = await hashesOn(game, spread);
    const other = await hashesOn(game, moneyline);
    expect(await onBook(game, spread)).toEqual(BOTH_AT_204);
    await mr.serve(game.key, { spread: NO_SPREAD });
    const before = await mr.takeFinal(betOn(game));
    expect(before.state).toBe('confirmed');
    const held = await mr.position(game.gameId, spread, GOLDEN_LINE, 0);
    expect(held.risk).toBeGreaterThan(0n);

    const arrived = mr.courier.arrived.length;
    await maker.pass();
    expect(await onBook(game, spread)).toEqual([]);
    expect(await onBook(game, moneyline)).toEqual(MONEYLINE_QUOTES);
    expect(await hashesOn(game, moneyline)).toEqual(other);
    const records = await Promise.all(quotes.map((h) => mr.record(h)));
    expect(records.map((r) => r.ended)).toEqual(['stopped', 'stopped']);

    const after = await mr.take(betOn(game));
    console.log(`# the bet after the pull: ${after.status} ${JSON.stringify(after.body)}`);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    expect(await mr.position(game.gameId, spread, GOLDEN_LINE, 0)).toEqual(held);
    expect(postsArrived(mr, arrived, { gameId: game.gameId })).toBe(0);

    const [line, ...more] = linesFor(game, 'numberWithdrawn');
    expect(more).toEqual([]);
    expect(line).toMatchObject({ league: 'nba', market: 'spread', key: game.key, refusal: 'NUMBERS_MISSING', was: { served: { homeLine: -3.5, homeOddsAmerican: -110, awayOddsAmerican: -110 } } });
    const pulled = line?.pulled as Array<{ orderHash: string; outcome: string; filled: string }>;
    expect(pulled.map((q) => [q.orderHash.toLowerCase(), q.outcome]).sort()).toEqual(quotes.map((h) => [h, 'stopped']).sort());
    expect(pulled.find((q) => q.orderHash.toLowerCase() === quotes[0])?.filled).toBe(held.risk.toString());
    expect(linesFor(game, 'quoteNotPulled')).toEqual([]);
  });

  it('the whole market null, then its number back at the same line, then gone and back at another line: pulled each time in that pass, quoted again each time, and one line for each change', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    expect(await onBook(game, spread)).toEqual(BOTH_AT_204);
    const seen: Array<Array<[number, number, number]>> = [];
    for (const next of [null, SPREAD_BACK, NO_SPREAD, MOVED]) {
      await mr.serve(game.key, { spread: next });
      await maker.pass();
      if (next === null || next === NO_SPREAD) expect(await onBook(game, spread)).toEqual([]);
      await mr.rig.mine(1);
      await maker.pass();
      seen.push(await onBook(game, spread));
    }
    expect(seen).toEqual([[], BOTH_AT_204, [], BOTH_AT_204.map(([, side, tick]) => [MOVED_LINE, side, tick])]);
    const changes = mr.events(maker).filter((e) => ['numberWithdrawn', 'numberBack'].includes(e.kind) && e.gameId === game.gameId.toString());
    expect(changes.map((e) => [e.kind, e.market])).toEqual([
      ['numberWithdrawn', 'spread'],
      ['numberBack', 'spread'],
      ['numberWithdrawn', 'spread'],
      ['numberBack', 'spread'],
    ]);
  });

  it("a pass whose node fails every read after the board's odds: the pass ends incomplete, signs nothing, and the quotes are off the book in that pass", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const quotes = await hashesOn(game, spread);
    expect(quotes).toHaveLength(2);
    await mr.serve(game.key, { spread: NO_SPREAD });
    const asked = mr.feed.asked.length;
    const oddsRead = (): boolean => mr.feed.asked.slice(asked).includes(`/v1/games/${game.key}/odds`);
    const undo = intercepting(mr.node, () => (oddsRead() ? { error: { code: -32000, message: 'withheld by the test' } } : undefined));
    try {
      expect(await maker.pass()).toMatchObject({ kind: 'incomplete', stopped: 2, signed: 0 });
    } finally {
      undo();
    }
    expect(oddsRead()).toBe(true);
    expect(await onBook(game, spread)).toEqual([]);
    expect((await Promise.all(quotes.map((h) => mr.record(h)))).map((r) => r.ended)).toEqual(['stopped', 'stopped']);
    expect(linesFor(game, 'numberWithdrawn')).toHaveLength(1);
  });

  it("a quote's post the courier never received: not posted again while the market has no number, and posted once the number is back", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    mr.courier.once('POST', '/v1/orders', { block: true });
    mr.courier.once('POST', '/v1/orders', { block: true });
    await maker.pass();
    expect(maker.state().reservations.filter((s) => s.gameId === game.gameId).map((s) => s.state)).toEqual(['unresolved', 'unresolved']);
    const arrived = mr.courier.arrived.length;
    await mr.serve(game.key, { spread: NO_SPREAD });
    for (let i = 0; i < 3; i++) await maker.pass();
    expect(postsArrived(mr, arrived, { gameId: game.gameId })).toBe(0);
    expect(await onBook(game, spread)).toEqual([]);
    await mr.serve(game.key, { spread: SPREAD_BACK });
    await maker.pass();
    expect(postsArrived(mr, arrived, { gameId: game.gameId })).toBe(2);
    expect(await onBook(game, spread)).toEqual(BOTH_AT_204);
  });

  it.each<[string, NonNullable<FeedOdds['spread']>, NonNullable<FeedOdds['spread']>, number[][]]>([
    ['gone, then back at another line', NO_SPREAD, MOVED, BOTH_AT_THE_MOVED_LINE],
    ['gone, then back at the same line and another price', NO_SPREAD, REPRICED, BOTH_REPRICED],
    ['moved to another line and never gone', MOVED, MOVED, BOTH_AT_THE_MOVED_LINE],
  ])("a quote's post the courier never received, and its number %s: the old quote never reaches the courier; it stays counted until its expiry is final, and then the new number is quoted", async (_how, first, then, quoted) => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const held = (): Array<[string, bigint, string]> => maker.state().reservations.filter((s) => s.gameId === game.gameId).map((s) => [s.orderHash, s.expiry, s.state]);
    mr.courier.once('POST', '/v1/orders', { block: true });
    mr.courier.once('POST', '/v1/orders', { block: true });
    await maker.pass();
    const lost = held();
    expect(lost.map(([, , state]) => state)).toEqual(['unresolved', 'unresolved']);
    const arrived = mr.courier.arrived.length;
    await mr.serve(game.key, { spread: first });
    await maker.pass();
    await mr.serve(game.key, { spread: then });
    for (let i = 0; i < 2; i++) {
      await mr.rig.mine(1);
      await maker.pass();
    }
    expect(postsArrived(mr, arrived, { gameId: game.gameId })).toBe(0);
    expect(await onBook(game, spread)).toEqual([]);
    expect(held()).toEqual(lost);
    const expiry = lost.reduce((latest, [, ends]) => (ends > latest ? ends : latest), 0n);
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) + 1n);
    for (let i = 0; i < 2; i++) {
      await mr.rig.mine(1);
      await maker.pass();
    }
    expect(await onBook(game, spread)).toEqual(quoted);
    expect((await Promise.all(lost.map(([hash]) => mr.record(hash)))).map((record) => record.code)).toEqual(['UNKNOWN_ORDER', 'UNKNOWN_ORDER']);
  });
});

/** The three values these cases run at: the ceiling on a number's age, the quotes' life, and the time from one pass to the next. */
const CEILING_SECONDS = 186;
const PASS_SECONDS = 30;

describe("a number whose fetch time stops moving, at a ceiling of 186 seconds, a life of ten minutes and a pass every 30 seconds", () => {
  it('the quotes stand while the age is 186 seconds or less, and are stopped in the first pass that reads an older one; none is signed or posted while it stays older; they are back in the pass that reads a newer fetch; one line for each of the two changes, and none for a pass', async () => {
    maker = await mr.restart(maker, { stalenessCeilingSeconds: CEILING_SECONDS, life: 'ten-minutes', passSeconds: PASS_SECONDS });
    await maker.pass();
    await mr.rig.mine(1);
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    let clockMs = Date.now();
    maker.deps.now = () => new Date(clockMs);
    const fetchedNow = (): void => {
      Object.assign(mr.feed.odds.get(game.key)?.spread ?? {}, { pollCapturedAt: new Date(clockMs).toISOString() });
    };
    const passAfter = async (seconds: number): Promise<void> => {
      clockMs += seconds * 1_000;
      await mr.rig.increaseTime(BigInt(seconds));
      await mr.rig.mine(1);
      expect((await maker.pass()).kind).toBe('complete');
    };
    const signedLines = (): number => mr.events(maker).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString()).length;
    const changes = (): unknown[] => mr.events(maker).filter((e) => ['numberWithdrawn', 'numberBack'].includes(e.kind) && e.gameId === game.gameId.toString()).map((e) => [e.kind, e.market, e.reason, e.ageSeconds ?? null]);

    fetchedNow();
    await maker.pass();
    const quotes = await hashesOn(game, spread);
    expect(quotes).toHaveLength(2);
    for (let age = PASS_SECONDS; age < CEILING_SECONDS; age += PASS_SECONDS) await passAfter(PASS_SECONDS);
    await passAfter(CEILING_SECONDS % PASS_SECONDS);
    expect(await hashesOn(game, spread)).toEqual(quotes);
    expect(changes()).toEqual([]);

    const [arrived, signed] = [mr.courier.arrived.length, signedLines()];
    await passAfter(1);
    expect(await onBook(game, spread)).toEqual([]);
    expect((await Promise.all(quotes.map((h) => mr.record(h)))).map((r) => r.ended)).toEqual(['stopped', 'stopped']);
    for (let i = 0; i < 3; i++) await passAfter(PASS_SECONDS);
    expect([signedLines(), postsArrived(mr, arrived, { gameId: game.gameId })]).toEqual([signed, 0]);
    expect(changes()).toEqual([['numberWithdrawn', 'spread', 'stale', CEILING_SECONDS + 1]]);

    fetchedNow();
    await passAfter(1);
    expect(await onBook(game, spread)).toEqual(BOTH_AT_204);
    expect(changes()).toEqual([
      ['numberWithdrawn', 'spread', 'stale', CEILING_SECONDS + 1],
      ['numberBack', 'spread', 'stale', null],
    ]);
  });
});
