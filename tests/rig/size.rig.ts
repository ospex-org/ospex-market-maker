// The size and the directional limit, on the rig, with bets through the courier's door. Every expected stake is worked
// by hand from the matching contract's per-lot rule: a resting quote at tick t risks 100 to win t − 100 a lot, and a
// bet crossing it risks t − 100 to win 100. The size S and the limit D are both 100,000 (a dime). The chain's
// positions are read from the positions contract; the book from the courier over HTTP.

import { encodeFunctionData, getAddress, type Abi, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MIN_ODDS_TICK } from '../../src/pricing/constants.js';
import { loadState, saveState } from '../../src/state/v3/index.js';
import { receiptOnceMined } from './chain.js';
import type { FeedOdds } from './feed.js';
import { CENT, DAY, START_BEFORE_DATE, intercepting, openReleased, postsArrived, postsOn, startMakerRig, viewAnsweredAt, type EventLine, type GameFixture, type MakerOnRig, type MakerRig, type QuoteOnBook } from './maker.js';

/** A bet crossing a quote at 204 risks 104 a lot; its highest crossing tick is 196: (204 − 100)(196 − 100) = 9,984 ≤ 10,000. */
const CROSS_204 = 196;
/** Crossing 157 (57 a lot): 275, as (57)(175) = 9,975 ≤ 10,000. Crossing 290 (190 a lot): 152, as (190)(52) = 9,880. */
const CROSS_157 = 275;
const CROSS_290 = 152;
/** The courier admits a stake only in whole lots of 100 units: 8,600 signed fills 150 lots of 57, the 8,550 leg. */
const LAST_LEG_SIGNED = 8_600n;
/** The life's term: a quote is re-signed once H's time is within one pass of its expiry. */
const LIFE_SECONDS = 600n;

let mr: MakerRig;
let maker: MakerOnRig;
let spreadGame: GameFixture;
let mlGame: GameFixture;

beforeAll(async () => {
  mr = await startMakerRig('mm_size');
  spreadGame = await mr.tiedGame({ home: 'Milwaukee Bucks', away: 'Boston Celtics', odds: { moneyline: null, total: null } });
  mlGame = await mr.tiedGame({ home: 'Milwaukee Bucks', away: 'Boston Celtics', odds: { spread: null, total: null } });
  maker = await mr.open();
  await maker.pass();
  const step = await mr.handStep(maker);
  if (step.kind !== 'sent') throw new Error(`the hand step: ${JSON.stringify(step)}`);
  await mr.rig.mine(1);
  await maker.pass();
});
afterAll(async () => {
  await mr?.close();
});

function own(book: QuoteOnBook[], scorer: Address, positionType: number): QuoteOnBook[] {
  return book.filter((q) => getAddress(q.account) === mr.account && getAddress(q.scorer) === getAddress(scorer) && q.positionType === positionType);
}

