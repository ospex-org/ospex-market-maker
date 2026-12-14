// Its stop is only ever the courier's typed stop. Every stop the maker sends through its courier proxy is read
// there: its answer, its body, and Flow A's budget row in the courier's database just before the courier receives it
// and just after it answers, with nothing else sent between. The stop route is also driven by the test, with an
// order's signature in a stop's place and with the controls beside it.

import { signStop, stopDigest } from '@ospex/rules';
import { recoverAddress, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { databasePool, rigSigner } from './courier.js';
import { MOVED, openReleased, startMakerRig, type MakerOnRig, type MakerRig } from './maker.js';

const OTHER_CHAIN = 1;
const CHAIN_ID = 31337;
const FREE_ANSWERS = ['stopped', 'already stopped'];
/** The courier's words when the signer it recovers is neither the account nor an agent of it, live or former, at the block it read. */
const NOT_THE_ACCOUNTS = "is not the account's over this stop message under the courier's domain, and not its live agent's";
/** A hash the courier holds no order of: one byte repeated. */
const NOT_HELD: Hex = `0x${'ab'.repeat(32)}`;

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
      expect((b.orderHashes as string[]).length).toBeGreaterThan(0);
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

  it("an order's signature offered as a stop, the chain readable: it recovers an address that is not Flow A's, the courier refuses it BAD_SIGNATURE as neither the account's nor an agent's, and writes no stop message and no stop; beside it, Flow A's stop for another account and Flow A's stop under another relay's domain are refused the same way, and Flow A's own stop of a hash the courier does not hold is refused UNKNOWN_ORDER with no stop written", async () => {
    const game = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const q = (await mr.book(game.gameId)).find((x) => x.account.toLowerCase() === mr.account.toLowerCase());
    if (q === undefined) throw new Error('no quote of Flow A');
    const hashes: Hex[] = [q.orderHash];
    const relay = mr.rig.addresses.relay;
    const stranger = mr.rig.accounts.stranger.address;
    const signer = rigSigner(mr.rig.accounts.maker);
    const orderSignature = String((await mr.record(q.orderHash)).signature) as Hex;
    const recovered = await recoverAddress({ hash: stopDigest(mr.account, hashes, CHAIN_ID, relay), signature: orderSignature });
    const before = await written([...hashes, NOT_HELD]);

    const asOrder = await postStop({ account: mr.account, orderHashes: hashes, signature: orderSignature });
    const otherAccount = await postStop({ account: stranger, orderHashes: hashes, signature: await signStop(stranger, hashes, CHAIN_ID, relay, signer) });
    const otherDomain = await postStop({ account: mr.account, orderHashes: hashes, signature: await signStop(mr.account, hashes, CHAIN_ID, mr.rig.addresses.otherRelay, signer) });
    const refusals = [asOrder, otherAccount, otherDomain];
    console.log(`# the order's signature as a stop recovers ${recovered}; the refusals ${JSON.stringify(refusals.map((r) => [r.status, r.body]))}`);
    expect(recovered.toLowerCase()).not.toBe(mr.account.toLowerCase());
    expect(refusals.map((r) => [r.status, r.body.code])).toEqual([
      [422, 'BAD_SIGNATURE'],
      [422, 'BAD_SIGNATURE'],
      [422, 'BAD_SIGNATURE'],
    ]);
    expect(refusals.filter((r) => !JSON.stringify(r.body).includes(NOT_THE_ACCOUNTS))).toEqual([]);
    expect(await written([...hashes, NOT_HELD])).toEqual(before);
    expect((await mr.record(q.orderHash)).ended).toBeNull();

    const unknown = await postStop({ account: mr.account, orderHashes: [NOT_HELD], signature: await signStop(mr.account, [NOT_HELD], CHAIN_ID, relay, signer) });
    console.log(`# Flow A's stop of a hash the courier does not hold: ${unknown.status} ${JSON.stringify(unknown.body)}`);
    expect(unknown.status).toBe(200);
    expect(unknown.body.results).toMatchObject([{ orderHash: NOT_HELD, code: 'UNKNOWN_ORDER' }]);
    expect((await written([...hashes, NOT_HELD])).stops).toBe(before.stops);
    expect((await mr.record(q.orderHash)).ended).toBeNull();
  });
});

