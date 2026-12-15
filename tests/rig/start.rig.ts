// The maker's first start on the rig, with an empty state folder and no journal seeded: held, with nothing signed
// and the hold reported with its id and the one hand step; then the hand step's cancel, final; then "resumed" once,
// naming its hash, and quotes on every market of a tied game. Every signed event comes after the release record.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { postsArrived, startMakerRig, type MakerRig } from './maker.js';

/** Passes run after the release, to show "resumed" is written once. */
const PASSES_AFTER = 2;

let mr: MakerRig;

beforeAll(async () => {
  mr = await startMakerRig('mm_start');
});
afterAll(async () => {
  await mr?.close();
});

describe('the first start', () => {
  it('holds, signs nothing, and reports the hold with its id and the hand step; once the hand step is final, resumes once, naming its hash, and quotes', async () => {
    const game = await mr.tiedGame();
    const arrivedBefore = mr.courier.arrived.length;
    const maker = await mr.open();
    await maker.pass();
    await maker.pass();
    const held = mr.events(maker);
    const started = held.find((e) => e.kind === 'started');
    expect(started).toMatchObject({ records: 'none' });
    const holdId = String(started?.holdId);
    expect(held.filter((e) => e.kind === 'quoteSigned')).toEqual([]);
    expect(held.filter((e) => e.kind === 'recordsLost')).toEqual([expect.objectContaining({ holdId, step: 'ospex-mm v3 cancel-held' })]);
    expect(maker.printed.join('')).toContain(`held: records lost: hold ${holdId}`);
    expect(await mr.book(game.gameId)).toEqual([]);
    const postedWhileHeld = postsArrived(mr, arrivedBefore);

    const step = await mr.handStep(maker);
    expect(step).toMatchObject({ kind: 'sent', holdId, n: 1, broadcast: 'accepted' });
    if (step.kind !== 'sent') return;
    await mr.rig.mine(1);
    await maker.pass();
    for (let i = 0; i < PASSES_AFTER; i++) await maker.pass();

    const lines = mr.events(maker);
    const resumed = lines.filter((e) => e.kind === 'resumed');
    expect(resumed).toEqual([expect.objectContaining({ holdId, txHash: step.txHash })]);
    const releasedAt = lines.findIndex((e) => e.kind === 'holdOperationEnded');
    const firstSigned = lines.findIndex((e) => e.kind === 'quoteSigned');
    expect(releasedAt).toBeGreaterThan(-1);
    expect(firstSigned).toBeGreaterThan(releasedAt);
    const book = await mr.book(game.gameId);
    expect(book.map((q) => [q.lineTicks, q.positionType, q.oddsTick, q.remaining]).sort()).toEqual(
      [
        [-35, 0, 204, '100000'],
        [-35, 1, 204, '100000'],
        [0, 0, 157, '100000'],
        [0, 1, 290, '100000'],
        [2245, 0, 199, '100000'],
        [2245, 1, 208, '100000'],
      ].sort(),
    );
    expect(postedWhileHeld).toBe(0);
    expect(postsArrived(mr, arrivedBefore, { gameId: game.gameId })).toBeGreaterThan(0);
  });
});
