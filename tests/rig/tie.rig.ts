// It never quotes a game without a written start, a game with a result, a game it cannot tie, or a market it has
// never had a number for. Each fixture is made here, by hand, on the chain and in the fake feed: the identities are
// written out in the test, never taken from the maker's own mapping. The order of the cases matters in one place:
// the reporter case approves a second reporter, so every game made after it has two, and it runs last.

import { encodeFunctionData, keccak256, type Abi, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GAME_STATUS } from '../../src/chain/abi.js';
import { OUTCOME } from '../../src/loop/settle.js';
import { CENT, openReleased, ownOn, postsArrived, startMakerRig, type EventLine, type MakerOnRig, type MakerRig } from './maker.js';

const DAY = 86_400n;
const MINUTE = 60n;
const CROSS_204 = 196;
const STRANGER_PURSE = 10_000_000n;
const SCORE_READINGS = [
  { seat: 1, kind: 2, homeScore: 104, awayScore: 97 },
  { seat: 2, kind: 2, homeScore: 104, awayScore: 97 },
  { seat: 3, kind: 2, homeScore: 104, awayScore: 97 },
  { seat: 4, kind: 0, homeScore: 0, awayScore: 0 },
];
const SILENT_READINGS = [1, 2, 3, 4].map((seat) => ({ seat, kind: 0, homeScore: 0, awayScore: 0 }));
const REPORT = { score: 2, void: 3 } as const;
/** The end no reporter writes: anyone's release of a game once its day-30 clock has run. */
const RELEASE = 'release';
/** The day-30 clock, counted from a game's date. */
const DAY_30_CLOCK = 30n * DAY;
/** What a cent taken at 196 against Flow A's 204 moves: Flow A's 9,600 at risk, and the taker's 9,984. */
const CENT_TOOK: Coins = { maker: 9_600n, taker: 9_984n };

let mr: MakerRig;
let maker: MakerOnRig;
let made = 0;

beforeAll(async () => {
  mr = await startMakerRig('mm_tie');
  maker = await openReleased(mr);
});
afterAll(async () => {
  await mr?.close();
});

/** Flow A's quotes on the book for a game, as [market, line, position type, tick] each. */
async function quotesOf(gameId: bigint): Promise<Array<[string, number, number, number]>> {
  const book = await mr.book(gameId);
  const is = (a: Address, b: Address): boolean => a.toLowerCase() === b.toLowerCase();
  const name = (s: Address): string => (is(s, mr.rig.addresses.spread) ? 'spread' : is(s, mr.rig.addresses.moneyline) ? 'moneyline' : is(s, mr.rig.addresses.total) ? 'total' : s);
  return book
    .filter((q) => q.account.toLowerCase() === mr.account.toLowerCase())
    .map((q) => [name(q.scorer), q.lineTicks, q.positionType, q.oddsTick] as [string, number, number, number])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[2] - b[2]));
}

/** Every order post Flow A sent the courier for a game, read where the courier received it. */
function postsFor(gameId: bigint): number {
  return mr.courier.seen.filter((s, i) => s.method === 'POST' && s.path === '/v1/orders' && (mr.courier.bodies[i] as { order?: { gameId?: string } } | undefined)?.order?.gameId === gameId.toString()).length;
}

function linesFor(gameId: bigint, kind?: string): EventLine[] {
  const id = gameId.toString();
  return mr.events(maker).filter((e) => (e.gameId === id || (e.order as { gameId?: string } | undefined)?.gameId === id) && (kind === undefined || e.kind === kind));
}

/**
 * A quoted spread game, a cent filled against Flow A's home quote, then scored 104 to 97 or voided `past` after its
 * start, or released by a stranger `past` after its day-30 clock; the maker's lines for it after the end, and what the
 * cent took from Flow A's coin and from the taker's. `afterEnd` counts the maker's signatures for the game after the end,
 * and its posts for the game as they arrived at the courier then.
 */
