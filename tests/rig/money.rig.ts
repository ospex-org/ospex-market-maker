// It never knowingly signs a quote its balance cannot pay. Each case has a rig of its own, the maker's wallet and
// approval set by the test with the coin's own transfer and approve. The expected needs are worked by hand from the
// positions contract: it holds an account's worst loss on a market, the larger of (side B's risk − side A's profit)
// and (side A's risk − side B's profit), and pulls only what that exceeds what it already holds. So two quotes of
// 100,000 on one market need 100,000, and a fill on one side lowers the other side's need.

import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pad, parseUnits, toEventSelector, type Abi, type Address, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CENT, openReleased, ownOn, postsArrived, startMakerRig, type EventLine, type MakerOnRig, type MakerRig } from './maker.js';

/** Crossing 204: 196. Crossing 157: 275. */
const CROSS_204 = 196;
const CROSS_157 = 275;
const RESERVE = 50_000n;
/** The rig's game creation fee. */
const CREATION_FEE = 1_000_000n;
const SKIPPED = toEventSelector('OrderSkipped(bytes32,address,bytes32,uint8)');
/** What the test takes from Flow A's coin in place of a night's fees: enough to put it under the need and the reserve. */
const NIGHT_FEES = 1_000n;
/** A second game's spread and total, a dime a side, netted: what it adds to the need. */
const SECOND_NEED = 200_000n;
/** A report command of the test's own: it writes the kind and the line it is given to the file named, one JSON list a line. */
const RECORD_REPORT = "require('node:fs').appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)) + '\\n')";

let mr: MakerRig;

beforeEach(async () => {
  mr = await startMakerRig('mm_money', { hooked: true });
});
afterEach(async () => {
  await mr?.close();
});

const coin = (): { to: Address; abi: Abi } => ({ to: mr.rig.addresses.coin, abi: mr.rig.abis.TestCoin as Abi });

async function balanceOf(who: Address): Promise<bigint> {
  return mr.rig.read<bigint>(coin().to, coin().abi, 'balanceOf', [who]);
}

/** The maker's wallet set to exactly `target`, the rest sent to the rig's stranger. */
async function setWallet(target: bigint): Promise<void> {
  const have = await balanceOf(mr.account);
  if (have < target) throw new Error(`the maker holds ${have}, under ${target}`);
  if (have > target) await mr.rig.write(mr.rig.accounts.maker, coin().to, coin().abi, 'transfer', [mr.rig.accounts.stranger.address, have - target]);
  expect(await balanceOf(mr.account)).toBe(target);
}

async function setApproval(amount: bigint): Promise<void> {
  await mr.rig.write(mr.rig.accounts.maker, coin().to, coin().abi, 'approve', [mr.rig.addresses.positions, amount]);
}

/** The report command's lines, each the kind and the line it was given, from the test's file; none before its first. */
function readReports(file: string): string[][] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as string[]);
}

function held(maker: MakerOnRig, hold: string): EventLine[] {
  return mr.events(maker).filter((e) => e.kind === 'held' && e.hold === hold && e.state === 'held');
}

/** What is left of Flow A's quote on a game's spread side, from the book. */
async function remaining(gameId: bigint, side: 0 | 1): Promise<bigint> {
  return BigInt((await mr.book(gameId)).find((q) => q.positionType === side && q.account.toLowerCase() === mr.account.toLowerCase())?.remaining ?? '0');
}

/** One cent bet against Flow A's quote on `side`, at most `lots` of it; the bettor takes the other side at 196. Flow A's coin after it goes to `lowest`. */
async function cross(lowest: bigint[], gameId: bigint, side: 0 | 1, lots = 96n): Promise<void> {
  const risk = ((lots * 104n + 99n) / 100n) * 100n;
  const r = await mr.takeFinal({ gameId, scorer: mr.rig.addresses.spread, lineTicks: -35, positionType: side === 0 ? 1 : 0, oddsTick: CROSS_204, risk: risk > CENT ? CENT : risk });
  expect(r.state).toBe('confirmed');
  lowest.push(await balanceOf(mr.account));
}

/** Flow A's quote on `side` filled whole, a cent at a time. */
async function whole(lowest: bigint[], gameId: bigint, side: 0 | 1): Promise<void> {
  while ((await remaining(gameId, side)) > 0n) await cross(lowest, gameId, side);
}

