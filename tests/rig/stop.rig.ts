// Its stop is only ever the courier's typed stop. Every stop the maker sends through its courier proxy is read
// there: its answer, its body, and Flow A's budget row in the courier's database just before the courier receives it
// and just after it answers, with nothing else sent between. The stop route is also driven by the test, with an
// order's signature in a stop's place and with the controls beside it.

import { signStop } from '@ospex/rules';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { databasePool, rigSigner } from './courier.js';
import { openReleased, startMakerRig, type MakerOnRig, type MakerRig } from './maker.js';

/** The spread at −4 on both sides at −110: a move from the golden −3.5. */
const MOVED = { market: 'spread' as const, homeLine: -4, awayLine: 4, homeOddsAmerican: -110, awayOddsAmerican: -110, upstreamLastUpdated: '', pollCapturedAt: '', changedAt: '' };
const OTHER_CHAIN = 1;
const CHAIN_ID = 31337;
const FREE_ANSWERS = ['stopped', 'already stopped'];

let mr: MakerRig;
let maker: MakerOnRig;
let pool: ReturnType<typeof databasePool>;

/** Flow A's budget row around each stop the maker sends: before it is forwarded, and after its answer. */
const rows: Array<{ before: string; after: string; results: Array<{ status: string }> }> = [];
let pending: string | null = null;

async function budgetRow(): Promise<string> {
  const r = await pool.query('SELECT budget::text AS budget, budget_at FROM accounts WHERE account = $1', [mr.account.toLowerCase()]);
  return JSON.stringify(r.rows[0] ?? null);
}

beforeAll(async () => {
  mr = await startMakerRig('mm_stop');
  pool = databasePool(mr.stack.databaseUrl);
  mr.courier.beforeForward = async (method, path) => {
    if (method === 'POST' && path === '/v1/stops') pending = await budgetRow();
  };
  mr.courier.afterAnswer = async (method, path, _status, body) => {
    if (method !== 'POST' || path !== '/v1/stops' || pending === null) return;
    rows.push({ before: pending, after: await budgetRow(), results: (body as { results?: Array<{ status: string }> } | null)?.results ?? [] });
    pending = null;
  };
  maker = await openReleased(mr);
});
afterAll(async () => {
  await pool?.end();
  await mr?.close();
});

async function postStop(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${mr.stack.courier.url}/v1/stops`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.19.9.9' }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("the maker's stops", () => {
  it("a move, a re-sign and a shutdown: every stop answered 'stopped' or 'already stopped', and Flow A's budget row the same before and after each", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    await mr.serve(game.key, { spread: MOVED });
    await maker.pass();
    const expiry = BigInt((await mr.book(game.gameId)).find((q) => q.account.toLowerCase() === mr.account.toLowerCase())?.expiry ?? '0');
    await mr.rig.increaseTime(expiry - (await mr.rig.time()) - 1n);
    await mr.rig.mine(1);
    await maker.pass();
    await mr.rig.mine(1);
    await maker.pass();
    expect((await mr.book(game.gameId)).filter((q) => q.account.toLowerCase() === mr.account.toLowerCase())).toHaveLength(2);
    await maker.shutdown();
    maker = await mr.restart(maker);
    await maker.pass();
    console.log(`# the stops: ${rows.length}; their answers: ${JSON.stringify(rows.map((r) => r.results.map((x) => x.status)))}`);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const r of rows) {
      expect(r.results.length).toBeGreaterThan(0);
      for (const x of r.results) expect(FREE_ANSWERS).toContain(x.status);
      expect(r.after).toBe(r.before);
    }
  });

  it('every stop the maker sent names only hashes the courier carries for Flow A, and none carries an original', async () => {
    const bodies = mr.courier.seen.flatMap((s, i) => (s.method === 'POST' && s.path === '/v1/stops' ? [mr.courier.bodies[i] as Record<string, unknown>] : []));
    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) {
      expect(Object.keys(b).sort()).toEqual(['account', 'orderHashes', 'signature']);
      for (const h of b.orderHashes as string[]) {
        const record = await mr.record(h);
        expect(String((record.order as { account: string }).account).toLowerCase()).toBe(mr.account.toLowerCase());
      }
    }
  });

  it("an order's signature offered as a stop is refused BAD_SIGNATURE and records no stop; so is a stop signed for another chain; the stop typed and signed for this one stops it, and sent again is 'already stopped'", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const q = (await mr.book(game.gameId)).find((x) => x.account.toLowerCase() === mr.account.toLowerCase());
    if (q === undefined) throw new Error('no quote of Flow A');
    const hashes: Hex[] = [q.orderHash];
    const orderSignature = String((await mr.record(q.orderHash)).signature) as Hex;
    const asOrder = await postStop({ account: mr.account, orderHashes: hashes, signature: orderSignature });
    expect([asOrder.status, asOrder.body.code]).toEqual([422, 'BAD_SIGNATURE']);
    expect((await mr.record(q.orderHash)).ended).toBeNull();
    const signer = rigSigner(mr.rig.accounts.maker);
    const otherChain = await postStop({ account: mr.account, orderHashes: hashes, signature: await signStop(mr.account, hashes, OTHER_CHAIN, mr.rig.addresses.relay, signer) });
    expect([otherChain.status, otherChain.body.code]).toEqual([422, 'BAD_SIGNATURE']);
    expect((await mr.record(q.orderHash)).ended).toBeNull();
    const typed = { account: mr.account, orderHashes: hashes, signature: await signStop(mr.account, hashes, CHAIN_ID, mr.rig.addresses.relay, signer) };
    const stopped = await postStop(typed);
    expect(stopped.status).toBe(200);
    expect((stopped.body.results as Array<{ status: string }>).map((r) => r.status)).toEqual(['stopped']);
    expect((await mr.record(q.orderHash)).ended).toBe('stopped');
    const again = await postStop(typed);
    expect((again.body.results as Array<{ status: string }>).map((r) => r.status)).toEqual(['already stopped']);
  });
});
