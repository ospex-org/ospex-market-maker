// It never quotes a game without a written start, a game with a result, a game it cannot tie, or a market it has
// never had a number for. Each fixture is made here, by hand, on the chain and in the fake feed: the identities are
// written out in the test, never taken from the maker's own mapping. The order of the cases matters in one place:
// the reporter case approves a second reporter, so every game made after it has two, and it runs last.

import { encodeFunctionData, keccak256, type Abi, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GAME_STATUS } from '../../src/chain/abi.js';
import { OUTCOME } from '../../src/loop/settle.js';
import { CENT, openReleased, ownOn, startMakerRig, type EventLine, type MakerOnRig, type MakerRig } from './maker.js';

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
 * start, or released by a stranger `past` after its day-30 clock; the maker's lines for it after the end.
 */
async function endedAfterACent(kind: number | typeof RELEASE, past: bigint): Promise<{ game: { gameId: bigint }; after: EventLine[] }> {
  const game = await mr.tiedGame({ odds: { moneyline: null, total: null }, dateIn: 20n * MINUTE });
  await maker.pass();
  expect(linesFor(game.gameId, 'quoteSigned')).toHaveLength(2);
  const fill = await mr.takeFinal({ gameId: game.gameId, scorer: mr.rig.addresses.spread, lineTicks: -35, positionType: 1, oddsTick: CROSS_204, risk: CENT });
  expect(fill.state).toBe('confirmed');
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
  await maker.pass();
  await maker.pass();
  return { game, after: mr.events(maker).slice(at).filter((e) => e.gameId === game.gameId.toString()) };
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
    await maker.pass();
    expect(await quotesOf(game.gameId)).toEqual(SIX);
    expect(linesFor(game.gameId, 'gameTied')).toHaveLength(1);
  });

  it('a game not verified: no quote, no post, and one record of the chain as read, with no row read for it', async () => {
    const r = await row();
    const gameId = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: null });
    await maker.pass();
    await maker.pass();
    expect(await quotesOf(gameId)).toEqual([]);
    expect(postsFor(gameId)).toBe(0);
    const refused = linesFor(gameId, 'gameRefused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ refusal: 'NOT_VERIFIED', chain: { home: r.home, away: r.away, date: r.date.toString(), start: '0', hints: r.hints }, feed: null });
  });

  it("a stranger's game with home and away swapped: no quote, no post, one record with both sides' names as read", async () => {
    const r = await row();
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
  });

  it("near-copies with lower ids, one dated a minute off the row and one with an extra hint: neither quoted, each recorded; the creator's game quoted", async () => {
    const r = await row({ seat2: 'seat-two-id' });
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
  });

  it('two exact copies for one row: the lower id gets its six quotes; the other none, and a record', async () => {
    const r = await row();
    const lower = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: r.date - 600n });
    const higher = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: r.date - 600n });
    await maker.pass();
    expect(await quotesOf(lower)).toEqual(SIX);
    expect(await quotesOf(higher)).toEqual([]);
    expect(postsFor(higher)).toBe(0);
    expect(linesFor(higher, 'gameRefused')).toMatchObject([{ refusal: 'NOT_THE_LOWEST_COPY' }]);
  });

  it("the start band alone: the date and hints the row's, the row's time two hours after the written start: no quote while out of the band, and a record", async () => {
    const r = await row();
    const gameId = await mr.makeGame({ home: r.home, away: r.away, date: r.date, hints: r.hints, start: r.date - 7_200n });
    await maker.pass();
    expect(await quotesOf(gameId)).toEqual([]);
    expect(postsFor(gameId)).toBe(0);
    expect(linesFor(gameId, 'gameRefused')).toMatchObject([{ refusal: 'START_OUT_OF_BAND', chain: { start: (r.date - 7_200n).toString(), date: r.date.toString() } }]);
  });

  it('a feed that never had a spread: no spread quote; the moneyline and the total quoted', async () => {
    const game = await mr.tiedGame({ odds: { spread: null } });
    await maker.pass();
    expect(await quotesOf(game.gameId)).toEqual(SIX.filter((q) => q[0] !== 'spread'));
  });

  it("one side's price null, or between −100 and +100: that market not quoted and recorded raw; the game's other markets quoted", async () => {
    const base = { market: 'moneyline' as const, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' };
    const fifty = await mr.tiedGame({ odds: { moneyline: { ...base, homeOddsAmerican: 50, awayOddsAmerican: -120 } } });
    const none = await mr.tiedGame({ odds: { moneyline: { ...base, homeOddsAmerican: -150, awayOddsAmerican: null as unknown as number } } });
    await maker.pass();
    expect(await quotesOf(fifty.gameId)).toEqual(SIX.filter((q) => q[0] !== 'moneyline'));
    expect(await quotesOf(none.gameId)).toEqual(SIX.filter((q) => q[0] !== 'moneyline'));
    const raw = (g: bigint) => linesFor(g, 'priceRefused').filter((e) => e.market === 'moneyline');
    console.log(`# the refusals: ${JSON.stringify([...raw(fifty.gameId), ...raw(none.gameId)].map((e) => [e.side, e.reason, e.served]))}`);
    expect(raw(fifty.gameId).length).toBeGreaterThan(0);
    expect(raw(fifty.gameId)[0]?.served).toMatchObject({ homeOddsAmerican: 50, awayOddsAmerican: -120 });
    expect(raw(none.gameId).length).toBeGreaterThan(0);
    expect(raw(none.gameId)[0]?.served).toMatchObject({ homeOddsAmerican: -150, awayOddsAmerican: null });
  });

  it('control: a number read earlier and not read since is quoted at, with its read time and age in the record', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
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
    for (const e of again) {
      expect(e.numberReadAt).toBe(readAt);
      expect(Number(e.numberAgeSeconds)).toBeGreaterThanOrEqual(3);
    }
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toEqual([
      [-35, 0, 204],
      [-35, 1, 204],
    ]);
  });

  it('the earliest start: H 7:25, the written start 8:00, the row’s second time 7:30: the re-sign expires at 7:30, and nothing is signed at or after 7:30', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null }, dateIn: 45n * MINUTE, startBefore: 0n, matchTime: (date) => date - 30n * MINUTE });
    const matchTime = game.date - 30n * MINUTE;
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
    await mr.rig.increaseTime(matchTime - (await mr.rig.time()));
    await mr.rig.mine(1);
    await maker.pass();
    await maker.pass();
    expect(linesFor(game.gameId, 'quoteSigned')).toHaveLength(4);
    expect(await quotesOf(game.gameId)).toEqual([]);
  });

  it('a game scored after its quotes, one cent filled: nothing new signed, no quote on the book, and the end recorded once, the fill at the outcome', async () => {
    const { game, after } = await endedAfterACent(REPORT.score, MINUTE);
    console.log(`# after the score: ${JSON.stringify(after.map((e) => e.kind))}`);
    expect(after.filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(await quotesOf(game.gameId)).toEqual([]);
    const ended = after.filter((e) => e.kind === 'gameEnded');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: GAME_STATUS.scored, fills: [expect.objectContaining({ lineTicks: -35, positionType: 0, outcome: OUTCOME.home })] });
  });

  it('a game voided after its quotes, one cent filled: nothing new signed, no quote on the book, and the end recorded once, the fill at Void with a net of 0', async () => {
    const { game, after } = await endedAfterACent(REPORT.void, DAY + MINUTE);
    console.log(`# after the void: ${JSON.stringify(after.map((e) => e.kind))}`);
    expect(after.filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(await quotesOf(game.gameId)).toEqual([]);
    const ended = after.filter((e) => e.kind === 'gameEnded');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: GAME_STATUS.voided, fills: [expect.objectContaining({ lineTicks: -35, positionType: 0, outcome: OUTCOME.void, net: '0' })] });
  });

  it('a game released after its quotes, one cent filled: nothing new signed, no quote on the book, and the end recorded once, the fill at Void with a net of 0', async () => {
    const { game, after } = await endedAfterACent(RELEASE, MINUTE);
    console.log(`# after the release: ${JSON.stringify(after.map((e) => e.kind))}; the end: ${JSON.stringify(after.filter((e) => e.kind === 'gameEnded'))}`);
    expect(after.filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(await quotesOf(game.gameId)).toEqual([]);
    const ended = after.filter((e) => e.kind === 'gameEnded');
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ status: GAME_STATUS.released, fills: [expect.objectContaining({ lineTicks: -35, positionType: 0, outcome: OUTCOME.void, net: '0' })] });
  });

  it("a game whose reporters are not the courier's published list: no quote, no post, and one record naming its reporters", async () => {
    // A second reporter: the rig's reporter's code at a new address, approved through the timelock.
    const reporter = mr.rig.addresses.reporter;
    const code = (await mr.rig.rpc('eth_getCode', [reporter, 'latest'])) as Hex;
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
    const game = await mr.tiedGame();
    await maker.pass();
    expect(await quotesOf(game.gameId)).toEqual([]);
    expect(postsFor(game.gameId)).toBe(0);
    const refused = linesFor(game.gameId, 'gameRefused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ refusal: 'REPORTERS_NOT_PUBLISHED' });
    expect((refused[0]?.chain as { reporters: string[] }).reporters.map((a) => a.toLowerCase())).toEqual([reporter.toLowerCase(), second]);
  });
});