/**
 * The first order, the worst for the balance: every home side whole, then every away side. At the third home side
 * the contract holds the three lines' whole need, 300,000, and the wallet holds the reserve exactly.
 */
async function worstFirst(lowest: bigint[], gameIds: readonly bigint[]): Promise<void> {
  for (const g of gameIds) await whole(lowest, g, 0);
  expect(await balanceOf(mr.account)).toBe(RESERVE);
  for (const g of gameIds) await whole(lowest, g, 1);
}

/** The second order: the sides in turn, a cent each, until both are whole. */
async function inTurn(lowest: bigint[], gameId: bigint): Promise<void> {
  while ((await remaining(gameId, 0)) > 0n || (await remaining(gameId, 1)) > 0n) {
    if ((await remaining(gameId, 0)) > 0n) await cross(lowest, gameId, 0);
    if ((await remaining(gameId, 1)) > 0n) await cross(lowest, gameId, 1);
  }
}

/** The third: half the home side (a pull), the away side whole (pay-backs, then positive pulls), the home side's rest. */
async function halfThenWhole(lowest: bigint[], gameId: bigint): Promise<void> {
  for (let i = 0; i < 5; i++) await cross(lowest, gameId, 0);
  await cross(lowest, gameId, 0, 20n);
  expect(await mr.position(gameId, mr.rig.addresses.spread, -35, 0)).toEqual({ risk: 50_000n, profit: 52_000n });
  await whole(lowest, gameId, 1);
  await whole(lowest, gameId, 0);
}

