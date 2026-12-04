// The courier client against the real courier at its pin, started as its own process on the courier's rig (its chain,
// its node proxy and a throwaway database). Every answer here is the courier's own, or the courier's own changed by
// the tests' loopback proxy where a case says so. Each refusal is paired with an acceptance of the same route. The
// chain's clock moves only where a case moves it, and the case that closes the game's bets is the file's last.

import { ORDER_TYPES, orderDomain, orderHash, signOrder, signStop, STOP_TYPES, stopDomain, type OspexOrder } from '@ospex/rules';
import { getAddress, hashTypedData, type Abi, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ChainNode, readSet } from '../../src/chain/index.js';
import { CourierClient, marketKeyOf, setDifferences } from '../../src/courier/index.js';
import { orderToWire } from '../../src/courier/record.js';
import { Url } from '../../src/settings/index.js';
import { rigSigner, startStack, type RigAccount, type Stack } from './courier.js';
import { rawCall } from './chain.js';
import { startHttpProxy, type HttpProxy } from './httpproxy.js';

const CHAIN = 31337;

let stack: Stack;
let proxy: HttpProxy;
let client: CourierClient;
let viaProxy: CourierClient;
let maker: RigAccount;
let taker: RigAccount;
let nonce = 50_000n;

beforeAll(async () => {
  stack = await startStack('mm_courier');
  proxy = await startHttpProxy(stack.courier.url);
  const options = { timeoutMs: 30_000, chainId: CHAIN, matching: stack.rig.addresses.matching };
  client = new CourierClient({ url: new Url(stack.courier.url), ...options });
  viaProxy = new CourierClient({ url: new Url(proxy.url), ...options });
  maker = stack.rig.accounts.maker;
  taker = stack.rig.accounts.taker;
});
afterAll(async () => {
  await proxy?.close();
  await stack?.close();
});

/** An order of `who` on the rig's game: the moneyline, a stake of 100 lots, an hour to run, a fresh nonce; `fields` over those. */
async function orderOf(who: RigAccount, fields: Partial<OspexOrder> = {}): Promise<OspexOrder> {
  const order: OspexOrder = {
    account: getAddress(who.address),
    gameId: stack.rig.gameId,
    scorer: stack.rig.addresses.moneyline,
    lineTicks: 0,
    positionType: 0,
    oddsTick: 200,
    riskAmount: 10_000n,
    nonce: nonce++,
    expiry: (await stack.rig.time()) + 3_600n,
    minFill: 0n,
    ...fields,
  };
  // The addresses checksummed, as the client reads every address back.
  return { ...order, scorer: getAddress(order.scorer) };
}

interface Signed {
  order: OspexOrder;
  signature: Hex;
  hash: Hex;
}

/** Signed through the rules, as the maker signs. */
async function signed(who: RigAccount, order: OspexOrder): Promise<Signed> {
  const signature = await signOrder(order, CHAIN, stack.rig.addresses.matching, rigSigner(who));
  return { order, signature, hash: orderHash(order, CHAIN, stack.rig.addresses.matching).toLowerCase() as Hex };
}

/** Signed by `who`'s key directly, past the rules' own checks: an order the rules would refuse to sign. */
async function byHand(who: RigAccount, order: OspexOrder): Promise<Signed> {
  const typed = { domain: orderDomain(CHAIN, stack.rig.addresses.matching), types: ORDER_TYPES, primaryType: 'OspexOrder', message: order } as const;
  return { order, signature: await who.signTypedData(typed), hash: hashTypedData(typed as never).toLowerCase() as Hex };
}

const stopOf = (who: RigAccount, hashes: Hex[]) => signStop(getAddress(who.address), hashes, CHAIN, stack.rig.addresses.relay, rigSigner(who));

