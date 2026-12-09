// The cap never pulls, cancels or blocks a fill. The cap is set to 0.05 USDC, 50,000 units, and the trip is made by
// cent bets against Flow A's spread quotes at 204: each fills 9,600 of its risk. The oracle is the chain's positions,
// the book's literal remainders, and the message's own three numbers read from them at the trip.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { coinText } from '../../src/policy/cap.js';
import { CENT, openReleased, startMakerRig, type EventLine, type GameFixture, type MakerOnRig, type MakerRig, type QuoteOnBook } from './maker.js';

const CROSS_204 = 196;
const CAP = '0.05';
const CAP_UNITS = 50_000n;
const COIN_DECIMALS = 6;
/** The spread at −4 on both sides at −110. */
const MOVED = { market: 'spread' as const, homeLine: -4, awayLine: 4, homeOddsAmerican: -110, awayOddsAmerican: -110, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' };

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
    residual = (await own(game.gameId)).reduce((sum, q) => sum + BigInt(q.remaining), 0n);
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
      const expiry = (await own(game.gameId)).reduce((a, q) => (BigInt(q.expiry) < a ? BigInt(q.expiry) : a), 2n ** 64n);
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
    await maker.pass();
    expect(await own(later.gameId)).toEqual([]);
    const before = (await own(game.gameId)).reduce((sum, q) => sum + BigInt(q.remaining), 0n);
    await cent(game.gameId, 1);
    await maker.pass();
    await maker.pass();
    const after = (await own(game.gameId)).reduce((sum, q) => sum + BigInt(q.remaining), 0n);
    expect(after).toBeLessThanOrEqual(before - 9_600n);
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    const moved = await own(game.gameId);
    console.log(`# the move: ${JSON.stringify(moved.map((q) => [q.lineTicks, q.positionType, q.remaining]))}`);
    expect(moved.every((q) => q.lineTicks === -40)).toBe(true);
    expect(moved.reduce((sum, q) => sum + BigInt(q.remaining), 0n)).toBeLessThanOrEqual(after);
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
