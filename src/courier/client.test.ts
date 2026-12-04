// The courier client against a scripted courier on the loopback (simulated: no courier behind it). Each case serves
// one exact answer, in the courier's wire shape, and checks the type the client gave it: a record held to the order
// posted, a stop's results held to the hashes asked, every code where the contract puts it, every 5xx and every lost
// answer unresolved, and anything this client does not know unexpected. The real courier's answers are the rig's
// (tests/rig/courier.rig.ts).

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { orderHash, type OspexOrder } from '@ospex/rules';
import { getAddress, keccak256, toBytes, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { Url } from '../settings/index.js';
import { marketKeyOf } from './book.js';
import { CourierClient } from './client.js';
import { BET_ONLY, ORDER_REFUSALS, STOP_HASH_REFUSALS, STOP_REFUSALS } from './codes.js';
import { orderToWire, REST_STATES } from './record.js';
import { setDifferences } from './status.js';

const h = (label: string): Hex => keccak256(toBytes(label));
const address = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, '0')}`);

const CHAIN_ID = 31337;
const MATCHING = address(0xa1);
const ACCOUNT = address(0xb1);
const SCORER = address(0xc1);
const ORDER: OspexOrder = { account: ACCOUNT, gameId: 7n, scorer: SCORER, lineTicks: 0, positionType: 0, oddsTick: 200, riskAmount: 10_000n, nonce: 1_000n, expiry: 2_000_000_000n, minFill: 0n };
const HASH = orderHash(ORDER, CHAIN_ID, MATCHING).toLowerCase() as Hex;
const SIGNATURE = `0x${'ab'.repeat(64)}1b` as Hex;
/** A path that stands for a secret in the courier's address: no answer may carry it. */
const SECRET_PATH = '/made-up-key-0123456789';

function recordWire(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    orderHash: HASH,
    role: 'rest',
    state: 'resting',
    recordNumber: 3,
    receivedAt: '2026-12-03T23:00:00.000Z',
    receivedBlock: { number: '91', hash: h('block 91') },
    chainTime: '1764802800',
    order: orderToWire(ORDER),
    signature: SIGNATURE,
    marketKey: marketKeyOf(ORDER.gameId, ORDER.scorer, ORDER.lineTicks),
    ended: null,
    endedAt: null,
    endedBlock: null,
    ...over,
  };
}

interface Seen {
  method: string;
  path: string;
  body: string;
}
type Reply = { status: number; body?: unknown; raw?: string; headers?: Record<string, string> } | 'drop' | 'cut' | 'silent';

/**
 * The courier's routes at its pin, by method and path under the base. A case names the one request it answers, by
 * method, path and query, on one of these routes. Any other request is answered as the courier answers it, 404
 * NOT_FOUND, whatever the case planned: a case passes only if the client makes the case's own request.
 */
const ROUTES: ReadonlyArray<readonly [string, RegExp]> = [
  ['GET', /^\/v1\/status$/],
  ['GET', /^\/v1\/book\?/],
  ['POST', /^\/v1\/orders$/],
  ['POST', /^\/v1\/stops$/],
  ['GET', /^\/v1\/orders\/[^/?]+$/],
];
const DOOR = 'POST /v1/orders';
const STOPS = 'POST /v1/stops';
const STATUS = 'GET /v1/status';
const RECORD = `GET /v1/orders/${HASH}`;
const GAME_PAGE = 'GET /v1/book?gameId=7&limit=2';
const marketRoute = (side: 'A' | 'B' | null, rest = '&limit=50') => `GET /v1/book?gameId=7&scorer=${SCORER}&lineTicks=0${side === null ? '' : `&side=${side}`}${rest}`;

let reply: (seen: Seen) => Reply = () => ({ status: 500 });
let asked: { method: string; path: string } | null = null;
let seen: Seen[] = [];
let base = '';
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    const s: Seen = { method: req.method ?? '', path: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') };
    seen.push(s);
    const r: Reply = asked !== null && s.method === asked.method && s.path === `${SECRET_PATH}${asked.path}` ? reply(s) : { status: 404, body: { error: 'Not found.', code: 'NOT_FOUND' } };
    if (r === 'silent') return;
    if (r === 'drop') {
      res.socket?.destroy();
      return;
    }
    if (r === 'cut') {
      res.writeHead(201, { 'content-type': 'application/json', 'content-length': '400' });
      res.write('{"orderHash":"0x');
      setTimeout(() => res.socket?.destroy(), 20);
      return;
    }
    res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) });
    res.end(r.raw ?? (r.body === undefined ? '' : JSON.stringify(r.body)));
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${SECRET_PATH}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  seen = [];
  asked = null;
});

const client = (timeoutMs = 5_000) => new CourierClient({ url: new Url(base), timeoutMs, chainId: CHAIN_ID, matching: MATCHING });
const serve = (request: string, r: Reply | ((s: Seen) => Reply)) => {
  const [method = '', path = ''] = request.split(' ');
  if (!ROUTES.some(([m, p]) => m === method && p.test(path))) throw new Error(`${request}: not a route of the courier's`);
  asked = { method, path };
  reply = typeof r === 'function' ? r : () => r;
};
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}): Reply => ({ status, body: { error: 'A sentence for a person.', code, ...extra } });