describe('status', () => {
  it("the courier's set is the set read from the signpost, field by field, and its reporters are the rig's", async () => {
    const a = await client.status();
    expect(a).toMatchObject({ kind: 'status' });
    if (a.kind !== 'status') return;
    const ours = await readSet(new ChainNode({ url: new Url(stack.rig.url), timeoutMs: 20_000, batchSize: 100 }), {
      chainId: CHAIN,
      signpost: { address: stack.rig.addresses.signpost, entry: stack.rig.bettingEntryId, acceptBuilding: true, addresses: {} },
    });
    expect(ours.kind).toBe('set');
    if (ours.kind !== 'set') return;
    expect(setDifferences(a.set, ours.set, stack.rig.addresses.signpost)).toEqual([]);
    expect(a.reporters).toEqual(stack.rig.addresses.reporters.map((r) => getAddress(r)));
    // The control fails where it should: another signpost is a difference.
    expect(setDifferences(a.set, ours.set, stack.rig.addresses.relay)).toEqual(['signpost']);
  });
});

describe('a post', () => {
  it('admitted; the same again, onRecord and resting; the same order first posted as a bet, refused 409 ROLE_CONFLICT', async () => {
    const q = await signed(maker, await orderOf(maker));
    const first = await client.post('rest', q.order, q.signature);
    expect(first).toMatchObject({ kind: 'admitted', status: 201, record: { orderHash: q.hash, role: 'rest', state: 'resting', order: q.order, ended: null } });
    const again = await client.post('rest', q.order, q.signature);
    expect(again).toMatchObject({ kind: 'onRecord', status: 200, record: { orderHash: q.hash, state: 'resting' } });
    if (first.kind === 'admitted' && again.kind === 'onRecord') expect(again.record.recordNumber).toBe(first.record.recordNumber);
    // A bet on a line where nothing rests, so no Cross is made of it.
    const b = await signed(taker, await orderOf(taker, { scorer: stack.rig.addresses.spread, lineTicks: -995, positionType: 1, expiry: (await stack.rig.time()) + 20n }));
    const raw = await fetch(`${stack.courier.url}/v1/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'take', order: orderToWire(b.order), signature: b.signature }) });
    expect(raw.status).toBe(202);
    expect(await client.post('rest', b.order, b.signature)).toEqual({ kind: 'refused', status: 409, code: 'ROLE_CONFLICT' });
  });

  it('each 422 the rig reaches before the clock moves, from orders built by hand: the code verbatim', async () => {
    const unregistered = stack.rig.account(90);
    const unwritten = await stack.rig.createGame({ startWritten: false });
    const cancelled = await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -500 });
    await stack.rig.write(maker, stack.rig.addresses.matching, stack.rig.abis.OspexMatching as Abi, 'cancelOrder', [cancelled]);
    const cases: Array<[string, Signed]> = [
      ['PRICE_OUT_OF_RANGE', await byHand(maker, await orderOf(maker, { oddsTick: 100 }))],
      ['STAKE_NOT_IN_LOTS', await byHand(maker, await orderOf(maker, { riskAmount: 10_050n }))],
      ['MIN_FILL_ABOVE_STAKE', await byHand(maker, await orderOf(maker, { minFill: 10_100n }))],
      ['UNKNOWN_MARKET_CONTRACT', await byHand(maker, await orderOf(maker, { scorer: stack.rig.addresses.coin }))],
      ['INVALID_LINE', await byHand(maker, await orderOf(maker, { lineTicks: 5 }))],
      ['BAD_SIGNATURE', { ...(await byHand(taker, await orderOf(maker))) }],
      ['NOT_REGISTERED', await byHand(unregistered, await orderOf(unregistered))],
      ['UNKNOWN_GAME', await byHand(maker, await orderOf(maker, { gameId: 999_999n }))],
      ['NO_WRITTEN_START', await byHand(maker, await orderOf(maker, { gameId: unwritten }))],
      ['EXPIRED', await byHand(maker, await orderOf(maker, { expiry: await stack.rig.time() }))],
      ['CANCELLED', await byHand(maker, cancelled)],
    ];
    const answers = [];
    for (const [, s] of cases) answers.push(await client.post('rest', s.order, s.signature));
    expect(answers).toEqual(cases.map(([code]) => ({ kind: 'refused', status: 422, code })));
  });

  it("the account's seventeenth live quote on one side of one market: 422 TOO_MANY_QUOTES, after sixteen admitted", async () => {
    const kinds: string[] = [];
    for (let k = 0; k < 16; k++) {
      const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -600, oddsTick: 180 + k }));
      kinds.push((await client.post('rest', q.order, q.signature)).kind);
    }
    expect(kinds).toEqual(Array(16).fill('admitted'));
    const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -600, oddsTick: 250 }));
    expect(await client.post('rest', q.order, q.signature)).toEqual({ kind: 'refused', status: 422, code: 'TOO_MANY_QUOTES' });
  });

  it("the courier's node failing at its proxy: unresolved, CHAIN_UNREACHABLE; the order's record is then unknown; with the node back, it is admitted", async () => {
    const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -100 }));
    stack.proxy.rule('eth_getBlockByNumber', { kind: 'refuse', code: -32000, message: 'held for the test' });
    let a;
    try {
      a = await client.post('rest', q.order, q.signature);
    } finally {
      stack.proxy.rule('eth_getBlockByNumber', null);
    }
    expect(a).toEqual({ kind: 'unresolved', status: 503, code: 'CHAIN_UNREACHABLE', detail: 'the courier answered HTTP 503 with code "CHAIN_UNREACHABLE"' });
    expect(await client.record(q.hash)).toEqual({ kind: 'unknown', status: 404 });
    expect((await client.post('rest', q.order, q.signature)).kind).toBe('admitted');
  });

  it("the tests' proxy forwards a post and drops the courier's answer: unresolved; the record then finds the order, resting", async () => {
    const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -110 }));
    proxy.once('POST', '/v1/orders', { drop: true });
    expect(await viaProxy.post('rest', q.order, q.signature)).toEqual({ kind: 'unresolved', status: null, code: null, detail: 'no answer from the courier' });
    expect(proxy.seen.at(-1)).toEqual({ method: 'POST', path: '/v1/orders', status: 201, taken: 'drop' });
    expect(await client.record(q.hash)).toMatchObject({ kind: 'record', status: 200, record: { orderHash: q.hash, role: 'rest', state: 'resting', order: q.order } });
  });

  it("the tests' proxy changes the oddsTick of a 201's record: notOurs; the courier's own record holds the order posted", async () => {
    const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -120 }));
    proxy.once('POST', '/v1/orders', { rewrite: (body) => ({ ...(body as object), order: { ...((body as { order: object }).order), oddsTick: q.order.oddsTick + 1 } }) });
    expect(await viaProxy.post('rest', q.order, q.signature)).toMatchObject({ kind: 'notOurs', status: 201, detail: "the record's ten fields are not the order posted" });
    expect(await client.record(q.hash)).toMatchObject({ kind: 'record', record: { order: { oddsTick: q.order.oddsTick } } });
    // Through the proxy untouched, the same order is the courier's record.
    expect((await viaProxy.post('rest', q.order, q.signature)).kind).toBe('onRecord');
  });

  it("an account's 241st admitted post: held, budget account, with the seconds to wait; its first 240 admitted", async () => {
    const who = stack.rig.account(91);
    await stack.rig.fund(who);
    // From here no transaction is sent, so no block is made and the chain's clock, which the budget runs on, stands.
    const T = await stack.rig.time();
    const kinds = new Map<string, number>();
    for (let line = 1; line <= 8; line++) {
      for (const side of [0, 1] as const) {
        for (let k = 0; k < 15; k++) {
          const q = await signed(who, await orderOf(who, { scorer: stack.rig.addresses.spread, lineTicks: -5 * line, positionType: side, oddsTick: 150 + k, riskAmount: 100n, expiry: T + 3_600n }));
          const kind = (await client.post('rest', q.order, q.signature)).kind;
          kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
        }
      }
    }
    expect([...kinds]).toEqual([['admitted', 240]]);
    const last = await signed(who, await orderOf(who, { scorer: stack.rig.addresses.spread, lineTicks: -45, riskAmount: 100n, expiry: T + 3_600n }));
    const held = await client.post('rest', last.order, last.signature);
    expect(held).toMatchObject({ kind: 'held', status: 429, budget: 'account' });
    if (held.kind === 'held') expect(held.retryAfterSeconds).toBeGreaterThan(0);
    expect(await stack.rig.time()).toBe(T);
  });
});

describe('a stop', () => {
  it("stopped, with no hand-off; then already stopped; the record ends stopped", async () => {
    const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -200 }));
    expect((await client.post('rest', q.order, q.signature)).kind).toBe('admitted');
    const signature = await stopOf(maker, [q.hash]);
    expect(await client.stop(maker.address, [q.hash], signature)).toEqual({ kind: 'answered', status: 200, results: [{ hash: q.hash, status: 'stopped', handOff: null }] });
    expect(await client.stop(maker.address, [q.hash], signature)).toEqual({ kind: 'answered', status: 200, results: [{ hash: q.hash, status: 'already stopped', handOff: null }] });
    expect(await client.record(q.hash)).toMatchObject({ kind: 'record', record: { state: 'stopped', ended: 'stopped' } });
  });

  it('stopped ahead, with its original; the order posted after it: 422 STOPPED; its record: stopped ahead', async () => {
    const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -210 }));
    const a = await client.stop(maker.address, [q.hash], await stopOf(maker, [q.hash]), [{ orderHash: q.hash, order: q.order, signature: q.signature }]);
    expect(a).toEqual({ kind: 'answered', status: 200, results: [{ hash: q.hash, status: 'stopped ahead', handOff: null }] });
    expect(await client.post('rest', q.order, q.signature)).toEqual({ kind: 'refused', status: 422, code: 'STOPPED' });
    expect(await client.record(q.hash)).toMatchObject({ kind: 'stoppedAhead', status: 200 });
  });

  it("one hash another account's: refused NOT_YOUR_ORDER; one the courier never saw, with no original: refused UNKNOWN_ORDER; each in the message's order", async () => {
    const theirs = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -220 }));
    expect((await client.post('rest', theirs.order, theirs.signature)).kind).toBe('admitted');
    const never = (await signed(taker, await orderOf(taker, { scorer: stack.rig.addresses.spread, lineTicks: -230 }))).hash;
    const a = await client.stop(taker.address, [theirs.hash, never], await stopOf(taker, [theirs.hash, never]));
    expect(a).toEqual({ kind: 'answered', status: 200, results: [{ hash: theirs.hash, status: 'refused', code: 'NOT_YOUR_ORDER' }, { hash: never, status: 'refused', code: 'UNKNOWN_ORDER' }] });
  });

  it("a message in the account's name signed by a key that is neither it nor its agent: refused whole, 422 BAD_SIGNATURE", async () => {
    const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -240 }));
    expect((await client.post('rest', q.order, q.signature)).kind).toBe('admitted');
    // Signed by the other key directly: the rules' own signer refuses a signature that does not recover to the account.
    const message = { account: getAddress(maker.address), orderHashes: [q.hash] };
    const signature = await taker.signTypedData({ domain: stopDomain(CHAIN, stack.rig.addresses.relay), types: STOP_TYPES, primaryType: 'OspexStop', message });
    expect(await client.stop(maker.address, [q.hash], signature)).toEqual({ kind: 'refused', status: 422, code: 'BAD_SIGNATURE' });
    expect(await client.record(q.hash)).toMatchObject({ kind: 'record', record: { state: 'resting' } });
  });

  it('a stop of 100 hashes is sent and answered, one result a hash; one of 101 is not sent', async () => {
    const hashes: Hex[] = [];
    for (let i = 0; i < 101; i++) hashes.push((await signed(taker, await orderOf(taker, { scorer: stack.rig.addresses.spread, lineTicks: -250 }))).hash);
    const signature = await stopOf(taker, hashes.slice(0, 100));
    const hundred = await client.stop(taker.address, hashes.slice(0, 100), signature);
    expect(hundred.kind).toBe('answered');
    if (hundred.kind === 'answered') expect(hundred.results.map((r) => r.status === 'refused' && r.code)).toEqual(Array(100).fill('UNKNOWN_ORDER'));
    // The rules sign no stop of 101 hashes; the client refuses one before it is sent, whatever signature it carries.
    expect(await client.stop(taker.address, hashes, signature)).toEqual({ kind: 'notSent', detail: '101 hashes; a stop names 1 to 100' });
  });

  it("the tests' proxy serves a result status the courier never sends: unexpected; the courier's own answer to the same stop is a known one", async () => {
    const q = await signed(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -260 }));
    expect((await client.post('rest', q.order, q.signature)).kind).toBe('admitted');
    const signature = await stopOf(maker, [q.hash]);
    proxy.once('POST', '/v1/stops', { rewrite: (body) => ({ ...(body as object), results: (body as { results: object[] }).results.map((r) => ({ ...r, status: 'paused' })) }) });
    expect(await viaProxy.stop(maker.address, [q.hash], signature)).toEqual({ kind: 'unexpected', status: 200, detail: 'stop.results[0].status: a value this client does not know, "paused"' });
    expect(await viaProxy.stop(maker.address, [q.hash], signature)).toEqual({ kind: 'answered', status: 200, results: [{ hash: q.hash, status: 'already stopped', handOff: null }] });
  });
});

describe('the book', () => {
  it("one market: both sides as posted; one side paged by its own cursor, two a page; the block and the final block are the chain's", async () => {
    const market = { scorer: stack.rig.addresses.spread, lineTicks: -300 };
    const posted: Record<'A' | 'B', Hex[]> = { A: [], B: [] };
    const plan: Array<[RigAccount, 0 | 1, number]> = [
      [maker, 0, 190],
      [maker, 0, 200],
      [taker, 0, 210],
      [maker, 1, 205],
    ];
    for (const [who, side, tick] of plan) {
      const q = await signed(who, await orderOf(who, { ...market, positionType: side, oddsTick: tick }));
      expect((await client.post('rest', q.order, q.signature)).kind).toBe('admitted');
      posted[side === 0 ? 'A' : 'B'].push(q.hash);
    }
    // The courier's node serves its final block two below its latest, as a chain whose final block lags its head.
    stack.proxy.finalFollows(2n);
    const both = await client.bookMarket(stack.rig.gameId, market.scorer, market.lineTicks, null).finally(() => stack.proxy.finalFollows(null));
    expect(both.kind).toBe('page');
    if (both.kind !== 'page') return;
    expect(both.final.number).toBe(both.block.number - 2n);
    expect(both.page).toBeNull();
    expect(both.market).toEqual({ ...market, scorer: getAddress(market.scorer), marketKey: marketKeyOf(stack.rig.gameId, market.scorer, market.lineTicks).toLowerCase() });
    expect(new Set(both.sides.A?.quotes.map((q) => q.orderHash))).toEqual(new Set(posted.A));
    expect(both.sides.A).toMatchObject({ endedBy: 'book', next: null, live: 3 });
    expect(both.sides.B?.quotes).toEqual([expect.objectContaining({ orderHash: posted.B[0], account: getAddress(maker.address), positionType: 1, oddsTick: 205, remaining: 10_000n })]);
    // Each account's coin at the book's block, read raw: its balance, and its allowance to the positions contract.
    const coinAt = async (who: RigAccount) => ({
      balance: await rawCall<bigint>(stack.rig, stack.rig.addresses.coin, 'TestCoin', 'balanceOf', [who.address], both.block.number),
      allowance: await rawCall<bigint>(stack.rig, stack.rig.addresses.coin, 'TestCoin', 'allowance', [who.address, stack.rig.addresses.positions], both.block.number),
    });
    const makerCoin = await coinAt(maker);
    const takerCoin = await coinAt(taker);
    // The control: balance and allowance differ for each, so neither stands in for the other.
    expect([makerCoin.balance === makerCoin.allowance, takerCoin.balance === takerCoin.allowance]).toEqual([false, false]);
    expect(both.accounts.get(getAddress(maker.address))).toEqual({ registered: true, ...makerCoin });
    expect(both.accounts.get(getAddress(taker.address))).toEqual({ registered: true, ...takerCoin });
    for (const b of [both.block, both.final]) {
      const onChain = (await stack.rig.rpc('eth_getBlockByNumber', [`0x${b.number.toString(16)}`, false])) as { hash: Hex; timestamp: Hex };
      expect([b.hash, b.time]).toEqual([onChain.hash.toLowerCase(), BigInt(onChain.timestamp)]);
    }
    const first = await client.bookMarket(stack.rig.gameId, market.scorer, market.lineTicks, 'A', null, 2);
    expect(first).toMatchObject({ kind: 'page', page: { side: 'A', limit: 2, endedBy: null } });
    if (first.kind !== 'page' || first.page === null || first.page.next === null) throw new Error('a first page with a cursor');
    expect(Object.keys(first.sides)).toEqual(['A']);
    const second = await client.bookMarket(stack.rig.gameId, market.scorer, market.lineTicks, 'A', first.page.next, 2);
    expect(second).toMatchObject({ kind: 'page', page: { side: 'A', endedBy: 'book', next: null } });
    if (second.kind !== 'page' || second.page === null) return;
    const walked = [...first.page.quotes, ...second.page.quotes].map((q) => q.orderHash);
    expect(walked.length).toBe(3);
    expect(new Set(walked)).toEqual(new Set(posted.A));
  });

  it("the game: every market that holds a live quote, the same walked one a page by the game's cursor", async () => {
    const all = await client.bookGame(stack.rig.gameId);
    expect(all).toMatchObject({ kind: 'page', more: false, next: null, limit: 100 });
    if (all.kind !== 'page') return;
    const line = all.markets.find((m) => m.marketKey === marketKeyOf(stack.rig.gameId, stack.rig.addresses.spread, -300).toLowerCase());
    expect(line?.live).toEqual({ A: { live: 3, boundReached: false, marked: 0 }, B: { live: 1, boundReached: false, marked: 0 } });
    const walked: Hex[] = [];
    let after: { scorer: Address; lineTicks: number } | null = null;
    for (let pages = 0; pages < 200; pages++) {
      const p = await client.bookGame(stack.rig.gameId, after, 1);
      if (p.kind !== 'page') throw new Error(`a page, not ${p.kind}`);
      walked.push(...p.markets.map((m) => m.marketKey));
      if (!p.more) break;
      after = p.next;
    }
    expect(walked).toEqual(all.markets.map((m) => m.marketKey));
  });
});

describe('the last case: the clock moved past the game', () => {
  it('a quote once the game has closed: 422 BETS_CLOSED', async () => {
    await stack.rig.increaseTime(3n * 86_400n);
    await stack.rig.mine(1);
    const q = await byHand(maker, await orderOf(maker, { scorer: stack.rig.addresses.spread, lineTicks: -700 }));
    expect(await client.post('rest', q.order, q.signature)).toEqual({ kind: 'refused', status: 422, code: 'BETS_CLOSED' });
  });
});