describe('the size and the directional limit', () => {
  it('eleven cent takes on the Celtics empty the Bucks spread quote at 204: risk 100,000 and profit 104,000 on chain, no Bucks quote, the Celtics quote at 100,000; one cent on the Bucks in a block above the final block frees nothing yet; final, it frees 9,984, and the next pass posts 9,900', async () => {
    const spread = mr.rig.addresses.spread;
    const fills: string[] = [];
    for (let i = 0; i < 11; i++) {
      const r = await mr.takeFinal({ gameId: spreadGame.gameId, scorer: spread, lineTicks: -35, positionType: 1, oddsTick: CROSS_204, risk: CENT });
      fills.push(String(r.state));
      await maker.pass();
    }
    console.log(`# the eleven takes: ${fills.join(', ')}`);
    expect(fills.every((s) => s === 'confirmed')).toBe(true);
    expect(await mr.position(spreadGame.gameId, spread, -35, 0)).toEqual({ risk: 100_000n, profit: 104_000n });
    const emptied = mark();
    await maker.pass();
    const after = await mr.book(spreadGame.gameId);
    expect(own(after, spread, 0)).toEqual([]);
    expect(own(after, spread, 1).map((q) => q.remaining)).toEqual(['100000']);

    mr.finalLag(3n);
    const opposite = await mr.takeFinal({ gameId: spreadGame.gameId, scorer: spread, lineTicks: -35, positionType: 0, oddsTick: CROSS_204, risk: CENT });
    expect(opposite.state).toBe('confirmed');
    expect(await mr.position(spreadGame.gameId, spread, -35, 1)).toEqual({ risk: 9_600n, profit: 9_984n });
    await maker.pass();
    expect(own(await mr.book(spreadGame.gameId), spread, 0)).toEqual([]);
    const whileEmpty = signedAndPosted(emptied, spreadGame.gameId, 0);
    mr.finalLag(0n);
    await maker.pass();
    const freed = own(await mr.book(spreadGame.gameId), spread, 0);
    expect(freed.map((q) => [q.oddsTick, q.remaining])).toEqual([[204, '9900']]);
    expect(whileEmpty).toEqual({ signed: 0, posts: 0 });
    const freedSince = signedAndPosted(emptied, spreadGame.gameId, 0);
    expect(freedSince.signed).toBeGreaterThan(0);
    expect(freedSince.posts).toBeGreaterThan(0);
  });

  it('the moneyline at 157 and 290, literal legs: 50,000 of the Bucks filled against 28,500, 80,000 of the Celtics; the re-signed Celtics quote is 48,500, and filled whole the worst loss is 100,000', async () => {
    const ml = mr.rig.addresses.moneyline;
    for (const risk of [10_000n, 10_000n, LAST_LEG_SIGNED]) {
      const r = await mr.takeFinal({ gameId: mlGame.gameId, scorer: ml, lineTicks: 0, positionType: 1, oddsTick: CROSS_157, risk });
      expect(r.state).toBe('confirmed');
    }
    expect(await mr.position(mlGame.gameId, ml, 0, 0)).toEqual({ risk: 50_000n, profit: 28_500n });
    for (const risk of [...Array.from({ length: 15 }, () => 10_000n), 3_800n]) {
      const r = await mr.takeFinal({ gameId: mlGame.gameId, scorer: ml, lineTicks: 0, positionType: 0, oddsTick: CROSS_290, risk });
      expect(r.state).toBe('confirmed');
    }
    expect(await mr.position(mlGame.gameId, ml, 0, 1)).toEqual({ risk: 80_000n, profit: 152_000n });
    await mr.rig.increaseTime(LIFE_SECONDS);
    await maker.pass();
    await maker.pass();
    const book = await mr.book(mlGame.gameId);
    console.log(`# the moneyline after the re-sign: ${JSON.stringify(own(book, ml, 1).map((q) => [q.oddsTick, q.remaining]))} ${JSON.stringify(own(book, ml, 0).map((q) => [q.oddsTick, q.remaining]))}`);
    const celtics = own(book, ml, 1);
    expect(celtics.map((q) => [q.oddsTick, q.remaining])).toEqual([[290, '48500']]);
    for (let left = 48_500n; left > 0n; ) {
      const lots = left / 100n < 52n ? left / 100n : 52n;
      const r = await mr.takeFinal({ gameId: mlGame.gameId, scorer: ml, lineTicks: 0, positionType: 0, oddsTick: CROSS_290, risk: lots * 190n + ((lots * 190n) % 100n === 0n ? 0n : 100n - ((lots * 190n) % 100n)) });
      expect(r.state).toBe('confirmed');
      left -= lots * 100n;
    }
    const celticsOnChain = await mr.position(mlGame.gameId, ml, 0, 1);
    const bucksOnChain = await mr.position(mlGame.gameId, ml, 0, 0);
    expect(celticsOnChain.risk).toBe(128_500n);
    expect(bucksOnChain.profit).toBe(28_500n);
    expect(celticsOnChain.risk - bucksOnChain.profit).toBe(100_000n);
  });
});

/** The cents a test's Crosses take from the Bucks quote before the Celtics cent: 96,000 of its risk, 4,000 left standing. */
const BUCKS_CENTS = 10;
const BUCKS_RISK_BEFORE = 96_000n;
const BUCKS_LEFT = 4_000n;
/** The directional limit D, and what a cent of Celtics at 204 frees once it is final: 9,984 of profit, in lots of 100. */
const LIMIT = 100_000n;
const FREED_LOTS = 9_900n;

