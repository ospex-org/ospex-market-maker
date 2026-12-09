// The size and the directional limit, on the rig, with bets through the courier's door. Every expected stake is worked
// by hand from the matching contract's per-lot rule: a resting quote at tick t risks 100 to win t − 100 a lot, and a
// bet crossing it risks t − 100 to win 100. The size S and the limit D are both 100,000 (a dime). The chain's
// positions are read from the positions contract; the book from the courier over HTTP.

import { getAddress, type Address } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CENT, startMakerRig, type GameFixture, type MakerOnRig, type MakerRig, type QuoteOnBook } from './maker.js';

/** A bet crossing a quote at 204 risks 104 a lot; its highest crossing tick is 196: (204 − 100)(196 − 100) = 9,984 ≤ 10,000. */
const CROSS_204 = 196;
/** Crossing 157 (57 a lot): 275, as (57)(175) = 9,975 ≤ 10,000. Crossing 290 (190 a lot): 152, as (190)(52) = 9,880. */
const CROSS_157 = 275;
const CROSS_290 = 152;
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
  it('eleven cent takes on the Celtics empty the Bucks spread quote at 204: risk 100,000 and profit 104,000 on chain, no Bucks quote, the Celtics quote at 100,000; one cent on the Bucks, final, frees 9,984, and the next pass posts 9,900', async () => {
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
    await maker.pass();
    const after = await mr.book(spreadGame.gameId);
    expect(own(after, spread, 0)).toEqual([]);
    expect(own(after, spread, 1).map((q) => q.remaining)).toEqual(['100000']);

    // The opposite cent, in a block the maker's node holds above its final block: its profit is not final yet.
    mr.finalLag(3n);
    const opposite = await mr.takeFinal({ gameId: spreadGame.gameId, scorer: spread, lineTicks: -35, positionType: 0, oddsTick: CROSS_204, risk: CENT });
    expect(opposite.state).toBe('confirmed');
    expect(await mr.position(spreadGame.gameId, spread, -35, 1)).toEqual({ risk: 9_600n, profit: 9_984n });
    await maker.pass();
    expect(own(await mr.book(spreadGame.gameId), spread, 0)).toEqual([]);
    mr.finalLag(0n);
    await maker.pass();
    const freed = own(await mr.book(spreadGame.gameId), spread, 0);
    expect(freed.map((q) => [q.oddsTick, q.remaining])).toEqual([[204, '9900']]);
  });

  it('the moneyline at 157 and 290, literal legs: 50,000 of the Bucks filled against 28,500, 80,000 of the Celtics; the re-signed Celtics quote is 48,500, and filled whole the worst loss is 100,000', async () => {
    const ml = mr.rig.addresses.moneyline;
    // The courier admits a stake only in whole lots of 100 units: 8,600 signed fills 150 lots of 57, the 8,550 leg.
    for (const risk of [10_000n, 10_000n, 8_600n]) {
      const r = await mr.takeFinal({ gameId: mlGame.gameId, scorer: ml, lineTicks: 0, positionType: 1, oddsTick: CROSS_157, risk });
      expect(r.state).toBe('confirmed');
    }
    expect(await mr.position(mlGame.gameId, ml, 0, 0)).toEqual({ risk: 50_000n, profit: 28_500n });
    for (const risk of [...Array.from({ length: 15 }, () => 10_000n), 3_800n]) {
      const r = await mr.takeFinal({ gameId: mlGame.gameId, scorer: ml, lineTicks: 0, positionType: 0, oddsTick: CROSS_290, risk });
      expect(r.state).toBe('confirmed');
    }
    expect(await mr.position(mlGame.gameId, ml, 0, 1)).toEqual({ risk: 80_000n, profit: 152_000n });
    // The life's term reached: the next pass re-signs both sides at the room the ledger leaves.
    await mr.rig.increaseTime(LIFE_SECONDS);
    await maker.pass();
    await maker.pass();
    const book = await mr.book(mlGame.gameId);
    console.log(`# the moneyline after the re-sign: ${JSON.stringify(own(book, ml, 1).map((q) => [q.oddsTick, q.remaining]))} ${JSON.stringify(own(book, ml, 0).map((q) => [q.oddsTick, q.remaining]))}`);
    const celtics = own(book, ml, 1);
    expect(celtics.map((q) => [q.oddsTick, q.remaining])).toEqual([[290, '48500']]);
    // Filled whole by cent bets: 48,500 more Celtics risk. If the Bucks win, Flow A loses 128,500 and wins 28,500.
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