describe('the balance and the approval', () => {
  it('the wallet holding exactly the netted need and the reserve: every quote posted; one unit less: the second line is not signed, and the balance hold is recorded', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null } });
    await setWallet(200_000n + RESERVE);
    const beforeOpen = mr.courier.arrived.length;
    const maker = await openReleased(mr, { reserve: '0.05' });
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toHaveLength(2);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.total)).toHaveLength(2);
    expect(held(maker, 'balance')).toEqual([]);

    const second = await mr.tiedGame({ odds: { moneyline: null } });
    const secondAt = mark(maker);
    await maker.pass();
    const book = await mr.book(second.gameId);
    expect(book).toEqual([]);
    expect(held(maker, 'balance').at(-1)).toMatchObject({ need: '300000', reserve: '50000', balance: '250000' });
    const onSecond = signedAndPosted(maker, secondAt, second.gameId);
    expect(onSecond).toEqual({ signed: 0, posts: 0 });
    const opened = signedAndPosted(maker, { lines: 0, arrived: beforeOpen }, game.gameId);
    expect(opened.signed).toBeGreaterThan(0);
    expect(opened.posts).toBeGreaterThan(0);
  });

  it("the coin taken under the need and the reserve while the quotes stand, as a night's fees would: the next game's line is not signed, the balance hold is recorded once and reported through the report command once, however many passes; the coin back: released, reported once, and the line quoted", async () => {
    const reports = join(mkdtempSync(join(tmpdir(), 'mm-money-reports-')), 'reports.txt');
    const game = await mr.tiedGame({ odds: { moneyline: null } });
    await setWallet(200_000n + RESERVE);
    const maker = await openReleased(mr, { reserve: '0.05', reportCommand: [process.execPath, '-e', RECORD_REPORT, reports] });
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toHaveLength(2);
    const atStart = readReports(reports);
    expect(atStart.map(([kind]) => kind)).toEqual(['held', 'resumed']);

    const second = await mr.tiedGame({ odds: { moneyline: null } });
    await setWallet(200_000n + RESERVE - NIGHT_FEES);
    const short = mark(maker);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    const whileHeld = readReports(reports).slice(atStart.length);
    const heldLines = held(maker, 'balance');
    expect(await mr.book(second.gameId)).toEqual([]);
    expect(ownOn(mr, await mr.book(game.gameId), mr.rig.addresses.spread)).toHaveLength(2);
    const whileShort = signedAndPosted(maker, short, second.gameId);

    await mr.rig.write(mr.rig.accounts.stranger, coin().to, coin().abi, 'transfer', [mr.account, SECOND_NEED + NIGHT_FEES]);
    await maker.pass();
    const reported = mr.events(maker).filter((e) => e.kind === 'reported').slice(atStart.length);
    const afterStart = readReports(reports).slice(atStart.length);
    console.log(`# the hold: ${JSON.stringify(heldLines)}; the report command's lines at the start ${JSON.stringify(atStart)}, while held ${JSON.stringify(whileHeld)}, at the end ${JSON.stringify(afterStart)}; reported ${JSON.stringify(reported)}`);
    expect(heldLines).toEqual([expect.objectContaining({ hold: 'balance', key: 'account', reserve: RESERVE.toString(), balance: (200_000n + RESERVE - NIGHT_FEES).toString() })]);
    expect(whileHeld).toEqual([['held', `balance: holding back quotes. The wallet has 0.249 USDC. Everything it wants out could take 0.4, and 0.05 is kept in reserve. Send 0.201 USDC or more to ${mr.account}. The held quotes go out by themselves.`]]);
    expect(afterStart).toEqual([
      ['held', `balance: holding back quotes. The wallet has 0.249 USDC. Everything it wants out could take 0.4, and 0.05 is kept in reserve. Send 0.201 USDC or more to ${mr.account}. The held quotes go out by themselves.`],
      ['released', 'balance: no longer holding back quotes. The wallet has 0.45 USDC.'],
    ]);
    expect(reported).toEqual([expect.objectContaining({ report: 'held', status: 0 }), expect.objectContaining({ report: 'released', status: 0 })]);
    expect(ownOn(mr, await mr.book(second.gameId), mr.rig.addresses.spread)).toHaveLength(2);
    expect(whileShort).toEqual({ signed: 0, posts: 0 });
    const released = signedAndPosted(maker, short, second.gameId);
    expect(released.signed).toBeGreaterThan(0);
    expect(released.posts).toBeGreaterThan(0);
  });

  it('one unit under the need: the first line is signed, the second is not, and the hold records the need, the reserve and the balance', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null } });
    await setWallet(200_000n + RESERVE - 1n);
    const beforeOpen = mr.courier.arrived.length;
    const maker = await openReleased(mr, { reserve: '0.05' });
    const book = await mr.book(game.gameId);
    const lines = [...new Set(book.map((q) => q.scorer))];
    console.log(`# one unit under: ${JSON.stringify(book.map((q) => [q.scorer, q.positionType]))}`);
    expect(book).toHaveLength(2);
    expect(lines).toHaveLength(1);
    expect(held(maker, 'balance').at(-1)).toMatchObject({ need: '200000', reserve: '50000', balance: '249999' });
    const opened: Mark = { lines: 0, arrived: beforeOpen };
    const denied = [mr.rig.addresses.spread, mr.rig.addresses.total].filter((s) => !lines.some((l) => l.toLowerCase() === s.toLowerCase()));
    expect(denied).toHaveLength(1);
    const onDenied = signedAndPosted(maker, opened, game.gameId, { scorer: denied[0] });
    expect(onDenied).toEqual({ signed: 0, posts: 0 });
    const onSigned = signedAndPosted(maker, opened, game.gameId, { scorer: lines[0] });
    expect(onSigned.signed).toBeGreaterThan(0);
    expect(onSigned.posts).toBeGreaterThan(0);
  });

  it('the netted rule: a dime of Bucks filled at 204 (risk 100,000, profit 104,000, 100,000 held), the wallet at 0, reserve 0: the Celtics quote of 100,000 is still signed', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const maker = await openReleased(mr);
    const spread = mr.rig.addresses.spread;
    for (let i = 0; i < 11; i++) expect((await mr.takeFinal({ gameId: game.gameId, scorer: spread, lineTicks: -35, positionType: 1, oddsTick: CROSS_204, risk: CENT })).state).toBe('confirmed');
    expect(await mr.position(game.gameId, spread, -35, 0)).toEqual({ risk: 100_000n, profit: 104_000n });
    await setWallet(0n);
    const before = mr.events(maker).length;
    const arrivedBefore = mr.courier.arrived.length;
    const expiry = BigInt((await mr.book(game.gameId)).find((q) => q.positionType === 1)?.expiry ?? '0');
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 1n);
    await maker.pass();
    await maker.pass();
    const signed = mr.events(maker).slice(before).filter((e) => e.kind === 'quoteSigned');
    expect(signed.map((e) => [(e.order as { positionType: number }).positionType, (e.order as { riskAmount: string }).riskAmount])).toEqual([[1, '100000']]);
    expect(ownOn(mr, await mr.book(game.gameId), spread)).toEqual([[-35, 1, 204]]);
    expect(postsArrived(mr, arrivedBefore, { gameId: game.gameId, side: 0 })).toBe(0);
    expect(postsArrived(mr, arrivedBefore, { gameId: game.gameId, side: 1 })).toBeGreaterThan(0);
  });

  it('the approval under the balance: the approval decides, every counted quote in full', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null } });
    await setApproval(150_000n);
    const beforeOpen = mr.courier.arrived.length;
    const maker = await openReleased(mr);
    const book = await mr.book(game.gameId);
    expect(book).toHaveLength(1);
    expect(held(maker, 'allowance').at(-1)).toMatchObject({ allowance: '150000' });
    const opened: Mark = { lines: 0, arrived: beforeOpen };
    const onGame = signedAndPosted(maker, opened, game.gameId);
    const onListed = signedAndPosted(maker, opened, game.gameId, { scorer: book[0]?.scorer, side: book[0]?.positionType === 0 ? 0 : 1 });
    expect({ signed: onGame.signed - onListed.signed, posts: onGame.posts - onListed.posts }).toEqual({ signed: 0, posts: 0 });
    expect(onListed.signed).toBeGreaterThan(0);
    expect(onListed.posts).toBeGreaterThan(0);
  });

  it('the approval in full at 157/290: a dime of Bucks filled at 157 (risk 100,000, profit 57,000), approval 0: the Celtics quote at 290 is not signed; signed once the approval covers 100,000', async () => {
    const game = await mr.tiedGame({ odds: { spread: null, total: null } });
    const maker = await openReleased(mr);
    const ml = mr.rig.addresses.moneyline;
    for (const risk of [10_000n, 10_000n, 10_000n, 10_000n, 8_600n, 8_600n]) expect((await mr.takeFinal({ gameId: game.gameId, scorer: ml, lineTicks: 0, positionType: 1, oddsTick: CROSS_157, risk })).state).toBe('confirmed');
    expect(await mr.position(game.gameId, ml, 0, 0)).toEqual({ risk: 100_000n, profit: 57_000n });
    await setApproval(0n);
    const expiry = BigInt((await mr.book(game.gameId)).find((q) => q.positionType === 1)?.expiry ?? '0');
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 1n);
    const before = mr.events(maker).length;
    const arrivedBefore = mr.courier.arrived.length;
    await maker.pass();
    await maker.pass();
    expect(mr.events(maker).slice(before).filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(held(maker, 'allowance').at(-1)).toMatchObject({ allowance: '0' });
    const postedWhileDenied = postsArrived(mr, arrivedBefore);
    await setApproval(100_000n);
    await maker.pass();
    const signed = mr.events(maker).slice(before).filter((e) => e.kind === 'quoteSigned');
    expect(signed.map((e) => [(e.order as { positionType: number }).positionType, (e.order as { oddsTick: number }).oddsTick, (e.order as { riskAmount: string }).riskAmount])).toEqual([[1, 290, '100000']]);
    expect(postedWhileDenied).toBe(0);
    expect(postsArrived(mr, arrivedBefore, { gameId: game.gameId })).toBeGreaterThan(0);
  });

  it("another lane pays a creation fee from Flow A's key before the read: the next pass holds the game that no longer fits, at the balance after the fee", async () => {
    await mr.tiedGame({ odds: { moneyline: null } });
    await setWallet(200_000n + CREATION_FEE);
    const beforeOpen = mr.courier.arrived.length;
    const maker = await openReleased(mr);
    expect(held(maker, 'balance')).toEqual([]);
    await mr.rig.write(mr.rig.accounts.maker, coin().to, coin().abi, 'approve', [mr.rig.addresses.games, CREATION_FEE]);
    const date = (await mr.rig.time()) + 86_400n;
    await mr.rig.write(mr.rig.accounts.maker, mr.rig.addresses.games, mr.rig.abis.OspexGames as Abi, 'createGame', ['nba', 'Fee Home', 'Fee Away', date, [{ seat: 3, id: 'never-served' }], CREATION_FEE]);
    expect(await balanceOf(mr.account)).toBe(200_000n);
    const second = await mr.tiedGame({ odds: { moneyline: null } });
    const secondAt = mark(maker);
    await maker.pass();
    expect(await mr.book(second.gameId)).toEqual([]);
    expect(held(maker, 'balance').at(-1)).toMatchObject({ need: '300000', reserve: '0', balance: '200000' });
    const onSecond = signedAndPosted(maker, secondAt, second.gameId);
    expect(onSecond).toEqual({ signed: 0, posts: 0 });
    expect(mr.events(maker).filter((e) => e.kind === 'quoteSigned').length).toBeGreaterThan(0);
    expect(postsArrived(mr, beforeOpen)).toBeGreaterThan(0);
  });

  it('every counted quote filled, through three named orders of Crosses, the worst for the balance first and one with pay-backs then positive pulls: every Cross confirmed, no skip of Flow A, the balance never under the reserve and at it once', async () => {
    const games = [await mr.tiedGame({ odds: { moneyline: null, total: null } }), await mr.tiedGame({ odds: { moneyline: null, total: null } }), await mr.tiedGame({ odds: { moneyline: null, total: null } })];
    await setWallet(300_000n + RESERVE);
    const maker = await openReleased(mr, { reserve: '0.05' });
    const spread = mr.rig.addresses.spread;
    for (const g of games) expect(ownOn(mr, await mr.book(g.gameId), spread)).toEqual([
      [-35, 0, 204],
      [-35, 1, 204],
    ]);
    const lowest: bigint[] = [];
    await worstFirst(lowest, games.map((g) => g.gameId));

    await mr.rig.write(mr.rig.accounts.deployer, coin().to, coin().abi, 'mint', [mr.account, 200_000n]);
    const [g4, g5] = [await mr.tiedGame({ odds: { moneyline: null, total: null } }), await mr.tiedGame({ odds: { moneyline: null, total: null } })];
    await maker.pass();
    for (const g of [g4, g5]) expect(ownOn(mr, await mr.book(g.gameId), spread)).toHaveLength(2);
    await inTurn(lowest, g4.gameId);
    await halfThenWhole(lowest, g5.gameId);
    games.push(g4, g5);


    for (const g of games) {
      expect(await mr.position(g.gameId, spread, -35, 0)).toEqual({ risk: 100_000n, profit: 104_000n });
      expect(await mr.position(g.gameId, spread, -35, 1)).toEqual({ risk: 100_000n, profit: 104_000n });
    }
    console.log(`# ${lowest.length} Crosses; the lowest balance after any: ${lowest.reduce((a, b) => (a < b ? a : b))}`);
    for (const b of lowest) expect(b).toBeGreaterThanOrEqual(RESERVE);
    expect(await skipsOf(mr.account)).toEqual([]);
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'skip')).toEqual([]);
  });

  it('another lane takes the money after the courier checked, with a second funded quote in the Cross: Flow A is skipped with reason 6 on chain, the other quote fills, and the maker records the skip', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const maker = await openReleased(mr);
    const spread = mr.rig.addresses.spread;
    const other = mr.rig.account(7);
    await mr.rig.fund(other);
    const rested = await mr.rest(other, { gameId: game.gameId, scorer: spread, lineTicks: -35, positionType: 0, oddsTick: 200, risk: 1_000n });
    expect(rested.status).toBe(201);
    await mr.hooks().arm('after-gate', 1);
    const bet = await mr.take({ gameId: game.gameId, scorer: spread, lineTicks: -35, positionType: 1, oddsTick: CROSS_204, risk: CENT });
    expect(bet.status).toBe(202);
    const gate = await mr.hooks().reached('after-gate');
    await setWallet(0n);
    await mr.hooks().go(gate);
    const end = await betEnd(String(bet.body.orderHash));
    expect(end.state).toBe('confirmed');
    const skips = await skipsOf(mr.account);
    expect(skips.map((s) => s.reason)).toEqual([6]);
    expect(await mr.position(game.gameId, spread, -35, 0)).toEqual({ risk: 0n, profit: 0n });
    expect((await positionOf(other.address, game.gameId, spread, -35, 0)).risk).toBe(1_000n);
    await maker.pass();
    const recorded = mr.events(maker).filter((e) => e.kind === 'skip');
    expect(recorded.map((e) => [e.orderHash, e.reason])).toEqual([[skips[0]?.orderHash, 6]]);
  });

  it('another lane takes the money after the courier checked, Flow A the only quote: the Cross reverts NothingFilled with reason 6, read from the send’s own record; the maker records no fill', async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const maker = await openReleased(mr);
    const spread = mr.rig.addresses.spread;
    await mr.hooks().arm('after-gate', 1);
    const bet = await mr.take({ gameId: game.gameId, scorer: spread, lineTicks: -35, positionType: 1, oddsTick: CROSS_204, risk: CENT });
    expect(bet.status).toBe(202);
    const gate = await mr.hooks().reached('after-gate');
    await setWallet(0n);
    await mr.hooks().go(gate);
    const end = await betEnd(String(bet.body.orderHash));
    console.log(`# the send's record: ${JSON.stringify(end)}`);
    expect(end.state).toBe('reverted');
    expect(JSON.stringify(end)).toMatch(/none of the quotes listed could fill when the fill landed: /);

    expect(await skipsOf(mr.account)).toEqual([]);
    await maker.pass();
    expect(mr.events(maker).filter((e) => e.kind === 'fill' || e.kind === 'skip')).toEqual([]);
    expect(await mr.position(game.gameId, spread, -35, 0)).toEqual({ risk: 0n, profit: 0n });
  });
});