/** The empty blocks of the branch F is read from; H's branch is mined to the same height, its first block holding the Celtics cent. */
const BRANCH_B_BLOCKS = 3;
/** What a cent of Celtics at 204 gives Flow A's Celtics side in profit: 104 a lot for 96 lots. */
const CENT_PROFIT = 9_984n;

/** The maker's state with its record of F removed, written in place while the maker is down. */
function forgetF(): void {
  const loaded = loadState(maker.stateDir);
  if (loaded.kind !== 'state') throw new Error(`the state in ${maker.stateDir} is ${loaded.kind}`);
  saveState(maker.stateDir, { ...loaded.state, finalSeen: null });
}

/** Each fill line of one transaction in the maker's state, as its block's hash and whether it is canonical. */
function fillsOf(tx: Hex): Array<[string, boolean]> {
  const loaded = loadState(maker.stateDir);
  if (loaded.kind !== 'state') throw new Error(`the state in ${maker.stateDir} is ${loaded.kind}`);
  return loaded.state.fills.filter((s) => s.fill.transactionHash.toLowerCase() === tx.toLowerCase()).map((s) => [s.fill.blockHash.toLowerCase(), s.canonical]);
}

describe('a reorganised fill, on a rig of its own', () => {
  let game: GameFixture;
  const signedBucks = (from: number): EventLine[] =>
    mr.events(maker).slice(from).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string; positionType: number }).gameId === game.gameId.toString() && Number((e.order as { positionType: number }).positionType) === 0);

  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_size_reorg');
    maker = await openReleased(mr);
    game = await mr.tiedGame({ home: 'Milwaukee Bucks', away: 'Boston Celtics', odds: { moneyline: null, total: null } });
    await maker.pass();
  });

  it("a cent of Celtics above F: no Bucks signature on its profit; its block dropped and the same transaction included again, the Bucks quote standing before it filled whole on the new chain: Bucks risk 100,000, the dropped fill marked noncanonical, the transaction counted once; once its new block is final, 9,900 of Bucks", async () => {
    const spread = mr.rig.addresses.spread;
    const first = own(await mr.book(game.gameId), spread, 0);
    expect(first.map((q) => q.remaining)).toEqual(['100000']);
    const bucks = first[0] as QuoteOnBook;
    for (let i = 0; i < BUCKS_CENTS; i++) expect(await mr.crossOld(bucks.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT })).toMatchObject({ filled: true });
    await maker.pass();
    const standing = own(await mr.book(game.gameId), spread, 0);
    expect(standing.map((q) => [q.orderHash, q.remaining])).toEqual([[bucks.orderHash, BUCKS_LEFT.toString()]]);
    expect((await mr.position(game.gameId, spread, -35, 0)).risk).toBe(BUCKS_RISK_BEFORE);
    const celtics = own(await mr.book(game.gameId), spread, 1)[0] as QuoteOnBook;

    const below = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    mr.finalAt(below);
    const snap = (await mr.rig.rpc('evm_snapshot', [])) as string;
    const cent = await mr.crossOld(celtics.orderHash, { positionType: 0, oddsTick: CROSS_204, risk: CENT });
    if (!cent.filled) throw new Error(`the Celtics cent: ${cent.reason}`);
    const raw = (await mr.rig.rpc('eth_getRawTransactionByHash', [cent.hash])) as Hex;
    const dropped = (await receiptOnceMined(mr.rig, cent.hash)).blockHash.toLowerCase();
    const lines = mr.events(maker).length;
    const arrivedAboveF = mr.courier.arrived.length;
    await maker.pass();
    await maker.pass();
    expect(fillsOf(cent.hash)).toEqual([[dropped, true]]);
    expect(signedBucks(lines)).toEqual([]);

    await mr.rig.rpc('evm_revert', [snap]);
    await mr.rig.mine(1);
    await mr.rig.rpc('eth_sendRawTransaction', [raw]);
    const again = (await receiptOnceMined(mr.rig, cent.hash)).blockHash.toLowerCase();
    expect(again).not.toBe(dropped);
    expect(await mr.crossOld(bucks.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT })).toMatchObject({ filled: true });
    expect((await mr.position(game.gameId, spread, -35, 0)).risk).toBe(LIMIT);
    await maker.pass();
    await maker.pass();
    const marked = mr.events(maker).slice(lines).filter((e) => e.kind === 'fillMarked');
    console.log(`# the reorganised fill: marked ${JSON.stringify(marked.map((e) => [e.identity, e.canonical]))}; the fill lines ${JSON.stringify(fillsOf(cent.hash))}`);
    expect(marked.map((e) => [String(e.identity).split(':')[0], String(e.identity).split(':')[1], e.canonical])).toEqual([[dropped, cent.hash.toLowerCase(), false]]);
    expect(fillsOf(cent.hash)).toEqual([
      [dropped, false],
      [again, true],
    ]);
    expect(signedBucks(lines)).toEqual([]);
    const postedAboveF = postsArrived(mr, arrivedAboveF, { gameId: game.gameId, side: 0 });

    mr.finalLag(0n);
    await mr.rig.mine(1);
    await maker.pass();
    expect(signedBucks(lines).map((e) => BigInt(String((e.order as { riskAmount: string }).riskAmount)))).toEqual([FREED_LOTS]);
    expect(postedAboveF).toBe(0);
    expect(postsArrived(mr, arrivedAboveF, { gameId: game.gameId, side: 0 })).toBeGreaterThan(0);
  });

  it("H on a branch whose Celtics cent would free Bucks room, F read in the same batch from another branch, at H's height and without that fill, F's version answered from that branch by a node that disagrees with itself: no Bucks signature and no Bucks post, the pass incomplete and recorded; again with no stored F; control, H and F on one chain with the fill final: 9,900 of Bucks", async () => {
    const spread = mr.rig.addresses.spread;
    game = await mr.tiedGame({ home: 'Milwaukee Bucks', away: 'Boston Celtics', odds: { moneyline: null, total: null } });
    await maker.pass();
    const bucks = own(await mr.book(game.gameId), spread, 0)[0] as QuoteOnBook;
    const celtics = own(await mr.book(game.gameId), spread, 1)[0] as QuoteOnBook;
    for (let i = 0; i <= BUCKS_CENTS; i++) expect(await mr.crossOld(bucks.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT })).toMatchObject({ filled: true });
    expect((await mr.position(game.gameId, spread, -35, 0)).risk).toBe(LIMIT);
    await maker.pass();
    expect(own(await mr.book(game.gameId), spread, 0)).toEqual([]);

    const parent = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    const snap = (await mr.rig.rpc('evm_snapshot', [])) as string;
    await mr.rig.mine(BRANCH_B_BLOCKS);
    const branchB: Array<Record<string, unknown>> = [];
    for (let n = parent + 1n; n <= parent + BigInt(BRANCH_B_BLOCKS); n++) branchB.push((await mr.rig.rpc('eth_getBlockByNumber', [`0x${n.toString(16)}`, false])) as Record<string, unknown>);
    const versionData = encodeFunctionData({ abi: mr.rig.abis.OspexMatching as Abi, functionName: 's_version', args: [mr.account] });
    const versionAtF = await mr.rig.rpc('eth_call', [{ to: mr.rig.addresses.matching, data: versionData }, { blockHash: String(branchB[branchB.length - 1]?.hash), requireCanonical: true }]);
    await mr.rig.rpc('evm_revert', [snap]);
    const cent = await mr.crossOld(celtics.orderHash, { positionType: 0, oddsTick: CROSS_204, risk: CENT });
    if (!cent.filled) throw new Error(`the Celtics cent: ${cent.reason}`);
    const onA = await receiptOnceMined(mr.rig, cent.hash);
    expect(BigInt(onA.blockNumber)).toBe(parent + 1n);
    expect(onA.blockHash.toLowerCase()).not.toBe(String(branchB[0]?.hash).toLowerCase());
    expect((await mr.position(game.gameId, spread, -35, 1)).profit).toBe(CENT_PROFIT);
    await mr.rig.mine(BRANCH_B_BLOCKS - 1);
    const hTop = (await mr.rig.rpc('eth_getBlockByNumber', ['latest', false])) as Record<string, unknown>;
    expect(BigInt(String(hTop.number))).toBe(parent + BigInt(BRANCH_B_BLOCKS));
    expect(await mr.rig.rpc('eth_call', [{ to: mr.rig.addresses.matching, data: versionData }, { blockHash: String(hTop.hash), requireCanonical: true }])).toBe(versionAtF);

    const fTop = branchB[branchB.length - 1];
    const byHash = new Map(branchB.map((b) => [String(b.hash).toLowerCase(), b]));
    const undo = intercepting(mr.node, (c) => {
      if (c.method === 'eth_getBlockByNumber' && c.params[0] === 'finalized') return { result: fTop };
      const b = c.method === 'eth_getBlockByHash' ? byHash.get(String(c.params[0]).toLowerCase()) : undefined;
      return b === undefined ? viewAnsweredAt(c, versionData, String(fTop?.hash), versionAtF) : { result: b };
    });
    const lines = mr.events(maker).length;
    const seen = mr.courier.seen.length;
    const arrivedApart = mr.courier.arrived.length;
    try {
      const apart = await maker.pass();
      const recorded = mr.events(maker).slice(lines).filter((e) => e.kind === 'notWorking');
      console.log(`# H and F apart: ${JSON.stringify(apart)}; recorded ${JSON.stringify(recorded.map((e) => [e.what, e.state, e.detail]))}`);
      expect({ signed: signedBucks(lines), posts: postsOn(mr, seen, game.gameId, 0) }).toEqual({ signed: [], posts: 0 });
      expect(apart).toMatchObject({ kind: 'incomplete', detail: expect.stringContaining(`H ${parent + BigInt(BRANCH_B_BLOCKS)} (${String(hTop.hash).toLowerCase()}) is not on F's chain`) });
      expect(recorded.map((e) => [e.what, e.state])).toEqual([['chain', 'not working']]);
      forgetF();
      maker = await mr.restart(maker);
      const noF = await maker.pass();
      console.log(`# no stored F: ${JSON.stringify(noF)}`);
      expect(noF).toMatchObject({ kind: 'incomplete', detail: expect.stringContaining("is not on F's chain") });
      expect(signedBucks(lines)).toEqual([]);
    } finally {
      undo();
    }
    const postedApartAndNoF = postsArrived(mr, arrivedApart, { gameId: game.gameId, side: 0 });
    await mr.rig.mine(1);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    expect(signedBucks(lines).map((e) => BigInt(String((e.order as { riskAmount: string }).riskAmount)))).toEqual([FREED_LOTS]);
    expect(postedApartAndNoF).toBe(0);
    expect(postsArrived(mr, arrivedApart, { gameId: game.gameId, side: 0 })).toBeGreaterThan(0);
  });
});