async function endedAfterACent(kind: number | typeof RELEASE, past: bigint): Promise<{ game: { gameId: bigint }; after: EventLine[]; took: Coins; afterEnd: { signed: number; posts: number } }> {
  const game = await mr.tiedGame({ odds: { moneyline: null, total: null }, dateIn: 20n * MINUTE });
  await maker.pass();
  expect(linesFor(game.gameId, 'quoteSigned')).toHaveLength(2);
  const before = await coins();
  const fill = await mr.takeFinal({ gameId: game.gameId, scorer: mr.rig.addresses.spread, lineTicks: -35, positionType: 1, oddsTick: CROSS_204, risk: CENT });
  expect(fill.state).toBe('confirmed');
  const filled = await coins();
  await maker.pass();
  if (kind === RELEASE) {
    await mr.rig.increaseTime(game.date + DAY_30_CLOCK - (await mr.rig.time()) + past);
    await mr.rig.write(mr.rig.accounts.stranger, mr.rig.addresses.games, mr.rig.abis.OspexGames as Abi, 'release', [game.gameId]);
  } else {
    await mr.rig.increaseTime(game.start - (await mr.rig.time()) + past);
    const scored = kind === REPORT.score;
    await mr.rig.write(mr.rig.accounts.deployer, mr.rig.addresses.reporter, mr.rig.abis.MockReporter as Abi, 'send', [
      { gameId: game.gameId, kind, start: 0n, homeScore: scored ? 104 : 0, awayScore: scored ? 97 : 0, readings: scored ? SCORE_READINGS : SILENT_READINGS, payout: mr.rig.accounts.creator.address },
    ]);
  }
  const at = mr.events(maker).length;
  const signedAt = linesFor(game.gameId, 'quoteSigned').length;
  const arrivedAt = mr.courier.arrived.length;
  await maker.pass();
  await maker.pass();
  return { game, after: mr.events(maker).slice(at).filter((e) => e.gameId === game.gameId.toString()), took: { maker: before.maker - filled.maker, taker: before.taker - filled.taker }, afterEnd: { signed: linesFor(game.gameId, 'quoteSigned').length - signedAt, posts: postsArrived(mr, arrivedAt, { gameId: game.gameId }) } };
}

/** A second reporter: the rig's reporter's code at a new address, approved through the timelock. */
async function secondReporter(): Promise<Address> {
  const code = (await mr.rig.rpc('eth_getCode', [mr.rig.addresses.reporter, 'latest'])) as Hex;
  const second: Address = '0x00000000000000000000000000000000000d0e5e';
  await mr.rig.setCode(second, code);
  const data = encodeFunctionData({ abi: mr.rig.abis.OspexGames as Abi, functionName: 'approveReporter', args: [second, 1, keccak256(code)] });
  const salt = keccak256(`0x${Buffer.from('mm-tie-second-reporter').toString('hex')}`);
  const zero: Hex = `0x${'0'.repeat(64)}`;
  const timelockAbi = mr.rig.abis.TimelockController as Abi;
  await mr.rig.write(mr.rig.accounts.timelockKey, mr.rig.addresses.timelock, timelockAbi, 'schedule', [mr.rig.addresses.games, 0n, data, zero, salt, 60n]);
  await mr.rig.increaseTime(60n);
  await mr.rig.mine(1);
  await mr.rig.write(mr.rig.accounts.stranger, mr.rig.addresses.timelock, timelockAbi, 'execute', [mr.rig.addresses.games, 0n, data, zero, salt]);
  return second;
}

/** Flow A's coin and the taker's. */
interface Coins {
  maker: bigint;
  taker: bigint;
}

async function coins(): Promise<Coins> {
  const of = (who: Address): Promise<bigint> => mr.rig.read<bigint>(mr.rig.addresses.coin, mr.rig.abis.TestCoin as Abi, 'balanceOf', [who]);
  return { maker: await of(mr.account), taker: await of(mr.rig.accounts.taker.address) };
}