/** OrderSkipped logs naming `account`, read from the chain. */
async function skipsOf(account: Address): Promise<Array<{ orderHash: string; reason: number }>> {
  const logs = (await mr.rig.rpc('eth_getLogs', [{ address: mr.rig.addresses.matching, fromBlock: '0x0', toBlock: 'latest', topics: [SKIPPED, null, pad(account.toLowerCase() as Hex, { size: 32 })] }])) as Array<{ topics: string[]; data: string }>;
  return logs.map((l) => ({ orderHash: String(l.topics[1]), reason: Number(BigInt(l.data)) }));
}

/** Any account's position on a line's side, read from the chain. */
async function positionOf(who: Address, gameId: bigint, scorer: Address, lineTicks: number, side: 0 | 1): Promise<{ risk: bigint; profit: bigint }> {
  const marketId = await mr.rig.read<bigint>(mr.rig.addresses.markets, mr.rig.abis.OspexMarkets as Abi, 'getMarketId', [gameId, scorer, lineTicks]);
  return mr.rig.read<{ risk: bigint; profit: bigint }>(mr.rig.addresses.positions, mr.rig.abis.OspexPositions as Abi, 'getPosition', [marketId, who, side]);
}

/** A bet's record at its end. */
async function betEnd(hash: string): Promise<Record<string, unknown>> {
  const ends = ['refused', 'lapsed', 'stopped', 'confirmed', 'reverted', 'expired unmined', 'replaced', 'not sent'];
  for (let i = 0; i < 300; i++) {
    const r = await mr.record(hash);
    if (ends.includes(String(r.state))) return r;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`the bet ${hash} did not end`);
}