/** How far past the maker's header the courier's block is when it answers the first pass's one post. */
const COURIER_AHEAD_BLOCKS = 5;
/** The courier's path for a quote's post. */
const POST_PATH = '/v1/orders';
/** A moneyline whose away price lies past the highest tick: only the home side is priced, at the lowest tick, so a pass on it signs and posts one quote. */
const ONE_SIDED: NonNullable<FeedOdds['moneyline']> = { market: 'moneyline', homeOddsAmerican: -20_000, awayOddsAmerican: 10_000, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' };

/** One pass: its report, its record lines, the line numbers of its signatures, and the record's length as each of its posts reached the courier. */
interface PassLines {
  report: unknown;
  lines: EventLine[];
  signedAt: number[];
  postedAt: number[];
}

describe('the header order on a fresh line, on a rig of its own', () => {
  const posted: number[] = [];
  const order = (e: EventLine): { gameId: string; positionType: number; oddsTick: number } => e.order as { gameId: string; positionType: number; oddsTick: number };
  const headerOf = (e: EventLine): string => (e.H as { number: string }).number;

  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_size_order');
    maker = await openReleased(mr);
    mr.courier.beforeForward = (method, path) => {
      if (method === 'POST' && path === POST_PATH) posted.push(mr.events(maker).length);
      return Promise.resolve();
    };
  });

  async function passLines(): Promise<PassLines> {
    const from = mr.events(maker).length;
    const report = await maker.pass();
    const lines = mr.events(maker).slice(from);
    return { report, lines, signedAt: lines.flatMap((e, i) => (e.kind === 'quoteSigned' ? [from + i] : [])), postedAt: posted.filter((n) => n >= from) };
  }

  function counted(): Array<[string, string]> {
    const loaded = loadState(maker.stateDir);
    if (loaded.kind !== 'state') throw new Error(`the state in ${maker.stateDir} is ${loaded.kind}`);
    return loaded.state.reservations.map((r) => [r.orderHash.toLowerCase(), r.state]);
  }

  it("a pass posts one quote, answered from a courier block five past the maker's header; the node held behind that block while a game with room, money and a new hash becomes tied: the pass incomplete and recorded, nothing signed, every counted quote still counted; once the node reaches the block, the game's two quotes are signed; in each pass every signature before the first post", async () => {
    const fresh = { home: 'Denver Nuggets', away: 'Utah Jazz', key: 'm-mm_size_order-fresh' };
    const date = (await mr.rig.time()) + DAY;
    const freshId = await mr.makeGame({ home: fresh.home, away: fresh.away, date, hints: [{ seat: 3, id: fresh.key }], start: date - START_BEFORE_DATE });
    const first = await mr.tiedGame({ home: 'Milwaukee Bucks', away: 'Boston Celtics', odds: { spread: null, total: null, moneyline: ONE_SIDED } });
    const nodeAt = BigInt(String(await mr.rig.rpc('eth_blockNumber', [])));
    const ahead = nodeAt + BigInt(COURIER_AHEAD_BLOCKS);
    mr.holdNodeAt(nodeAt);
    const arrivedHeld = mr.courier.arrived.length;
    let postedBehind: number | null = null;
    try {
      await mr.rig.mine(COURIER_AHEAD_BLOCKS);
      const one = await passLines();
      const signed = one.lines.filter((e) => e.kind === 'quoteSigned');
      const answers = one.lines.filter((e) => e.kind === 'postAnswer');
      console.log(`# the first pass: signed ${JSON.stringify(signed.map((e) => [order(e).gameId, order(e).positionType, order(e).oddsTick, headerOf(e), e.courierBlock]))}; answered ${JSON.stringify(answers.map((e) => [e.answer, e.state, e.receivedBlock]))}; signatures at lines ${JSON.stringify(one.signedAt)}, posts at ${JSON.stringify(one.postedAt)}`);
      expect(signed.map((e) => [order(e).gameId, order(e).positionType, order(e).oddsTick, headerOf(e)])).toEqual([[first.gameId.toString(), 0, MIN_ODDS_TICK, nodeAt.toString()]]);
      expect(answers.map((e) => [e.answer, (e.receivedBlock as { number: string }).number])).toEqual([['admitted', ahead.toString()]]);
      expect(one.postedAt).toHaveLength(1);
      expect(one.signedAt.filter((n) => n >= Math.min(...one.postedAt))).toEqual([]);
      const before = counted();
      expect(before).toHaveLength(1);

      await mr.makeRow({ key: fresh.key, home: fresh.home, away: fresh.away, date, odds: { moneyline: null, total: null } });
      const arrivedBehind = mr.courier.arrived.length;
      const behind = await passLines();
      const recorded = behind.lines.filter((e) => e.kind === 'notWorking');
      console.log(`# the node behind the courier's block: ${JSON.stringify(behind.report)}; recorded ${JSON.stringify(recorded.map((e) => [e.what, e.state, e.detail]))}`);
      expect(behind.report).toMatchObject({ kind: 'incomplete', detail: 'the header is behind' });
      expect(recorded.map((e) => [e.what, e.state, e.detail])).toEqual([['chain', 'not working', `the header ${nodeAt} is behind the last header ${nodeAt} or the courier's block ${ahead}`]]);
      expect(behind.signedAt).toEqual([]);
      expect(behind.postedAt).toEqual([]);
      expect(counted()).toEqual(before);
      postedBehind = postsArrived(mr, arrivedBehind);
    } finally {
      mr.holdNodeAt(null);
    }
    const past = await passLines();
    const freshSigned = past.lines.filter((e) => e.kind === 'quoteSigned' && order(e).gameId === freshId.toString());
    console.log(`# the node at the courier's block: the new game signed ${JSON.stringify(freshSigned.map((e) => [order(e).positionType, headerOf(e)]))}; signatures at lines ${JSON.stringify(past.signedAt)}, posts at ${JSON.stringify(past.postedAt)}`);
    expect(freshSigned.map((e) => order(e).positionType).sort((a, b) => a - b)).toEqual([0, 1]);
    expect(freshSigned.filter((e) => BigInt(headerOf(e)) < ahead)).toEqual([]);
    expect(past.postedAt.length).toBeGreaterThan(0);
    expect(past.signedAt.filter((n) => n >= Math.min(...past.postedAt))).toEqual([]);
    expect(postedBehind).toBe(0);
    expect(postsArrived(mr, arrivedHeld, { gameId: freshId })).toBeGreaterThan(0);
  });
});