/** A game's spread market at the helper's line settled, and each side's position claimed for its account by a stranger's hand. */
async function settleAndClaim(gameId: bigint): Promise<void> {
  const marketId = await mr.rig.read<bigint>(mr.rig.addresses.markets, mr.rig.abis.OspexMarkets as Abi, 'getMarketId', [gameId, mr.rig.addresses.spread, -35]);
  await mr.rig.write(mr.rig.accounts.stranger, mr.rig.addresses.markets, mr.rig.abis.OspexMarkets as Abi, 'settleMarket', [marketId]);
  await mr.rig.write(mr.rig.accounts.stranger, mr.rig.addresses.positions, mr.rig.abis.OspexPositions as Abi, 'claimPositionFor', [marketId, mr.account, 0]);
  await mr.rig.write(mr.rig.accounts.stranger, mr.rig.addresses.positions, mr.rig.abis.OspexPositions as Abi, 'claimPositionFor', [marketId, mr.rig.accounts.taker.address, 1]);
}

const SIX: Array<[string, number, number, number]> = [
  ['moneyline', 0, 0, 157],
  ['moneyline', 0, 1, 290],
  ['spread', -35, 0, 204],
  ['spread', -35, 1, 204],
  ['total', 2245, 0, 199],
  ['total', 2245, 1, 208],
];

/** A row and its identity, for fixtures that build the chain's side apart. */
async function row(o: { home?: string; away?: string; seat2?: string | null; dateIn?: bigint } = {}): Promise<{ key: string; home: string; away: string; date: bigint; hints: Array<{ seat: number; id: string }> }> {
  const n = ++made;
  const key = `t-${n}`;
  const home = o.home ?? `Tie Home ${n}`;
  const away = o.away ?? `Tie Away ${n}`;
  const date = (await mr.rig.time()) + (o.dateIn ?? DAY);
  const seat2 = o.seat2 ?? null;
  await mr.makeRow({ key, home, away, date, seat2 });
  return { key, home, away, date, hints: [...(seat2 === null ? [] : [{ seat: 2, id: seat2 }]), { seat: 3, id: key }] };
}