describe('post', () => {
  it('sends the role, the ten fields as the wire writes them, and the signature, once, to the door', async () => {
    serve(DOOR, { status: 201, body: recordWire() });
    expect(await client().post('rest', ORDER, SIGNATURE)).toMatchObject({ kind: 'admitted', status: 201 });
    expect(seen.map((s) => [s.method, s.path])).toEqual([['POST', `${SECRET_PATH}/v1/orders`]]);
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({ role: 'rest', order: orderToWire(ORDER), signature: SIGNATURE });
  });

  it('the probe pair: the record with its keys in another order is admitted; with one key renamed it is unexpected', async () => {
    const reversed = Object.fromEntries(Object.entries(recordWire()).reverse());
    serve(DOOR, { status: 201, body: reversed });
    const a = await client().post('rest', ORDER, SIGNATURE);
    expect(a.kind).toBe('admitted');
    if (a.kind === 'admitted') expect(a.record).toMatchObject({ orderHash: HASH, role: 'rest', state: 'resting', order: ORDER, recordNumber: 3, chainTime: 1764802800n, receivedBlock: { number: 91n } });
    const { orderHash: _gone, ...rest } = recordWire();
    serve(DOOR, { status: 201, body: { ...rest, order_hash: HASH } });
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'unexpected', status: 201, detail: 'record: no orderHash' });
  });

  it('a 200 in each state a quote can have is onRecord, its first end kept', async () => {
    for (const state of REST_STATES) {
      serve(DOOR, { status: 200, body: recordWire({ state, ended: state === 'resting' ? null : state }) });
      const a = await client().post('rest', ORDER, SIGNATURE);
      expect(a.kind, state).toBe('onRecord');
      if (a.kind === 'onRecord') expect(a.record.ended).toBe(state === 'resting' ? null : state);
    }
  });

  it("a new record not resting, a state or end outside the lists, a state and end that disagree, a bet's state, and a 202 are unexpected", async () => {
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ state: 'stopped', ended: 'stopped' }, 201, 'a new record in state "stopped"'],
      [{ state: 'paused' }, 200, 'record.state: a value this client does not know, "paused"'],
      [{ state: 'stopped', ended: 'swept' }, 200, 'record.ended: a value this client does not know, "swept"'],
      [{ state: 'resting', ended: 'filled' }, 200, 'record.state: "resting" with ended "filled"'],
      [{ state: 'queued' }, 200, 'record.state: a value this client does not know, "queued"'],
    ];
    for (const [over, status, detail] of cases) {
      serve(DOOR, { status, body: recordWire(over) });
      expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'unexpected', status, detail });
    }
    serve(DOOR, { status: 202, body: recordWire() });
    expect((await client().post('rest', ORDER, SIGNATURE)).kind).toBe('unexpected');
  });

  it("notOurs: a record for another hash, one with a field changed, and one under the bet's role", async () => {
    serve(DOOR, { status: 201, body: recordWire({ orderHash: h('another order') }) });
    expect(await client().post('rest', ORDER, SIGNATURE)).toMatchObject({ kind: 'notOurs', status: 201, detail: 'the record is for another hash' });
    serve(DOOR, { status: 201, body: recordWire({ order: { ...orderToWire(ORDER), oddsTick: 201 } }) });
    expect(await client().post('rest', ORDER, SIGNATURE)).toMatchObject({ kind: 'notOurs', status: 201, detail: "the record's ten fields are not the order posted" });
    serve(DOOR, { status: 200, body: recordWire({ role: 'take', state: 'queued', turn: 'waiting', cross: null }) });
    expect(await client().post('rest', ORDER, SIGNATURE)).toMatchObject({ kind: 'notOurs', status: 200, detail: "the record's role is take" });
  });

  it("each refusal of the door at its own status is refused, the code verbatim; at another status, a code not the door's, or one unknown, it is unexpected", async () => {
    expect(ORDER_REFUSALS.size).toBe(23);
    for (const [code, status] of ORDER_REFUSALS) {
      serve(DOOR, refusal(status, code));
      expect(await client().post('rest', ORDER, SIGNATURE), code).toEqual({ kind: 'refused', status, code });
      const other = status === 422 ? 400 : 422;
      serve(DOOR, refusal(other, code));
      expect((await client().post('rest', ORDER, SIGNATURE)).kind, `${code} at ${other}`).toBe('unexpected');
    }
    for (const code of ['NOT_YOUR_ORDER', 'AGENT_NOT_LIVE', 'MADE_UP_CODE']) {
      serve(DOOR, refusal(422, code));
      expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'unexpected', status: 422, detail: `HTTP 422 with code "${code}"` });
    }
  });

  it("the bet's codes on a quote are unexpected, whatever their status", async () => {
    const statuses: Record<string, number> = { ABOVE_CAP: 422, EXPIRY_TOO_FAR: 422, QUEUE_FULL: 503, NOT_TAKING_BETS: 503 };
    for (const code of BET_ONLY) {
      serve(DOOR, refusal(statuses[code] as number, code));
      expect(await client().post('rest', ORDER, SIGNATURE), code).toEqual({ kind: 'unexpected', status: statuses[code], detail: `a bet's code on a quote, ${code}` });
    }
  });

  it('every 5xx is unresolved: NODE_UNUSABLE and DATABASE_UNREADABLE with their codes, whatever their words; a code this client does not know is not kept', async () => {
    serve(DOOR, refusal(503, 'NODE_UNUSABLE', { error: 'Nothing was recorded.' }));
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'unresolved', status: 503, code: 'NODE_UNUSABLE', detail: 'the courier answered HTTP 503 with code "NODE_UNUSABLE"' });
    serve(DOOR, refusal(503, 'DATABASE_UNREADABLE', { retryAfterSeconds: 1 }));
    expect(await client().post('rest', ORDER, SIGNATURE)).toMatchObject({ kind: 'unresolved', status: 503, code: 'DATABASE_UNREADABLE' });
    for (const status of [500, 502, 503, 504, 599]) {
      serve(DOOR, { status, raw: '<html>gateway</html>' });
      expect(await client().post('rest', ORDER, SIGNATURE), String(status)).toEqual({ kind: 'unresolved', status, code: null, detail: `the courier answered HTTP ${status}` });
    }
    serve(DOOR, refusal(503, 'MADE_UP_CODE'));
    expect(await client().post('rest', ORDER, SIGNATURE)).toMatchObject({ kind: 'unresolved', status: 503, code: null });
  });

  it("held: a budget, with its seconds; the address's minute, with its header; a budget this client does not know is unexpected", async () => {
    serve(DOOR, refusal(429, 'RATE_LIMIT_EXCEEDED', { budget: 'account', retryAfterSeconds: 5 }));
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'held', status: 429, budget: 'account', retryAfterSeconds: 5 });
    serve(DOOR, refusal(429, 'RATE_LIMIT_EXCEEDED', { budget: 'courier', retryAfterSeconds: 60 }));
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'held', status: 429, budget: 'courier', retryAfterSeconds: 60 });
    serve(DOOR, { ...(refusal(429, 'RATE_LIMIT_EXCEEDED') as { status: number; body: unknown }), headers: { 'retry-after': '7' } });
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'held', status: 429, budget: 'address', retryAfterSeconds: 7 });
    serve(DOOR, refusal(429, 'RATE_LIMIT_EXCEEDED', { budget: 'game', retryAfterSeconds: 5 }));
    expect((await client().post('rest', ORDER, SIGNATURE)).kind).toBe('unexpected');
  });

  it("no answer is unresolved: a dropped connection, an answer cut off, a timeout and a body that is not JSON; no detail names the courier's address", async () => {
    const answers = [];
    serve(DOOR, 'drop');
    answers.push(await client().post('rest', ORDER, SIGNATURE));
    serve(DOOR, 'cut');
    answers.push(await client().post('rest', ORDER, SIGNATURE));
    serve(DOOR, 'silent');
    answers.push(await client(300).post('rest', ORDER, SIGNATURE));
    serve(DOOR, { status: 201, raw: 'not json' });
    answers.push(await client().post('rest', ORDER, SIGNATURE));
    expect(answers).toEqual([
      { kind: 'unresolved', status: null, code: null, detail: 'no answer from the courier' },
      { kind: 'unresolved', status: 201, code: null, detail: "the courier's answer (HTTP 201) was cut off" },
      { kind: 'unresolved', status: null, code: null, detail: 'the courier did not answer in time' },
      { kind: 'unresolved', status: 201, code: null, detail: "the courier's answer (HTTP 201) is not JSON" },
    ]);
    expect(JSON.stringify(answers)).not.toContain('made-up-key');
    expect(JSON.stringify(answers)).not.toContain('127.0.0.1');
  });

  it("a fetch that fails with the courier's URL in its cause: unresolved, and neither the URL nor the error's own words in it", async () => {
    const failing: typeof fetch = async (input) => {
      throw new TypeError('fetch failed', { cause: new Error(`connect ECONNREFUSED ${String(input)}`) });
    };
    const c = new CourierClient({ url: new Url(base), timeoutMs: 5_000, chainId: CHAIN_ID, matching: MATCHING, fetch: failing });
    const answers = [await c.post('rest', ORDER, SIGNATURE), await c.record(HASH), await c.status()];
    expect(JSON.stringify(answers)).not.toContain('made-up-key');
    expect(JSON.stringify(answers)).not.toContain('ECONNREFUSED');
    expect(answers).toEqual(Array.from({ length: 3 }, () => ({ kind: 'unresolved', status: null, code: null, detail: 'no answer from the courier' })));
  });

  it('a redirect is no answer: a 307 from the door back to the door is unresolved, and the order is sent once', async () => {
    serve(DOOR, (s) => (seen.length === 1 ? { status: 307, headers: { location: s.path } } : { status: 201, body: recordWire() }));
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'unresolved', status: null, code: null, detail: 'no answer from the courier' });
    expect(seen.map((s) => [s.method, s.path])).toEqual([['POST', `${SECRET_PATH}/v1/orders`]]);
  });

  it("a body over the courier's 8,192 bytes is not sent; one of exactly 8,192 is", async () => {
    serve(DOOR, { status: 201, body: recordWire() });
    const frame = JSON.stringify({ role: 'rest', order: orderToWire(ORDER), signature: '' }).length;
    const exact = `0x${'a'.repeat(8_192 - frame - 2)}` as Hex;
    expect((await client().post('rest', ORDER, exact)).kind).toBe('admitted');
    expect(seen[0]?.body.length).toBe(8_192);
    expect(await client().post('rest', ORDER, `${exact}a` as Hex)).toEqual({ kind: 'notSent', detail: "the body is 8193 bytes, over the courier's 8192" });
    expect(seen.length).toBe(1);
  });
});