/** The minimum fill set above what the Bucks side keeps after its ten cents: 5,000 units, written as USDC. */
const FLOOR_ABOVE_LEFT = '0.005';
const FLOOR_UNITS = 5_000n;

describe('the minimum fill floor, on a rig of its own', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_size_floor');
    maker = await openReleased(mr, { minimumFill: FLOOR_ABOVE_LEFT });
  });

  it("a floor of 5,000 on a side with 4,000 left: the re-sign signs 4,000 with a minimum fill of 4,000, the courier admits it, and the book lists it; beside it, the other side's 100,000 carries the floor of 5,000", async () => {
    const spread = mr.rig.addresses.spread;
    const game = await mr.tiedGame({ home: 'Milwaukee Bucks', away: 'Boston Celtics', odds: { moneyline: null, total: null } });
    await maker.pass();
    for (let i = 0; i < BUCKS_CENTS; i++) {
      const r = await mr.takeFinal({ gameId: game.gameId, scorer: spread, lineTicks: -35, positionType: 1, oddsTick: CROSS_204, risk: CENT });
      expect(r.state).toBe('confirmed');
      await maker.pass();
    }
    expect((await mr.position(game.gameId, spread, -35, 0)).risk).toBe(BUCKS_RISK_BEFORE);
    const lines = mr.events(maker).length;
    await mr.rig.increaseTime(LIFE_SECONDS);
    await maker.pass();
    await maker.pass();
    const after = mr.events(maker).slice(lines);
    const signed = after.filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string }).gameId === game.gameId.toString());
    const sides = signed.map((e) => {
      const o = e.order as { positionType: number; riskAmount: string; minFill: string };
      return [o.positionType, BigInt(o.riskAmount), BigInt(o.minFill)];
    });
    const answers = after.filter((e) => e.kind === 'postAnswer' && signed.some((s) => s.orderHash === e.orderHash)).map((e) => [e.answer, e.status]);
    const bucks = own(await mr.book(game.gameId), spread, 0);
    console.log(`# the re-sign: ${JSON.stringify(sides, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}; its answers ${JSON.stringify(answers)}; the Bucks on the book ${JSON.stringify(bucks.map((q) => [q.oddsTick, q.remaining]))}`);
    expect(sides).toEqual([
      [0, BUCKS_LEFT, BUCKS_LEFT],
      [1, LIMIT, FLOOR_UNITS],
    ]);
    expect(answers).toEqual([
      ['admitted', 201],
      ['admitted', 201],
    ]);
    expect(bucks.map((q) => [q.oddsTick, q.remaining])).toEqual([[204, BUCKS_LEFT.toString()]]);
  });
});

