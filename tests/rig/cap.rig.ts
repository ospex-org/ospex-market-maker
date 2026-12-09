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

const DIME = 100_000n;
/** What a cent of the taker's fills of a quote at 204: 96 lots of 100. */
const A_CENT_AT_204 = 9_600n;
/** A dime quote at 204 after a cent has filled it. */
const DIME_LESS_A_CENT = DIME - A_CENT_AT_204;
/** How far before a quote's expiry its renewal is driven: within one pass of it at the rig's tick, as the renewals above. */
const BEFORE_EXPIRY = 1n;
const LINE = -35;

describe('the frozen budget on a same-market post, on a rig of its own: room that a fill on the other side frees is never added', () => {
  beforeAll(async () => {
    await mr.close();
    mr = await startMakerRig('mm_cap_frozen');
    maker = await openReleased(mr, { cap: CAP });
  });

  const orderOf = (e: EventLine): { gameId?: unknown; positionType?: unknown; riskAmount?: unknown } => (e.order ?? {}) as { gameId?: unknown; positionType?: unknown; riskAmount?: unknown };

  function signedOn(from: number, gameId: bigint, side: 0 | 1): EventLine[] {
    return mr.events(maker).slice(from).filter((e) => e.kind === 'quoteSigned' && String(orderOf(e).gameId) === gameId.toString() && Number(orderOf(e).positionType) === side);
  }

  function postsOn(from: number, gameId: bigint, side: 0 | 1): number {
    return mr.courier.seen.filter((s, i) => {
      const order = (mr.courier.bodies[i] as { order?: { gameId?: unknown; positionType?: unknown } } | undefined)?.order;
      return i >= from && s.method === 'POST' && s.path === '/v1/orders' && String(order?.gameId) === gameId.toString() && Number(order?.positionType) === side;
    }).length;
  }

  /** Drives the maker as `drive` says, then reads that side A got no signature, no post and no quote, and that B stands at 90,400. */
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
    const g = await mr.tiedGame({ odds: { moneyline: null, total: null } });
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

    await nothingOnA(g.gameId, 'two passes after the cent', async () => {
      await maker.pass();
      await maker.pass();
    });
    maker = await mr.restart(maker, { cap: CAP });
    await nothingOnA(g.gameId, 'a clean restart, then two passes', async () => {
      await maker.pass();
      await maker.pass();
    });
    const lines = mr.events(maker).length;
    await nothingOnA(g.gameId, 'the renewal of B', async () => {
      const expiry = (await own(g.gameId)).reduce((a, q) => (BigInt(q.expiry) < a ? BigInt(q.expiry) : a), 2n ** 64n);
      await mr.rig.increaseTime(expiry - (await mr.rig.time()) - BEFORE_EXPIRY);
      await mr.rig.mine(1);
      await maker.pass();
      await maker.pass();
    });
    expect(signedOn(lines, g.gameId, 1).map((e) => BigInt(String(orderOf(e).riskAmount)))).toEqual([DIME_LESS_A_CENT]);
  });
});