describe('stop', () => {
  const A = h('quote a');
  const B = h('quote b');
  const C = h('quote c');
  const TX = h('a transaction');
  const BET = h('a bet');
  const results = (rows: unknown[], account: string = ACCOUNT) => ({ status: 200, body: { account, results: rows } });

  it('answered: one result a hash, in the order asked; no hand-off is null; an uncertain one has no block; a pending one has its block, number and hash', async () => {
    serve(STOPS,
      results([
        { orderHash: A, status: 'stopped' },
        { orderHash: B, status: 'already stopped', handOff: { txHash: TX, state: 'uncertain', bet: BET } },
        { orderHash: C, status: 'stopped', handOff: { txHash: TX, state: 'pending', bet: BET, block: { number: '12345678901234567890', hash: h('block') } } },
      ]),
    );
    expect(await client().stop(ACCOUNT, [A, B, C], SIGNATURE)).toEqual({
      kind: 'answered',
      status: 200,
      results: [
        { hash: A, status: 'stopped', handOff: null },
        { hash: B, status: 'already stopped', handOff: { txHash: TX, state: 'uncertain', bet: BET, block: null } },
        { hash: C, status: 'stopped', handOff: { txHash: TX, state: 'pending', bet: BET, block: { number: 12345678901234567890n, hash: h('block') } } },
      ],
    });
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({ account: ACCOUNT, orderHashes: [A, B, C], signature: SIGNATURE });
  });

  it('stopped ahead with its original, and every refusal of one hash, the code verbatim', async () => {
    const codes = [...STOP_HASH_REFUSALS];
    const hashes = codes.map((c) => h(c));
    serve(STOPS, results([{ orderHash: A, status: 'stopped ahead' }, ...codes.map((code, i) => ({ orderHash: hashes[i], status: 'refused', code, error: 'A sentence.' }))]));
    const a = await client().stop(ACCOUNT, [A, ...hashes], SIGNATURE, [{ orderHash: A, order: ORDER, signature: SIGNATURE }]);
    expect(a).toEqual({ kind: 'answered', status: 200, results: [{ hash: A, status: 'stopped ahead', handOff: null }, ...codes.map((code, i) => ({ hash: hashes[i], status: 'refused', code }))] });
    expect(JSON.parse(seen[0]?.body ?? '').originals).toEqual([{ orderHash: A, order: orderToWire(ORDER), signature: SIGNATURE }]);
  });

  it('the probe pair: results and a hand-off with their keys in another order are read the same; a hand-off under another name, or a block under another name, is unexpected', async () => {
    serve(STOPS, results([{ handOff: { block: { hash: h('block'), number: '9' }, bet: BET, state: 'pending', txHash: TX }, status: 'stopped', orderHash: A }]));
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual({ kind: 'answered', status: 200, results: [{ hash: A, status: 'stopped', handOff: { txHash: TX, state: 'pending', bet: BET, block: { number: 9n, hash: h('block') } } }] });
    serve(STOPS, results([{ orderHash: A, status: 'stopped', hand_off: { txHash: TX, state: 'uncertain', bet: BET } }]));
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual({ kind: 'unexpected', status: 200, detail: 'stop.results[0]: a key this client does not know, "hand_off"' });
    serve(STOPS, results([{ orderHash: A, status: 'stopped', handOff: { txHash: TX, state: 'pending', bet: BET, receiptBlock: { number: '9', hash: h('block') } } }]));
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual({ kind: 'unexpected', status: 200, detail: 'stop.results[0].handOff: a key this client does not know, "receiptBlock"' });
  });

  it("the interface's one narrowing: a stop's result and a hand-off with a key of no known name are unexpected, beside the same with the known keys answered; elsewhere such a key is allowed", async () => {
    const handOff = { txHash: TX, state: 'pending', bet: BET, block: { number: '9', hash: h('block') } };
    const answered = { kind: 'answered', status: 200, results: [{ hash: A, status: 'stopped', handOff: { txHash: TX, state: 'pending', bet: BET, block: { number: 9n, hash: h('block') } } }] };
    serve(STOPS, results([{ orderHash: A, status: 'stopped', handOff }]));
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual(answered);
    serve(STOPS, results([{ orderHash: A, status: 'stopped', handOff, note: 'a later field' }]));
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual({ kind: 'unexpected', status: 200, detail: 'stop.results[0]: a key this client does not know, "note"' });
    serve(STOPS, results([{ orderHash: A, status: 'stopped', handOff: { ...handOff, note: 'a later field' } }]));
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual({ kind: 'unexpected', status: 200, detail: 'stop.results[0].handOff: a key this client does not know, "note"' });
    // Outside those two objects the interface's rule holds: the stop's envelope with a key of no known name is read.
    serve(STOPS, { status: 200, body: { account: ACCOUNT, results: [{ orderHash: A, status: 'stopped', handOff }], note: 'a later field' } });
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual(answered);
  });

  it('unresolved, never a partial success: another account, a result missing, one more, one twice, one for another hash, and two in another order', async () => {
    const cases: Array<[unknown, string]> = [
      [results([{ orderHash: A, status: 'stopped' }, { orderHash: B, status: 'stopped' }], address(0xdd)), 'the answer is for another account'],
      [results([{ orderHash: A, status: 'stopped' }]), '1 results for 2 hashes'],
      [results([{ orderHash: A, status: 'stopped' }, { orderHash: B, status: 'stopped' }, { orderHash: C, status: 'stopped' }]), '3 results for 2 hashes'],
      [results([{ orderHash: A, status: 'stopped' }, { orderHash: A, status: 'stopped' }]), 'result 1 is not for the hash asked there'],
      [results([{ orderHash: A, status: 'stopped' }, { orderHash: C, status: 'stopped' }]), 'result 1 is not for the hash asked there'],
      [results([{ orderHash: B, status: 'stopped' }, { orderHash: A, status: 'stopped' }]), 'result 0 is not for the hash asked there'],
    ];
    for (const [r, detail] of cases) {
      serve(STOPS, r as Reply);
      expect(await client().stop(ACCOUNT, [A, B], SIGNATURE)).toEqual({ kind: 'unresolved', status: 200, code: null, detail });
    }
  });

  it("unexpected: a status the courier never sends, a refused hash's code not of the stop, a hand-off state unknown, a block malformed or null, and a block on an uncertain hand-off", async () => {
    const cases: Array<[unknown, string]> = [
      [{ orderHash: A, status: 'paused' }, 'stop.results[0].status: a value this client does not know, "paused"'],
      [{ orderHash: A, status: 'refused', code: 'ROLE_CONFLICT' }, 'stop.results[0].code: a value this client does not know here, "ROLE_CONFLICT"'],
      [{ orderHash: A, status: 'refused', code: 'MADE_UP' }, 'stop.results[0].code: a value this client does not know here, "MADE_UP"'],
      [{ orderHash: A, status: 'stopped', handOff: { txHash: TX, state: 'landed', bet: BET } }, 'stop.results[0].handOff.state: a value this client does not know, "landed"'],
      [{ orderHash: A, status: 'stopped', handOff: { txHash: TX, state: 'pending', bet: BET, block: { number: '9' } } }, 'stop.results[0].handOff.block: no hash'],
      [{ orderHash: A, status: 'stopped', handOff: { txHash: TX, state: 'pending', bet: BET, block: { number: 9, hash: h('block') } } }, 'stop.results[0].handOff.block.number: not a decimal string'],
      [{ orderHash: A, status: 'stopped', handOff: { txHash: TX, state: 'pending', bet: BET, block: null } }, 'stop.results[0].handOff.block: not an object'],
      [{ orderHash: A, status: 'stopped', handOff: { txHash: TX, state: 'uncertain', bet: BET, block: { number: '9', hash: h('block') } } }, 'stop.results[0].handOff.block: present on an uncertain hand-off'],
      [{ orderHash: A, status: 'stopped', handOff: { state: 'sent', bet: BET } }, 'stop.results[0].handOff: no txHash'],
    ];
    for (const [row, detail] of cases) {
      serve(STOPS, results([row]));
      expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual({ kind: 'unexpected', status: 200, detail });
    }
  });

  it("the message's refusals at their statuses are refused; 429 is held; every 5xx is unresolved; a dropped answer is unresolved", async () => {
    for (const [code, status] of STOP_REFUSALS) {
      serve(STOPS, refusal(status, code));
      expect(await client().stop(ACCOUNT, [A], SIGNATURE), code).toEqual({ kind: 'refused', status, code });
    }
    serve(STOPS, refusal(422, 'UNKNOWN_GAME'));
    expect((await client().stop(ACCOUNT, [A], SIGNATURE)).kind).toBe('unexpected');
    serve(STOPS, refusal(429, 'RATE_LIMIT_EXCEEDED', { budget: 'account', retryAfterSeconds: 3 }));
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual({ kind: 'held', status: 429, budget: 'account', retryAfterSeconds: 3 });
    for (const code of ['CHAIN_UNREACHABLE', 'DATABASE_UNREADABLE', 'INTERNAL_ERROR']) {
      serve(STOPS, refusal(code === 'INTERNAL_ERROR' ? 500 : 503, code));
      expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toMatchObject({ kind: 'unresolved', code });
    }
    serve(STOPS, 'drop');
    expect(await client().stop(ACCOUNT, [A], SIGNATURE)).toEqual({ kind: 'unresolved', status: null, code: null, detail: 'no answer from the courier' });
  });

  it('not sent: more than 100 hashes (100 are sent), none, one twice, more than 16 originals (16 are sent), an original naming no hash of the message, and a body over 32,768 bytes', async () => {
    const many = Array.from({ length: 101 }, (_, i) => h(`hash ${i}`));
    serve(STOPS, results(many.slice(0, 100).map((x) => ({ orderHash: x, status: 'stopped' }))));
    expect((await client().stop(ACCOUNT, many.slice(0, 100), SIGNATURE)).kind).toBe('answered');
    expect(seen.length).toBe(1);
    const originals = (n: number) => many.slice(0, n).map((x) => ({ orderHash: x, order: ORDER, signature: SIGNATURE }));
    expect((await client().stop(ACCOUNT, many.slice(0, 100), SIGNATURE, originals(16))).kind).toBe('answered');
    expect(seen.length).toBe(2);
    const refusals = [
      await client().stop(ACCOUNT, many, SIGNATURE),
      await client().stop(ACCOUNT, [], SIGNATURE),
      await client().stop(ACCOUNT, [A, A.toUpperCase().replace('0X', '0x') as Hex], SIGNATURE),
      await client().stop(ACCOUNT, many.slice(0, 100), SIGNATURE, originals(17)),
      await client().stop(ACCOUNT, [A], SIGNATURE, [{ orderHash: B, order: ORDER, signature: SIGNATURE }]),
      await client().stop(ACCOUNT, [A], `0x${'a'.repeat(33_000)}` as Hex),
    ];
    expect(refusals.map((r) => r.kind)).toEqual(['notSent', 'notSent', 'notSent', 'notSent', 'notSent', 'notSent']);
    expect(refusals[0]).toEqual({ kind: 'notSent', detail: '101 hashes; a stop names 1 to 100' });
    expect(seen.length).toBe(2);
  });
});