/** Where a maker's record and the courier's arrivals stand: a phase's signatures and posts are counted from a mark. */
interface Mark {
  lines: number;
  arrived: number;
}

function mark(maker: MakerOnRig): Mark {
  return { lines: mr.events(maker).length, arrived: mr.courier.arrived.length };
}

/** One market of a game by its scorer, or one side of it; every market when no scorer is given. */
interface Where {
  scorer?: string | undefined;
  side?: 0 | 1 | undefined;
}

/** Flow A's signatures, and its posts as they arrived at the courier, on a game or on one market or side of it, since a mark. */
function signedAndPosted(maker: MakerOnRig, from: Mark, gameId: bigint, where: Where = {}): { signed: number; posts: number } {
  const on = (order: unknown): boolean => {
    const o = (order ?? {}) as { gameId?: unknown; scorer?: unknown; positionType?: unknown };
    return String(o.gameId) === gameId.toString() && (where.scorer === undefined || String(o.scorer).toLowerCase() === where.scorer.toLowerCase()) && (where.side === undefined || Number(o.positionType) === where.side);
  };
  const signed = mr.events(maker).slice(from.lines).filter((e) => e.kind === 'quoteSigned' && on(e.order)).length;
  return { signed, posts: postsArrived(mr, from.arrived, { gameId, ...where }) };
}