/** The courier's stop messages, every account's, and its stop rows for the hashes given. */
async function written(hashes: readonly Hex[]): Promise<{ messages: number; stops: number }> {
  const messages = await pool.query('SELECT count(*)::int AS n FROM stop_messages');
  const stops = await pool.query('SELECT count(*)::int AS n FROM stops WHERE hash = ANY($1)', [hashes.map((h) => h.toLowerCase())]);
  return { messages: Number((messages.rows[0] as { n: number }).n), stops: Number((stops.rows[0] as { n: number }).n) };
}

describe("the start's stops after a post the courier never received", () => {
  it("a quote's post blocked before the courier, unexpired and at the current version, then a restart with no shutdown: the start's stops name the quotes the courier carries and neither of the two it never received; those two are absent from the courier, and Flow A's budget row is the same before and after each start stop", async () => {
    const mine = (q: { account: string }): boolean => q.account.toLowerCase() === mr.account.toLowerCase();
    const carried = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    await maker.pass();
    const control = (await mr.book(carried.gameId)).filter(mine).map((q) => q.orderHash.toLowerCase());
    expect(control).toHaveLength(2);
    const lost = await mr.tiedGame({ odds: { moneyline: null, total: null } });
    const posts = mr.courier.seen.length;
    mr.courier.once('POST', '/v1/orders', { block: true });
    mr.courier.once('POST', '/v1/orders', { block: true });
    await maker.pass();
    const blocked = mr.courier.seen.flatMap((s, i) => (i >= posts && s.method === 'POST' && s.path === '/v1/orders' ? [[(mr.courier.bodies[i] as { order: { gameId: string } }).order.gameId, s.status, s.taken]] : []));
    expect(blocked).toEqual([
      [lost.gameId.toString(), 0, 'block'],
      [lost.gameId.toString(), 0, 'block'],
    ]);
    const { splitNonce } = await import('@ospex/rules');
    const matching = mr.rig.abis.OspexMatching;
    if (matching === undefined) throw new Error('no matching contract ABI on the rig');
    const version = await mr.rig.read<bigint>(mr.rig.addresses.matching, matching, 's_version', [mr.account]);
    const now = await mr.rig.time();
    const held = maker.state().reservations.filter((s) => s.gameId === lost.gameId);
    expect(held.map((s) => s.state)).toEqual(['unresolved', 'unresolved']);
    for (const s of held) {
      expect(s.expiry).toBeGreaterThan(now);
      expect(splitNonce(s.nonce).version).toBe(version);
    }
    const never = held.map((s) => s.orderHash.toLowerCase());
    maker = await mr.restart(maker);
    expect(maker.memory.signatures.size).toBe(0);
    const from = mr.courier.seen.length;
    const at = mr.events(maker).length;
    const stopsFrom = rows.length;
    const report = await maker.pass();
    const named = mr.courier.seen.flatMap((s, i) => (i >= from && s.method === 'POST' && s.path === '/v1/stops' ? (mr.courier.bodies[i] as { orderHashes: string[] }).orderHashes.map((h) => h.toLowerCase()) : []));
    console.log(`# the start's stops after the lost posts: ${JSON.stringify({ report, named, never, answers: rows.slice(stopsFrom).map((r) => r.results.map((x) => x.status)) })}`);
    expect(report.kind).toBe('complete');
    expect(mr.events(maker).slice(at).filter((e) => e.kind === 'startStops')).toMatchObject([{ state: 'read' }]);
    expect(named).toEqual(expect.arrayContaining(control));
    expect(named.filter((h) => never.includes(h))).toEqual([]);
    expect(rows.length).toBeGreaterThan(stopsFrom);
    for (const r of rows.slice(stopsFrom)) {
      for (const x of r.results) expect(FREE_ANSWERS).toContain(x.status);
      expect(r.after).toBe(r.before);
    }
    const lookups = mr.courier.seen.flatMap((s, i) => (i >= from && s.method === 'GET' && never.some((h) => s.path === `/v1/orders/${h}`) ? [[s.path, s.status]] : []));
    expect(lookups.map(([, status]) => status)).toEqual([404, 404]);
    for (const h of never) expect(await mr.record(h)).toMatchObject({ code: 'UNKNOWN_ORDER' });
    expect((await mr.book(lost.gameId)).filter(mine)).toEqual([]);
    expect(maker.state().reservations.filter((s) => s.gameId === lost.gameId).map((s) => s.state)).toEqual(['unresolved', 'unresolved']);
  });
});