describe('record', () => {
  it('the record of the hash asked, its fields hashing to it; for another hash, or fields that do not hash to it, unexpected', async () => {
    serve(RECORD, { status: 200, body: recordWire() });
    expect(await client().record(HASH)).toMatchObject({ kind: 'record', status: 200, record: { orderHash: HASH, order: ORDER } });
    expect(seen[0]?.path).toBe(`${SECRET_PATH}/v1/orders/${HASH}`);
    serve(`GET /v1/orders/${h('another order')}`, { status: 200, body: recordWire() });
    expect(await client().record(h('another order'))).toEqual({ kind: 'unexpected', status: 200, detail: 'the record is for another hash' });
    serve(RECORD, { status: 200, body: recordWire({ order: { ...orderToWire(ORDER), oddsTick: 201 } }) });
    expect(await client().record(HASH)).toEqual({ kind: 'unexpected', status: 200, detail: "the record's ten fields do not hash to its hash" });
  });

  it('the record of the order asked, whole, with only its own hash changed: unexpected; the same record with its own hash is the record', async () => {
    serve(RECORD, { status: 200, body: recordWire() });
    expect(await client().record(HASH)).toMatchObject({ kind: 'record', status: 200, record: { orderHash: HASH, order: ORDER } });
    // Its ten fields still hash to the hash asked: only the hash it gives for itself is another.
    serve(RECORD, { status: 200, body: recordWire({ orderHash: h('another order') }) });
    expect(await client().record(HASH)).toEqual({ kind: 'unexpected', status: 200, detail: 'the record is for another hash' });
  });

  it("stopped ahead; the courier's UNKNOWN_ORDER is unknown; another 404 is unexpected; a 503 is unresolved; a malformed hash is not sent", async () => {
    serve(RECORD, { status: 200, body: { orderHash: HASH, state: 'stopped ahead', stoppedAt: '2026-12-03T23:01:00.000Z' } });
    expect(await client().record(HASH)).toEqual({ kind: 'stoppedAhead', status: 200, stoppedAt: '2026-12-03T23:01:00.000Z' });
    serve(RECORD, refusal(404, 'UNKNOWN_ORDER'));
    expect(await client().record(HASH)).toEqual({ kind: 'unknown', status: 404 });
    serve(RECORD, refusal(404, 'NOT_FOUND'));
    expect(await client().record(HASH)).toEqual({ kind: 'unexpected', status: 404, detail: 'HTTP 404 with code "NOT_FOUND"' });
    serve(RECORD, refusal(503, 'DATABASE_UNREADABLE'));
    expect(await client().record(HASH)).toMatchObject({ kind: 'unresolved', status: 503, code: 'DATABASE_UNREADABLE' });
    expect(await client().record('0x1234' as Hex)).toEqual({ kind: 'notSent', detail: 'not 0x and 64 hex characters' });
  });

  it("a bet's record: its turn only while queued, its verdict from the list, its Cross; anything else unexpected", async () => {
    const bet = (over: Record<string, unknown>) => ({ status: 200, body: recordWire({ role: 'take', state: 'queued', turn: 'waiting', cross: null, ...over }) }) as Reply;
    serve(RECORD, bet({}));
    expect(await client().record(HASH)).toMatchObject({ kind: 'record', record: { role: 'take', state: 'queued', bet: { turn: 'waiting', verdict: null, cross: null } } });
    serve(RECORD, bet({ state: 'refused', turn: undefined, verdict: { code: 'NO_DEPTH', error: 'A sentence.', block: null, at: 'x' } }));
    // A key whose value is undefined is left out of the JSON: no turn.
    expect(await client().record(HASH)).toMatchObject({ kind: 'record', record: { state: 'refused', bet: { turn: null, verdict: 'NO_DEPTH' } } });
    serve(RECORD, bet({ state: 'confirmed', turn: undefined, cross: { state: 'confirmed', handOffs: 1, txHash: h('tx') } }));
    expect(await client().record(HASH)).toMatchObject({ kind: 'record', record: { bet: { cross: { state: 'confirmed', txHash: h('tx') } } } });
    const faults: Array<[Record<string, unknown>, string]> = [
      [{ state: 'refused', turn: undefined, verdict: { code: 'MADE_UP' } }, 'record.verdict.code: a value this client does not know, "MADE_UP"'],
      [{ state: 'refused' }, 'record.turn: present on a bet not queued'],
      [{ turn: undefined }, 'record.turn: absent on a queued bet'],
      [{ cross: undefined }, 'record: no cross'],
      [{ state: 'sent', turn: undefined, cross: { state: 'landed' } }, 'record.cross.state: a value this client does not know, "landed"'],
    ];
    for (const [over, detail] of faults) {
      serve(RECORD, bet(over));
      expect(await client().record(HASH)).toEqual({ kind: 'unexpected', status: 200, detail });
    }
  });
});