describe('the games it quotes', () => {
  it('control: a tied game with all three numbers gets its six quotes', async () => {
    const game = await mr.tiedGame();
    const arrivedBefore = mr.courier.arrived.length;
    await maker.pass();
    expect(await quotesOf(game.gameId)).toEqual(SIX);
    expect(linesFor(game.gameId, 'gameTied')).toHaveLength(1);
    expect(linesFor(game.gameId, 'quoteSigned').length).toBeGreaterThan(0);
    expect(postsArrived(mr, arrivedBefore, { gameId: game.gameId })).toBeGreaterThan(0);
    const byMarket = [mr.rig.addresses.spread, mr.rig.addresses.moneyline].map((s) => signedAndPostedOn(arrivedBefore, game.gameId, s));
    expect(byMarket.map((n) => [n.signed > 0, n.posts > 0])).toEqual([
      [true, true],
      [true, true],
    ]);
  });

  it('a game not verified: no quote, no post, and one record of the chain as read, with no row read for it', async () => {
    const r = await row();
    const arrivedBefore = mr.courier.arrived.length;
    const gameId = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: null });
    await maker.pass();
    await maker.pass();
    expect(await quotesOf(gameId)).toEqual([]);
    expect(postsFor(gameId)).toBe(0);
    const refused = linesFor(gameId, 'gameRefused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ refusal: 'NOT_VERIFIED', chain: { home: r.home, away: r.away, date: r.date.toString(), start: '0', hints: r.hints }, feed: null });
    expect({ signed: linesFor(gameId, 'quoteSigned').length, posts: postsArrived(mr, arrivedBefore, { gameId }) }).toEqual({ signed: 0, posts: 0 });
  });

  it("a stranger's game with home and away swapped: no quote, no post, one record with both sides' names as read", async () => {
    const r = await row();
    const arrivedBefore = mr.courier.arrived.length;
    const stranger = mr.rig.accounts.stranger;
    await mr.rig.write(mr.rig.accounts.deployer, mr.rig.addresses.coin, mr.rig.abis.TestCoin as Abi, 'mint', [stranger.address, STRANGER_PURSE]);
    await mr.rig.write(stranger, mr.rig.addresses.coin, mr.rig.abis.TestCoin as Abi, 'approve', [mr.rig.addresses.games, STRANGER_PURSE]);
    const gameId = await mr.makeGame({ creator: stranger, home: r.away, away: r.home, date: r.date, hints: r.hints, start: r.date - 600n });
    await maker.pass();
    expect(await quotesOf(gameId)).toEqual([]);
    expect(postsFor(gameId)).toBe(0);
    const refused = linesFor(gameId, 'gameRefused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ refusal: 'NAMES_DIFFER', chain: { home: r.away, away: r.home }, feed: { home: r.home, away: r.away } });
    expect({ signed: linesFor(gameId, 'quoteSigned').length, posts: postsArrived(mr, arrivedBefore, { gameId }) }).toEqual({ signed: 0, posts: 0 });
  });

  it("near-copies with lower ids, one dated a minute off the row and one with an extra hint: neither quoted, each recorded; the creator's game quoted", async () => {
    const r = await row({ seat2: 'seat-two-id' });
    const arrivedBefore = mr.courier.arrived.length;
    const minuteOff = await mr.makeGame({ home: r.home, away: r.away, date: r.date + MINUTE, hints: r.hints, start: r.date - 600n });
    const extraHint = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: [...r.hints, { seat: 1, id: '424242' }], start: r.date - 600n });
    const real = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: r.date - 600n });
    expect(minuteOff < real && extraHint < real).toBe(true);
    await maker.pass();
    expect(await quotesOf(minuteOff)).toEqual([]);
    expect(await quotesOf(extraHint)).toEqual([]);
    expect(postsFor(minuteOff) + postsFor(extraHint)).toBe(0);
    expect(linesFor(minuteOff, 'gameRefused')).toMatchObject([{ refusal: 'DATE_DIFFERS', chain: { date: (r.date + MINUTE).toString() }, feed: { home: r.home } }]);
    expect(linesFor(extraHint, 'gameRefused')).toMatchObject([{ refusal: 'HINTS_DIFFER', feed: { feedIds: { seat2: 'seat-two-id', seat3: r.key } } }]);
    expect(await quotesOf(real)).toEqual(SIX);
    expect([minuteOff, extraHint].map((g) => ({ signed: linesFor(g, 'quoteSigned').length, posts: postsArrived(mr, arrivedBefore, { gameId: g }) }))).toEqual([
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
    ]);
    expect(postsArrived(mr, arrivedBefore, { gameId: real })).toBeGreaterThan(0);
  });

  it('two exact copies for one row: the lower id gets its six quotes; the other none, and a record', async () => {
    const r = await row();
    const arrivedBefore = mr.courier.arrived.length;
    const lower = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: r.date - 600n });
    const higher = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: r.date - 600n });
    await maker.pass();
    expect(await quotesOf(lower)).toEqual(SIX);
    expect(await quotesOf(higher)).toEqual([]);
    expect(postsFor(higher)).toBe(0);
    expect(linesFor(higher, 'gameRefused')).toMatchObject([{ refusal: 'NOT_THE_LOWEST_COPY' }]);
    expect({ signed: linesFor(higher, 'quoteSigned').length, posts: postsArrived(mr, arrivedBefore, { gameId: higher }) }).toEqual({ signed: 0, posts: 0 });
    expect(postsArrived(mr, arrivedBefore, { gameId: lower })).toBeGreaterThan(0);
  });

  it("the start band alone: the date and hints the row's, the row's time two hours after the written start: no quote while out of the band, and a record", async () => {
    const r = await row();
    const arrivedBefore = mr.courier.arrived.length;
    const gameId = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: r.date - 7_200n });
    await maker.pass();
    expect(await quotesOf(gameId)).toEqual([]);
    expect(postsFor(gameId)).toBe(0);
    expect(linesFor(gameId, 'gameRefused')).toMatchObject([{ refusal: 'START_OUT_OF_BAND', chain: { start: (r.date - 7_200n).toString(), date: r.date.toString() } }]);
    expect({ signed: linesFor(gameId, 'quoteSigned').length, posts: postsArrived(mr, arrivedBefore, { gameId }) }).toEqual({ signed: 0, posts: 0 });
  });

  it('a feed that never had a spread: no spread quote; the moneyline and the total quoted', async () => {
    const game = await mr.tiedGame({ odds: { spread: null } });
    const arrivedBefore = mr.courier.arrived.length;
    await maker.pass();
    expect(await quotesOf(game.gameId)).toEqual(SIX.filter((q) => q[0] !== 'spread'));
    expect(signedAndPostedOn(arrivedBefore, game.gameId, mr.rig.addresses.spread)).toEqual({ signed: 0, posts: 0 });
    expect(postsArrived(mr, arrivedBefore, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it("one side's price null, or between −100 and +100: that market not quoted and recorded raw; the game's other markets quoted", async () => {
    const base = { market: 'moneyline' as const, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' };
    const arrivedBefore = mr.courier.arrived.length;
    const fifty = await mr.tiedGame({ odds: { moneyline: { ...base, homeOddsAmerican: 50, awayOddsAmerican: -120 } } });
    const none = await mr.tiedGame({ odds: { moneyline: { ...base, homeOddsAmerican: -150, awayOddsAmerican: null } } });
    await maker.pass();
    expect(await quotesOf(fifty.gameId)).toEqual(SIX.filter((q) => q[0] !== 'moneyline'));
    expect(await quotesOf(none.gameId)).toEqual(SIX.filter((q) => q[0] !== 'moneyline'));
    const raw = (g: bigint) => linesFor(g, 'priceRefused').filter((e) => e.market === 'moneyline');
    console.log(`# the refusals: ${JSON.stringify([...raw(fifty.gameId), ...raw(none.gameId)].map((e) => [e.side, e.reason, e.served]))}`);
    expect(raw(fifty.gameId).length).toBeGreaterThan(0);
    expect(raw(fifty.gameId)[0]?.served).toMatchObject({ homeOddsAmerican: 50, awayOddsAmerican: -120 });
    expect(raw(none.gameId).length).toBeGreaterThan(0);
    expect(raw(none.gameId)[0]?.served).toMatchObject({ homeOddsAmerican: -150, awayOddsAmerican: null });
    expect([fifty, none].map((g) => signedAndPostedOn(arrivedBefore, g.gameId, mr.rig.addresses.moneyline))).toEqual([
      { signed: 0, posts: 0 },
      { signed: 0, posts: 0 },
    ]);
    expect([fifty, none].map((g) => postsArrived(mr, arrivedBefore, { gameId: g.gameId }) > 0)).toEqual([true, true]);
  });

  it('control: a number read earlier and not read since is quoted at, with its read time, the board’s fetch of it and its age since that fetch in the record', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const fetchedAt = new Date().toISOString();
    Object.assign(mr.feed.odds.get(game.key)?.spread ?? {}, { pollCapturedAt: fetchedAt });
    await maker.pass();
    const first = linesFor(game.gameId, 'quoteSigned');
    expect(first).toHaveLength(2);
    const readAt = first[0]?.numberReadAt;
    mr.feed.down.add(game.key);
    const downAt = mr.events(maker).length;
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const expiry = BigInt((await mr.book(game.gameId))[0]?.expiry ?? '0');
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 1n);
    await mr.rig.mine(1);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    const again = linesFor(game.gameId, 'quoteSigned').slice(2);
    console.log(`# the stale number's lines: ${JSON.stringify(mr.events(maker).slice(downAt).map((e) => [e.kind, e.reason ?? e.refusal ?? e.hold ?? e.status ?? null, e.key ?? e.hash ?? e.orderHash ?? null]))}`);
    expect(again).toHaveLength(2);
    expect(again.map((e) => [e.numberReadAt, e.numberFetchedAt])).toEqual([[readAt, fetchedAt], [readAt, fetchedAt]]);
    expect(Math.min(...again.map((e) => Number(e.numberAgeSeconds)))).toBeGreaterThanOrEqual(3);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([
      [-35, 0, 204],
      [-35, 1, 204],
    ]);
  });

  it('the earliest start: H 7:25, the written start 8:00, the row’s second time 7:30: the re-sign expires at 7:30, and nothing is signed at or after 7:30', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null }, dateIn: 45n * MINUTE, startBefore: 0n, matchTime: (date) => date - 30n * MINUTE });
    const matchTime = game.date - 30n * MINUTE;
    const arrivedOpen = mr.courier.arrived.length;
    await maker.pass();
    const first = linesFor(game.gameId, 'quoteSigned');
    expect(first).toHaveLength(2);
    const firstExpiry = BigInt((first[0]?.order as { expiry: string }).expiry);
    expect(firstExpiry).toBeLessThan(matchTime);
    await mr.rig.increaseTime(firstExpiry - 1n - (await mr.rig.time()));
    await mr.rig.mine(1);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    const resigned = linesFor(game.gameId, 'quoteSigned').slice(2);
    expect(resigned).toHaveLength(2);
    for (const e of resigned) expect((e.order as { expiry: string }).expiry).toBe(matchTime.toString());
    const arrivedAtMatch = mr.courier.arrived.length;
    await mr.rig.increaseTime(matchTime - (await mr.rig.time()));
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    expect(linesFor(game.gameId, 'quoteSigned')).toHaveLength(4);
    expect(await quotesOf(game.gameId)).toEqual([]);
    expect(postsArrived(mr, arrivedAtMatch, { gameId: game.gameId })).toBe(0);
    expect(postsArrived(mr, arrivedOpen, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it('a game scored after its quotes, one cent filled: nothing new signed, no quote on the book, and the end recorded once, the fill at the outcome', async () => {
    const { game, after, afterEnd } = await endedAfterACent(REPORT.score, MINUTE);
    console.log(`# after the score: ${JSON.stringify(after.map((e) => e.kind))}`);
    expect(after.filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(await quotesOf(game.gameId)).toEqual([]);
    const ended = after.filter((e) => e.kind === 'gameEnded');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: GAME_STATUS.scored, fills: [expect.objectContaining({ lineTicks: -35, positionType: 0, outcome: OUTCOME.home })] });
    expect(afterEnd).toEqual({ signed: 0, posts: 0 });
  });

  it('a game voided after its quotes, one cent filled: nothing new signed, no quote on the book, and the end recorded once, the fill at Void with a net of 0', async () => {
    const { game, after, afterEnd } = await endedAfterACent(REPORT.void, DAY + MINUTE);
    console.log(`# after the void: ${JSON.stringify(after.map((e) => e.kind))}`);
    expect(after.filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(await quotesOf(game.gameId)).toEqual([]);
    const ended = after.filter((e) => e.kind === 'gameEnded');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: GAME_STATUS.voided, fills: [expect.objectContaining({ lineTicks: -35, positionType: 0, outcome: OUTCOME.void, net: '0' })] });
    expect(afterEnd).toEqual({ signed: 0, posts: 0 });
  });

  it('a game released after its quotes, one cent filled: nothing new signed, no quote on the book, and the end recorded once, the fill at Void with a net of 0', async () => {
    const { game, after, afterEnd } = await endedAfterACent(RELEASE, MINUTE);
    console.log(`# after the release: ${JSON.stringify(after.map((e) => e.kind))}; the end: ${JSON.stringify(after.filter((e) => e.kind === 'gameEnded'))}`);
    expect(after.filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(await quotesOf(game.gameId)).toEqual([]);
    const ended = after.filter((e) => e.kind === 'gameEnded');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: GAME_STATUS.released, fills: [expect.objectContaining({ lineTicks: -35, positionType: 0, outcome: OUTCOME.void, net: '0' })] });
    expect(afterEnd).toEqual({ signed: 0, posts: 0 });
  });

  it('a cent filled against Flow A’s home quote: Flow A’s coin falls 9,600 and the taker’s 9,984, as the fill line holds them, and the line names the quote, whose own line holds the fair chance and the feed reading; the game voided, the market settled and both positions claimed by hand: each coin back where it was before the cent, as the record’s Void and net of 0 say', async () => {
    const { game, after, took } = await endedAfterACent(REPORT.void, DAY + MINUTE);
    const fill = linesFor(game.gameId, 'fill');
    const signed = linesFor(game.gameId, 'quoteSigned').find((e) => (e.order as { positionType: number }).positionType === 0);
    const ended = after.filter((e) => e.kind === 'gameEnded');
    const settled = await coins();
    await settleAndClaim(game.gameId);
    const claimed = await coins();
    console.log(`# the cent took ${JSON.stringify(took, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}; the fill line ${JSON.stringify(fill)}; the quote's fair ${JSON.stringify(signed?.fair)}, served ${JSON.stringify(signed?.served)}; the claims gave ${claimed.maker - settled.maker} and ${claimed.taker - settled.taker}`);
    expect(took).toEqual(CENT_TOOK);
    expect(fill).toHaveLength(1);
    expect(fill[0]).toMatchObject({ orderHash: signed?.orderHash, positionType: 0, makerRisk: CENT_TOOK.maker.toString(), takerRisk: CENT_TOOK.taker.toString() });
    expect(signed?.fair).toMatchObject({ n: expect.any(String), d: expect.any(String) });
    expect(signed?.served).toBeDefined();
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: GAME_STATUS.voided, fills: [expect.objectContaining({ outcome: OUTCOME.void, result: 'void', net: '0' })] });
    expect({ maker: claimed.maker - settled.maker, taker: claimed.taker - settled.taker }).toEqual(CENT_TOOK);
  });

  it("a game whose reporters are not the courier's published list: no quote, no post, and one record naming its reporters", async () => {
    const reporter = mr.rig.addresses.reporter;
    const second = await secondReporter();
    const arrivedBefore = mr.courier.arrived.length;
    const game = await mr.tiedGame();
    await maker.pass();
    expect(await quotesOf(game.gameId)).toEqual([]);
    expect(postsFor(game.gameId)).toBe(0);
    const refused = linesFor(game.gameId, 'gameRefused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ refusal: 'REPORTERS_NOT_PUBLISHED' });
    expect((refused[0]?.chain as { reporters: string[] }).reporters.map((a) => a.toLowerCase())).toEqual([reporter.toLowerCase(), second]);
    expect({ signed: linesFor(game.gameId, 'quoteSigned').length, posts: postsArrived(mr, arrivedBefore, { gameId: game.gameId }) }).toEqual({ signed: 0, posts: 0 });
  });
});

/** Flow A's signatures on one market of a game, by its scorer, and its posts there among the courier's arrivals from the one numbered `from` on. */
function signedAndPostedOn(from: number, gameId: bigint, scorer: Address): { signed: number; posts: number } {
  const on = (order: unknown): boolean => String((order as { scorer?: unknown } | null | undefined)?.scorer).toLowerCase() === scorer.toLowerCase();
  return {
    signed: linesFor(gameId, 'quoteSigned').filter((e) => on(e.order)).length,
    posts: postsArrived(mr, from, { gameId, scorer }),
  };
}