describe('profit not yet final, on a rig of its own', () => {
  let game: GameFixture;
  const signedBucks = (from: number): EventLine[] =>
    mr.events(maker).slice(from).filter((e) => e.kind === 'quoteSigned' && (e.order as { gameId: string; positionType: number }).gameId === game.gameId.toString() && Number((e.order as { positionType: number }).positionType) === 0);

  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_size_unfinal');
    maker = await openReleased(mr);
    game = await mr.tiedGame({ home: 'Milwaukee Bucks', away: 'Boston Celtics', odds: { moneyline: null, total: null } });
    await maker.pass();
  });

  it("the Bucks quote filled whole in final blocks and gone from the ledger, then a cent of Celtics above F: no Bucks signature and no Bucks post; its block dropped and the same transaction included again above F: the dropped fill marked noncanonical, still no Bucks signature and no Bucks post; once its new block is final, 9,900 of Bucks", async () => {
    const spread = mr.rig.addresses.spread;
    const bucks = own(await mr.book(game.gameId), spread, 0)[0] as QuoteOnBook;
    const celtics = own(await mr.book(game.gameId), spread, 1)[0] as QuoteOnBook;
    for (let i = 0; i <= BUCKS_CENTS; i++) expect(await mr.crossOld(bucks.orderHash, { positionType: 1, oddsTick: CROSS_204, risk: CENT })).toMatchObject({ filled: true });
    await maker.pass();
    expect((await mr.position(game.gameId, spread, -35, 0)).risk).toBe(LIMIT);
    expect(own(await mr.book(game.gameId), spread, 0)).toEqual([]);
    expect(maker.state().reservations.filter((r) => r.gameId === game.gameId).map((r) => r.orderHash.toLowerCase())).toEqual([celtics.orderHash.toLowerCase()]);

    mr.finalAt(BigInt(String(await mr.rig.rpc('eth_blockNumber', []))));
    const snap = (await mr.rig.rpc('evm_snapshot', [])) as string;
    const cent = await mr.crossOld(celtics.orderHash, { positionType: 0, oddsTick: CROSS_204, risk: CENT });
    if (!cent.filled) throw new Error(`the Celtics cent: ${cent.reason}`);
    const raw = (await mr.rig.rpc('eth_getRawTransactionByHash', [cent.hash])) as Hex;
    const dropped = (await receiptOnceMined(mr.rig, cent.hash)).blockHash.toLowerCase();
    expect((await mr.position(game.gameId, spread, -35, 1)).profit).toBe(CENT_PROFIT);
    const lines = mr.events(maker).length;
    const seen = mr.courier.seen.length;
    const arrivedCeltics = mr.courier.arrived.length;
    await maker.pass();
    await maker.pass();
    console.log(`# a cent of Celtics above F: Bucks signed ${JSON.stringify(signedBucks(lines).map((e) => (e.order as { riskAmount: string }).riskAmount))}, Bucks posts ${postsOn(mr, seen, game.gameId, 0)}`);
    expect({ signed: signedBucks(lines), posts: postsOn(mr, seen, game.gameId, 0) }).toEqual({ signed: [], posts: 0 });
    expect(fillsOf(cent.hash)).toEqual([[dropped, true]]);

    await mr.rig.rpc('evm_revert', [snap]);
    await mr.rig.mine(1);
    await mr.rig.rpc('eth_sendRawTransaction', [raw]);
    const again = (await receiptOnceMined(mr.rig, cent.hash)).blockHash.toLowerCase();
    expect(again).not.toBe(dropped);
    await maker.pass();
    await maker.pass();
    const postedOnBucks = postsArrived(mr, arrivedCeltics, { gameId: game.gameId, side: 0 });
    const marked = mr.events(maker).slice(lines).filter((e) => e.kind === 'fillMarked');
    expect(marked.map((e) => [String(e.identity).split(':')[0], String(e.identity).split(':')[1], e.canonical])).toEqual([[dropped, cent.hash.toLowerCase(), false]]);
    expect(fillsOf(cent.hash)).toEqual([
      [dropped, false],
      [again, true],
    ]);
    expect({ signed: signedBucks(lines), posts: postsOn(mr, seen, game.gameId, 0) }).toEqual({ signed: [], posts: 0 });

    mr.finalLag(0n);
    await mr.rig.mine(1);
    await maker.pass();
    expect(signedBucks(lines).map((e) => BigInt(String((e.order as { riskAmount: string }).riskAmount)))).toEqual([FREED_LOTS]);
    expect(postedOnBucks).toBe(0);
    expect(postsArrived(mr, arrivedCeltics, { gameId: game.gameId, side: 0 })).toBeGreaterThan(0);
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

/** Flow A's signatures, and its posts as they arrived at the courier, on one side of a game since a mark. */
function signedAndPosted(from: Mark, gameId: bigint, side: 0 | 1): { signed: number; posts: number } {
  const signed = mr
    .events(maker)
    .slice(from.lines)
    .filter((e) => e.kind === 'quoteSigned' && String((e.order as { gameId?: unknown }).gameId) === gameId.toString() && Number((e.order as { positionType?: unknown }).positionType) === side);
  return { signed: signed.length, posts: postsArrived(mr, from.arrived, { gameId, side }) };
}