describe("the money holds' reports, read back from the report command", () => {
  /** The rig's coin's decimals. */
  const COIN_DECIMALS = 6;
  /** The second game held: its spread and total, a dime a side, with the first game's quotes out, could take 0.4. */
  const BALANCE_LINE = (account: Address): string => `balance: holding back quotes. The wallet has 0.249 USDC. Everything it wants out could take 0.4, and 0.05 is kept in reserve. Send 0.201 USDC or more to ${account}. The held quotes go out by themselves.`;

  it('a balance hold is reported with the numbers of the pass and the account whole; one unit less than the amount it names: still held, the spread signed and the total not, nothing reported; exactly that amount: released at the balance the pass read, no held, the total signed', async () => {
    const reports = join(mkdtempSync(join(tmpdir(), 'mm-money-reports-')), 'reports.txt');
    await mr.tiedGame({ odds: { moneyline: null } });
    await setWallet(200_000n + RESERVE);
    const maker = await openReleased(mr, { reserve: '0.05', reportCommand: [process.execPath, '-e', RECORD_REPORT, reports] });
    const atStart = readReports(reports).length;

    const second = await mr.tiedGame({ odds: { moneyline: null } });
    await setWallet(200_000n + RESERVE - NIGHT_FEES);
    await maker.pass();
    const whileHeld = readReports(reports).slice(atStart);
    const short = parseUnits(/Send (\S+) USDC/.exec(whileHeld[0]?.[1] ?? '')?.[1] ?? 'none', COIN_DECIMALS);
    await mr.rig.write(mr.rig.accounts.stranger, coin().to, coin().abi, 'transfer', [mr.account, short - 1n]);
    const under = mark(maker);
    await maker.pass();
    const whileUnder = readReports(reports).slice(atStart + whileHeld.length);
    const signedUnder = [mr.rig.addresses.spread, mr.rig.addresses.total].map((scorer) => signedAndPosted(maker, under, second.gameId, { scorer }).signed);
    await mr.rig.write(mr.rig.accounts.stranger, coin().to, coin().abi, 'transfer', [mr.account, 1n]);
    const exactly = mark(maker);
    await maker.pass();
    const afterSending = readReports(reports).slice(atStart + whileHeld.length + whileUnder.length);
    console.log(`# the report command's lines while held ${JSON.stringify(whileHeld)}, one unit under ${JSON.stringify(whileUnder)}, after sending ${JSON.stringify(afterSending)}`);
    expect(whileHeld).toEqual([['held', BALANCE_LINE(mr.account)]]);
    expect(whileUnder).toEqual([]);
    expect(afterSending).toEqual([['released', 'balance: no longer holding back quotes. The wallet has 0.45 USDC.']]);
    expect(signedUnder).toEqual([2, 0]);
    expect(signedAndPosted(maker, exactly, second.gameId, { scorer: mr.rig.addresses.total }).signed).toBe(2);
    expect(ownOn(mr, await mr.book(second.gameId), mr.rig.addresses.total)).toHaveLength(2);
  });

  it('an allowance hold is reported with what everything the pass wants out could draw; the approval raised to exactly that: released at the approval the pass read, and the second game quoted', async () => {
    const reports = join(mkdtempSync(join(tmpdir(), 'mm-money-reports-')), 'reports.txt');
    await mr.rig.write(mr.rig.accounts.deployer, coin().to, coin().abi, 'mint', [mr.account, 1_000_000n]);
    await mr.tiedGame({ odds: { moneyline: null } });
    const maker = await openReleased(mr, { reportCommand: [process.execPath, '-e', RECORD_REPORT, reports] });
    const atStart = readReports(reports).length;

    const second = await mr.tiedGame({ odds: { moneyline: null } });
    await setApproval(450_000n);
    await maker.pass();
    const whileHeld = readReports(reports).slice(atStart);
    const counted = parseUnits(/Raise the approval to (\S+) USDC/.exec(whileHeld[0]?.[1] ?? '')?.[1] ?? 'none', COIN_DECIMALS);
    await setApproval(counted);
    const raised = mark(maker);
    await maker.pass();
    const afterRaising = readReports(reports).slice(atStart + whileHeld.length);
    console.log(`# the report command's lines while held ${JSON.stringify(whileHeld)}, after raising ${JSON.stringify(afterRaising)}`);
    expect(whileHeld).toEqual([['held', "allowance: holding back quotes. Everything it wants out could draw 0.8 USDC and the approval has 0.45 left. Raise the approval to 0.8 USDC or more with the by-hand tool's approve command. The held quotes go out by themselves."]]);
    expect(afterRaising).toEqual([['released', 'allowance: no longer holding back quotes. The approval has 0.8 USDC left.']]);
    expect(signedAndPosted(maker, raised, second.gameId).signed).toBe(4);
  });
});