describe('the book', () => {
  const GAME = 7n;
  const blockAt = (n: number) => ({ number: String(n), hash: h(`block ${n}`), time: String(1_764_800_000 + n) });
  const count = (live: number, boundReached = false, marked = 0) => ({ live, boundReached, marked });
  const gameWire = (over: Record<string, unknown> = {}) => ({
    gameId: '7',
    block: blockAt(100),
    final: blockAt(98),
    markets: [
      { scorer: SCORER, lineTicks: 0, marketKey: marketKeyOf(GAME, SCORER, 0), live: { A: count(2), B: count(0, true, 1) } },
      { scorer: SCORER, lineTicks: -35, marketKey: marketKeyOf(GAME, SCORER, -35), live: { A: count(1), B: count(1) } },
    ],
    bound: 2000,
    more: true,
    next: { scorer: SCORER, lineTicks: -35 },
    limit: 2,
    ...over,
  });

  it("a game's page, every field kept: the block and the final block with their hashes and times, each market's counts, the bound, more, the cursor and the limit", async () => {
    serve(`GET /v1/book?gameId=7&after=${SCORER}%3A35&limit=2`, { status: 200, body: gameWire() });
    const a = await client().bookGame(GAME, { scorer: SCORER, lineTicks: 35 }, 2);
    expect(seen[0]?.path).toBe(`${SECRET_PATH}/v1/book?gameId=7&after=${SCORER}%3A35&limit=2`);
    expect(a).toEqual({
      kind: 'page',
      status: 200,
      gameId: GAME,
      block: { number: 100n, hash: h('block 100'), time: 1_764_800_100n },
      final: { number: 98n, hash: h('block 98'), time: 1_764_800_098n },
      markets: [
        { scorer: SCORER, lineTicks: 0, marketKey: marketKeyOf(GAME, SCORER, 0), live: { A: count(2), B: count(0, true, 1) } },
        { scorer: SCORER, lineTicks: -35, marketKey: marketKeyOf(GAME, SCORER, -35), live: { A: count(1), B: count(1) } },
      ],
      bound: 2000,
      more: true,
      next: { scorer: SCORER, lineTicks: -35 },
      limit: 2,
    });
  });

  it("the probe pair for a game's page: its keys in another order are read the same; one renamed is unexpected; then each fault of identity, of its size or of its cursor", async () => {
    serve(GAME_PAGE, { status: 200, body: Object.fromEntries(Object.entries(gameWire()).reverse()) });
    expect((await client().bookGame(GAME, null, 2)).kind).toBe('page');
    const { markets, ...rest } = gameWire();
    serve(GAME_PAGE, { status: 200, body: { ...rest, market_list: markets } });
    expect(await client().bookGame(GAME, null, 2)).toEqual({ kind: 'unexpected', status: 200, detail: 'book: no markets' });
    const faults: Array<[Record<string, unknown>, string]> = [
      [{ gameId: '8' }, 'book.gameId: the page is for game 8, not 7'],
      [{ limit: 3 }, 'book.limit: 3, not the 2 asked'],
      [{ more: false }, 'book.next: present with more false'],
      [{ next: null }, 'book.next: absent with more true'],
      [{ markets: [{ scorer: SCORER, lineTicks: 0, marketKey: marketKeyOf(GAME, SCORER, 1), live: { A: count(1), B: count(0) } }] }, 'book.markets[0].marketKey: not the key of its game, scorer and line'],
      [{ final: { number: '98', hash: h('block 98') } }, 'book.final: no time'],
      [{ markets: [...gameWire().markets, { scorer: SCORER, lineTicks: 35, marketKey: marketKeyOf(GAME, SCORER, 35), live: { A: count(0), B: count(0) } }] }, 'book.markets: 3 markets on a page of 2'],
    ];
    for (const [over, detail] of faults) {
      serve(GAME_PAGE, { status: 200, body: gameWire(over) });
      expect(await client().bookGame(GAME, null, 2)).toEqual({ kind: 'unexpected', status: 200, detail });
    }
  });

  it("a game's page wholly another game's, its market keys that game's own: unexpected; the game asked is a page", async () => {
    serve(GAME_PAGE, { status: 200, body: gameWire() });
    expect((await client().bookGame(GAME, null, 2)).kind).toBe('page');
    const markets = gameWire().markets.map((m) => ({ ...m, marketKey: marketKeyOf(8n, m.scorer, m.lineTicks) }));
    serve(GAME_PAGE, { status: 200, body: gameWire({ gameId: '8', markets }) });
    expect(await client().bookGame(GAME, null, 2)).toEqual({ kind: 'unexpected', status: 200, detail: 'book.gameId: the page is for game 8, not 7' });
  });

  const quoteWire = (side: 'A' | 'B', n: number, over: Record<string, unknown> = {}) => ({
    orderHash: h(`quote ${side} ${n}`),
    account: ACCOUNT,
    positionType: side === 'A' ? 0 : 1,
    oddsTick: 190 + n,
    perLot: { bettor: 90 + n, maker: 100 },
    bettorPrice: '2.11',
    remaining: '10000',
    payable: '9900',
    minFill: '0',
    expiry: '1764800700',
    recordNumber: n,
    ...over,
  });
  const sideWire = (side: 'A' | 'B', over: Record<string, unknown> = {}) => ({
    side,
    quotes: [quoteWire(side, 1), quoteWire(side, 2)],
    scanned: 3,
    marked: 1,
    live: 2,
    endedOnChain: 0,
    markedCancelled: 0,
    markedFilled: 0,
    endedBy: 'book',
    next: null,
    limit: 50,
    ...over,
  });
  const marketWire = (sides: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    gameId: '7',
    market: { scorer: SCORER, lineTicks: 0, marketKey: marketKeyOf(GAME, SCORER, 0) },
    block: blockAt(100),
    final: blockAt(98),
    sides,
    accounts: { [ACCOUNT.toLowerCase()]: { balance: '50000', allowance: '1000000', registered: true } },
    bound: 2000,
    ...over,
  });

  it("a market's page: both sides, each with its quotes, counters, end and cursor, and each account seen at the block", async () => {
    serve(marketRoute(null), { status: 200, body: marketWire({ A: sideWire('A'), B: sideWire('B', { endedBy: 'bound', next: { oddsTick: 250, recordNumber: 99 }, scanned: 2000 }) }) });
    const a = await client().bookMarket(GAME, SCORER, 0, null);
    expect(seen[0]?.path).toBe(`${SECRET_PATH}/v1/book?gameId=7&scorer=${SCORER}&lineTicks=0&limit=50`);
    expect(a.kind).toBe('page');
    if (a.kind !== 'page') return;
    expect(a.page).toBeNull();
    expect(a.sides.A?.quotes[0]).toEqual({ orderHash: h('quote A 1'), account: ACCOUNT, positionType: 0, oddsTick: 191, perLot: { bettor: 91, maker: 100 }, bettorPrice: '2.11', remaining: 10_000n, payable: 9_900n, minFill: 0n, expiry: 1_764_800_700n, recordNumber: 1 });
    expect(a.sides.A).toMatchObject({ endedBy: 'book', next: null, scanned: 3, marked: 1, live: 2 });
    // A side the bound ended keeps its end and its cursor: it is not a book that ran out.
    expect(a.sides.B).toMatchObject({ endedBy: 'bound', next: { oddsTick: 250, recordNumber: 99 }, scanned: 2000 });
    expect([...a.accounts]).toEqual([[ACCOUNT, { balance: 50_000n, allowance: 1_000_000n, registered: true }]]);
    expect(a.final).toEqual({ number: 98n, hash: h('block 98'), time: 1_764_800_098n });
  });

  it("one side asked: only that side, and its page with the side's own cursor and counts; the cursor goes in the query", async () => {
    serve(marketRoute('B', '&after=190%3A0&limit=2'), { status: 200, body: marketWire({ B: sideWire('B', { endedBy: null, next: { oddsTick: 192, recordNumber: 2 }, limit: 2 }) }) });
    const a = await client().bookMarket(GAME, SCORER, 0, 'B', { oddsTick: 190, recordNumber: 0 }, 2);
    expect(seen[0]?.path).toBe(`${SECRET_PATH}/v1/book?gameId=7&scorer=${SCORER}&lineTicks=0&side=B&after=190%3A0&limit=2`);
    expect(a).toMatchObject({ kind: 'page', page: { side: 'B', endedBy: null, next: { oddsTick: 192, recordNumber: 2 }, limit: 2 } });
    expect(await client().bookMarket(GAME, SCORER, 0, null, { oddsTick: 190, recordNumber: 0 })).toEqual({ kind: 'notSent', detail: 'a cursor goes with one side' });
  });

  it("the probe pair for a market's page, then each fault: a side not asked or missing, a quote on the wrong side, an end unknown, a cursor where the book ended or none where it did not, a field missing, another market, another game, a market key not its own, a side named under another, a limit not the one asked, one account twice, and more quotes than the limit", async () => {
    serve(marketRoute('A'), { status: 200, body: Object.fromEntries(Object.entries(marketWire({ A: Object.fromEntries(Object.entries(sideWire('A')).reverse()) })).reverse()) });
    expect((await client().bookMarket(GAME, SCORER, 0, 'A')).kind).toBe('page');
    // One account under two spellings of its address: the same account twice.
    const TWICE = getAddress(`0x${'ab'.repeat(20)}`);
    const seen = { balance: '50000', allowance: '1000000', registered: true };
    const faults: Array<[unknown, 'A' | 'B' | null, string]> = [
      [marketWire({ A: sideWire('A') }), null, 'book.sides.B: absent, asked'],
      [marketWire({ A: sideWire('A'), B: sideWire('B') }), 'A', 'book.sides.B: present, not asked'],
      [marketWire({ A: sideWire('A', { quotes: [quoteWire('B', 1)] }) }), 'A', 'book.sides.A.quotes[0].positionType: 1 on side A'],
      [marketWire({ A: sideWire('A', { endedBy: 'scan' }) }), 'A', 'book.sides.A.endedBy: a value this client does not know, "scan"'],
      [marketWire({ A: sideWire('A', { next: { oddsTick: 1, recordNumber: 1 } }) }), 'A', 'book.sides.A.next: present where the book ended'],
      [marketWire({ A: sideWire('A', { endedBy: null }) }), 'A', 'book.sides.A.next: absent where the page did not end the side'],
      [marketWire({ A: sideWire('A', { quotes: [{ ...quoteWire('A', 1), payable: undefined }] }) }), 'A', 'book.sides.A.quotes[0]: no payable'],
      [marketWire({ A: sideWire('A') }, { market: { scorer: SCORER, lineTicks: 5, marketKey: marketKeyOf(GAME, SCORER, 5) } }), 'A', 'book.market: the page is for another market'],
      [marketWire({ A: sideWire('A') }, { gameId: '8' }), 'A', 'book.gameId: the page is for game 8, not 7'],
      [marketWire({ A: sideWire('A') }, { market: { scorer: SCORER, lineTicks: 0, marketKey: marketKeyOf(GAME, SCORER, 1) } }), 'A', 'book.market.marketKey: not the key of its game, scorer and line'],
      [marketWire({ A: sideWire('A', { side: 'B' }) }), 'A', 'book.sides.A.side: B under A'],
      [marketWire({ A: sideWire('A', { limit: 2 }) }), 'A', 'book.sides.A.limit: 2, not the 50 asked'],
      [marketWire({ A: sideWire('A') }, { accounts: { [TWICE.toLowerCase()]: seen, [TWICE]: seen } }), 'A', 'book.accounts: one account twice'],
    ];
    for (const [body, side, detail] of faults) {
      serve(marketRoute(side), { status: 200, body });
      expect(await client().bookMarket(GAME, SCORER, 0, side)).toEqual({ kind: 'unexpected', status: 200, detail });
    }
    // A side's page holding more quotes than the limit asked.
    serve(marketRoute('A', '&limit=1'), { status: 200, body: marketWire({ A: sideWire('A', { limit: 1 }) }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A', null, 1)).toEqual({ kind: 'unexpected', status: 200, detail: 'book.sides.A.quotes: 2 quotes on a page of 1' });
    serve(marketRoute('A'), refusal(503, 'CHAIN_UNREACHABLE'));
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toMatchObject({ kind: 'unresolved', status: 503, code: 'CHAIN_UNREACHABLE' });
  });

  it("a market's page wholly another game's, its market key that game's own: unexpected; the game asked is a page", async () => {
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A') }) });
    expect((await client().bookMarket(GAME, SCORER, 0, 'A')).kind).toBe('page');
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A') }, { gameId: '8', market: { scorer: SCORER, lineTicks: 0, marketKey: marketKeyOf(8n, SCORER, 0) } }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toEqual({ kind: 'unexpected', status: 200, detail: 'book.gameId: the page is for game 8, not 7' });
  });

  it("one side asked, and the page holds both: unexpected; the page with that side alone is a page", async () => {
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A') }) });
    expect((await client().bookMarket(GAME, SCORER, 0, 'A')).kind).toBe('page');
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A'), B: sideWire('B') }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toEqual({ kind: 'unexpected', status: 200, detail: 'book.sides.B: present, not asked' });
  });

  // The pinned courier's book reader gives a side the bound ended the last row its scan returned as the cursor, and
  // says the bound, not the book, ended a side whose scan reached the bound. Simulated: the rig cannot fill 2,000 rows
  // cheaply.
  it('a side the bound ended with no cursor: unexpected; the bound with its cursor, and the book with none, are each a page', async () => {
    const bounded = { endedBy: 'bound', scanned: 2000, next: { oddsTick: 250, recordNumber: 99 } };
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A', bounded) }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toMatchObject({ kind: 'page', page: { endedBy: 'bound', next: { oddsTick: 250, recordNumber: 99 } } });
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A') }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toMatchObject({ kind: 'page', page: { endedBy: 'book', next: null } });
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A', { ...bounded, next: null }) }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toEqual({ kind: 'unexpected', status: 200, detail: 'book.sides.A.next: absent where the bound ended the side' });
  });

  it("a side the book ended though its scan reached the page's bound: unexpected; one row short of the bound, the book; at the bound, the bound", async () => {
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A', { scanned: 1999 }) }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toMatchObject({ kind: 'page', page: { endedBy: 'book', scanned: 1999 } });
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A', { endedBy: 'bound', scanned: 2000, next: { oddsTick: 250, recordNumber: 99 } }) }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toMatchObject({ kind: 'page', page: { endedBy: 'bound', scanned: 2000 } });
    serve(marketRoute('A'), { status: 200, body: marketWire({ A: sideWire('A', { scanned: 2000 }) }) });
    expect(await client().bookMarket(GAME, SCORER, 0, 'A')).toEqual({ kind: 'unexpected', status: 200, detail: 'book.sides.A.endedBy: the book, where 2000 rows were scanned of a bound of 2000' });
  });
});

describe('status', () => {
  /** A source commit: 20 bytes, as the signpost's entry names it. */
  const COMMIT = `0x${'c0'.repeat(20)}` as Hex;
  const setWire = {
    chainId: '31337',
    signpost: address(1),
    entryId: '1',
    commit: COMMIT,
    core: address(2),
    markets: address(3),
    positions: address(4),
    matching: MATCHING,
    moneyline: address(6),
    spread: address(7),
    total: address(8),
    relay: address(9),
    coin: address(10),
    coinDecimals: 6,
    games: address(11),
    timelock: address(12),
    readAt: { number: '4', hash: h('block 4') },
  };

  it("the courier's set and its published reporters; the set compared field by field with the program's own", async () => {
    serve(STATUS, { status: 200, body: { run: null, set: setWire, published: { reporters: [address(20).toLowerCase()] }, bounds: {} } });
    const a = await client().status();
    expect(a).toMatchObject({ kind: 'status', reporters: [address(20)], set: { chainId: 31337, entryId: 1n, coinDecimals: 6, readAt: { number: 4n } } });
    expect(seen.map((s) => [s.method, s.path])).toEqual([['GET', `${SECRET_PATH}/v1/status`]]);
    if (a.kind !== 'status') return;
    const ours = { entry: 1n, chainId: 31337, commit: COMMIT, coinDecimals: 6, core: address(2), markets: address(3), positions: address(4), matching: MATCHING, moneyline: address(6), spread: address(7), total: address(8), relay: address(9), coin: address(10), games: address(11), timelock: address(12) };
    expect(setDifferences(a.set, ours as never, address(1))).toEqual([]);
    expect(setDifferences(a.set, { ...ours, coin: address(99), entry: 2n } as never, address(1))).toEqual(['entryId', 'coin']);
    const { relay: _gone, ...noRelay } = setWire;
    serve(STATUS, { status: 200, body: { set: noRelay, published: { reporters: [] } } });
    expect(await client().status()).toEqual({ kind: 'unexpected', status: 200, detail: 'status.set: no relay' });
    // The commit is 20 bytes: a 32-byte value in its place is not read as one.
    serve(STATUS, { status: 200, body: { set: { ...setWire, commit: h('commit') }, published: { reporters: [] } } });
    expect(await client().status()).toEqual({ kind: 'unexpected', status: 200, detail: 'status.set.commit: not 20 bytes' });
  });
});

describe("no detail carries the courier's URL", () => {
  it("a value the courier sends that echoes its URL, whole or a part, short or cut at 40 characters: the URL's parts are taken out of each detail; a value of no part is still named", async () => {
    const url = new URL(base);
    const segment = SECRET_PATH.slice(1);
    // The control: the URL the client uses holds the made-up key and the loopback address, and the whole is cut.
    expect(base).toContain('made-up-key');
    expect(base).toContain('127.0.0.1');
    expect(base.length).toBeGreaterThan(40);
    const answers = [];
    serve(DOOR, refusal(404, segment));
    answers.push(await client().post('rest', ORDER, SIGNATURE));
    serve(DOOR, refusal(404, base));
    answers.push(await client().post('rest', ORDER, SIGNATURE));
    serve(RECORD, refusal(503, base));
    answers.push(await client().record(HASH));
    serve(RECORD, refusal(404, url.host));
    answers.push(await client().record(HASH));
    serve(STOPS, { status: 200, body: { account: ACCOUNT, results: [{ orderHash: HASH, status: base }] } });
    answers.push(await client().stop(ACCOUNT, [HASH], SIGNATURE));
    // A market's page read as far as its side's end, which holds the URL's path segment.
    const market = { scorer: SCORER, lineTicks: 0, marketKey: marketKeyOf(7n, SCORER, 0) };
    serve(marketRoute('A'), { status: 200, body: { gameId: '7', market, sides: { A: { side: 'A', quotes: [], limit: 50, endedBy: segment, next: null } } } });
    answers.push(await client().bookMarket(7n, SCORER, 0, 'A'));
    expect(answers).toEqual([
      { kind: 'unexpected', status: 404, detail: 'HTTP 404 with code "[url hidden]"' },
      { kind: 'unexpected', status: 404, detail: 'HTTP 404 with code "[url hidden]…"' },
      { kind: 'unresolved', status: 503, code: null, detail: 'the courier answered HTTP 503 with code "[url hidden]…"' },
      { kind: 'unexpected', status: 404, detail: 'HTTP 404 with code "[url hidden]"' },
      { kind: 'unexpected', status: 200, detail: 'stop.results[0].status: a value this client does not know, "[url hidden]…"' },
      { kind: 'unexpected', status: 200, detail: 'book.sides.A.endedBy: a value this client does not know, "[url hidden]"' },
    ]);
    const text = JSON.stringify(answers);
    expect(text).not.toContain('made-up');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain(url.port);
    // The bounded diagnostic stays: a value with no part of the URL is named, cleaned and cut as before.
    serve(DOOR, refusal(404, 'SOMETHING_NEW'));
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'unexpected', status: 404, detail: 'HTTP 404 with code "SOMETHING_NEW"' });
    serve(DOOR, refusal(404, `A_CODE_OF_MORE_THAN_FORTY_CHARACTERS_${'X'.repeat(10)}`));
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'unexpected', status: 404, detail: 'HTTP 404 with code "A_CODE_OF_MORE_THAN_FORTY_CHARACTERS_XXX…"' });
  });

  it('a value with marks other than the plain ones: named with each mark as "?"', async () => {
    serve(DOOR, refusal(404, 'A "CODE" <with> marks/and{more}'));
    expect(await client().post('rest', ORDER, SIGNATURE)).toEqual({ kind: 'unexpected', status: 404, detail: 'HTTP 404 with code "A ?CODE? ?with? marks?and?more?"' });
  });
});
