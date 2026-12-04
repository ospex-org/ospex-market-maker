// The transport against a scripted JSON-RPC server on the loopback (simulated: no chain behind it). Each case serves
// one exact answer and checks what the reader made of it: answers matched to requests by id, a batch failed whole
// when an answer is missing, repeated or foreign, and no detail that names the node's address.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Url } from '../settings/index.js';
import { ChainNode, type RpcAnswer } from './node.js';

type Handler = (body: unknown, req: IncomingMessage, res: ServerResponse) => void;

let handler: Handler = () => undefined;
let posts: unknown[] = [];
let redirectedTo = 0;
let base = '';
const servers: Array<ReturnType<typeof createServer>> = [];

async function listen(h: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(h);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  base = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      posts.push(body);
      handler(body, req, res);
    });
  });
});
afterAll(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

// A made-up key in the path, as a provider's URL carries one: no detail may contain it.
const SECRET_PATH = '/v2/made-up-key-0123456789';
const node = (over: { timeoutMs?: number; batchSize?: number } = {}) =>
  new ChainNode({ url: new Url(`${base}${SECRET_PATH}`), timeoutMs: over.timeoutMs ?? 2_000, batchSize: over.batchSize ?? 100 });

function json(res: ServerResponse, v: unknown, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(v));
}

type Req = { id: number; method: string };
const echo = (r: Req) => ({ jsonrpc: '2.0', id: r.id, result: `answer to ${r.method}` });

function served(h: Handler): void {
  posts = [];
  handler = h;
}

describe('ChainNode', () => {
  it('refuses to be made without a timeout or a batch size of its own: the module invents neither', () => {
    expect(() => new ChainNode({ url: new Url(base), timeoutMs: 0, batchSize: 10 })).toThrow('timeoutMs');
    expect(() => new ChainNode({ url: new Url(base), timeoutMs: 1_000, batchSize: 0 })).toThrow('batchSize');
    expect(() => new ChainNode({ url: new Url(base), timeoutMs: 1.5, batchSize: 10 })).toThrow('timeoutMs');
    expect(() => new ChainNode({ url: new Url(base), timeoutMs: 1_000, batchSize: 10 })).not.toThrow();
  });

  it('one request: its result, matched by id; an error with its code, its data and whether it is a revert, and never its message', async () => {
    served((b, _q, res) => json(res, echo(b as Req)));
    expect(await node().one({ method: 'eth_chainId', params: [] })).toEqual({ kind: 'answered', value: { kind: 'result', result: 'answer to eth_chainId' } });
    served((b, _q, res) => json(res, { jsonrpc: '2.0', id: (b as Req).id, error: { code: 3, message: `execution reverted${'x'.repeat(300)}`, data: '0xABCD' } }));
    const a = await node().one({ method: 'eth_call', params: [] });
    expect(a).toEqual({ kind: 'answered', value: { kind: 'error', error: { code: 3, reverted: true, data: '0xabcd' } } });
  });

  it("errors whose messages hold the node's own URL with its made-up key: neither reaches the answer, alone or in a batch; a revert is told by its code alone, or by its message alone, from an ordinary error", async () => {
    const echoed = `${base}${SECRET_PATH}`;
    // Each error makes one point: code 3 with a message that is not a revert's; another code with a revert's message;
    // another code with an ordinary message. Each message holds the URL the node was reached at.
    const errors: Record<string, { code: number; message: string; data?: string }> = {
      eth_call: { code: 3, message: `made-up refusal from ${echoed}`, data: '0x08C379A0' },
      eth_estimateGas: { code: -32000, message: `execution reverted: made-up reason, ${echoed}` },
      eth_getBalance: { code: -32000, message: `header not found at ${echoed}` },
    };
    served((b, _q, res) => {
      const asked = Array.isArray(b) ? (b as Req[]) : [b as Req];
      const out = asked.map((r) => ({ jsonrpc: '2.0', id: r.id, error: errors[r.method] }));
      json(res, Array.isArray(b) ? out : out[0]);
    });
    const one = await node().one({ method: 'eth_getBalance', params: [] });
    const batch = await node().batch(Object.keys(errors).map((method) => ({ method, params: [] })));
    // The control: the server was reached, and its messages did hold the URL.
    expect(posts).toHaveLength(2);
    expect(Object.values(errors).every((e) => e.message.includes('made-up-key') && e.message.includes('127.0.0.1'))).toBe(true);
    for (const a of [one, batch]) {
      const text = JSON.stringify(a);
      expect(text).not.toContain('made-up-key');
      expect(text).not.toContain('127.0.0.1');
      expect(text).not.toContain('made-up re');
      expect(text).not.toContain('header not found');
    }
    expect(one).toEqual({ kind: 'answered', value: { kind: 'error', error: { code: -32000, reverted: false, data: null } } });
    expect(batch).toEqual({
      kind: 'answered',
      value: [
        { kind: 'error', error: { code: 3, reverted: true, data: '0x08c379a0' } },
        { kind: 'error', error: { code: -32000, reverted: true, data: null } },
        { kind: 'error', error: { code: -32000, reverted: false, data: null } },
      ],
    });
  });

  it('one request answered for another id, or not as JSON-RPC: failed', async () => {
    served((b, _q, res) => json(res, { ...echo(b as Req), id: (b as Req).id + 1 }));
    expect(await node().one({ method: 'eth_chainId', params: [] })).toEqual({ kind: 'failed', detail: 'eth_chainId: the answer is for another request' });
    served((b, _q, res) => json(res, { id: (b as Req).id, result: '0x1' }));
    expect(await node().one({ method: 'eth_chainId', params: [] })).toEqual({ kind: 'failed', detail: 'eth_chainId: the answer is not a JSON-RPC answer' });
  });

  it('an HTTP status other than 200, a body that is not JSON, a redirect, a timeout, no server: failed, and no detail names the address', async () => {
    const details: string[] = [];
    served((_b, _q, res) => json(res, { error: 'made-up' }, 503));
    const a503 = await node().one({ method: 'eth_chainId', params: [] });
    served((_b, _q, res) => {
      res.writeHead(200);
      res.end('not json');
    });
    const notJson = await node().one({ method: 'eth_chainId', params: [] });
    const target = await listen((_q, res) => {
      redirectedTo += 1;
      json(res, { jsonrpc: '2.0', id: 1, result: '0x1' });
    });
    served((_b, _q, res) => {
      res.writeHead(302, { location: `${target}${SECRET_PATH}` });
      res.end();
    });
    const redirect = await node().one({ method: 'eth_chainId', params: [] });
    served(() => undefined); // never answers
    const late = await node({ timeoutMs: 150 }).one({ method: 'eth_chainId', params: [] });
    // A closed port: refused, which on Windows takes some seconds; the timeout is set well above that.
    const closed = await new ChainNode({ url: new Url(`http://127.0.0.1:1${SECRET_PATH}`), timeoutMs: 20_000, batchSize: 1 }).one({ method: 'eth_chainId', params: [] });
    for (const r of [a503, notJson, redirect, late, closed]) {
      expect(r.kind).toBe('failed');
      if (r.kind === 'failed') details.push(r.detail);
    }
    expect(details).toEqual([
      'the node answered HTTP 503',
      "the node's answer is not JSON",
      'no answer from the node',
      'the node did not answer in time',
      'no answer from the node',
    ]);
    expect(redirectedTo).toBe(0);
    for (const d of details) {
      expect(d).not.toContain('made-up-key');
      expect(d).not.toContain('127.0.0.1');
    }
  }, 60_000);

  describe('batch', () => {
    const three = [
      { method: 'eth_chainId', params: [] },
      { method: 'eth_blockNumber', params: [] },
      { method: 'eth_gasPrice', params: [] },
    ];
    const answers = (r: RpcAnswer[]) => r.map((a) => (a.kind === 'result' ? a.result : a.error.code));

    it('answers in another order are given back in the order asked, each to its own request', async () => {
      served((b, _q, res) => json(res, (b as Req[]).map(echo).reverse()));
      const a = await node().batch(three);
      expect(a.kind).toBe('answered');
      if (a.kind === 'answered') expect(answers(a.value)).toEqual(['answer to eth_chainId', 'answer to eth_blockNumber', 'answer to eth_gasPrice']);
    });

    it('a batch with an answer missing, repeated, for a request not asked, or answered as one object: failed whole, never shorter', async () => {
      const cases: Array<[(b: Req[]) => unknown, string]> = [
        [(b) => b.slice(0, 2).map(echo), 'the batch has no answer for eth_gasPrice'],
        [(b) => [...b.map(echo), echo(b[0] as Req)], 'a batch answer came twice for one request'],
        [(b) => [...b.slice(0, 2).map(echo), { ...echo(b[2] as Req), id: 999_999 }], 'a batch answer is for a request not asked'],
        [(b) => echo(b[0] as Req), 'the node answered a batch with one object'],
        [(b) => [...b.slice(0, 2).map(echo), { jsonrpc: '2.0', id: (b[2] as Req).id }], 'a batch answer is not a JSON-RPC answer'],
      ];
      for (const [shape, detail] of cases) {
        served((b, _q, res) => json(res, shape(b as Req[])));
        expect(await node().batch(three)).toEqual({ kind: 'failed', detail });
      }
      // The control: the same batch answered whole.
      served((b, _q, res) => json(res, (b as Req[]).map(echo)));
      expect((await node().batch(three)).kind).toBe('answered');
    });

    it('a batch longer than the batch size goes in parts of that size, in order', async () => {
      served((b, _q, res) => json(res, (b as Req[]).map(echo)));
      const five = [...three, { method: 'net_version', params: [] }, { method: 'web3_clientVersion', params: [] }];
      const a = await node({ batchSize: 2 }).batch(five);
      expect(posts.map((p) => (p as Req[]).map((r) => r.method))).toEqual([
        ['eth_chainId', 'eth_blockNumber'],
        ['eth_gasPrice', 'net_version'],
        ['web3_clientVersion'],
      ]);
      expect(a.kind).toBe('answered');
      if (a.kind === 'answered') expect(answers(a.value)).toEqual(five.map((r) => `answer to ${r.method}`));
    });

    it('the probe pair: every answer with its keys in another order is the same; a renamed result key fails', async () => {
      served((b, _q, res) => json(res, (b as Req[]).map((r) => ({ result: `answer to ${r.method}`, id: r.id, jsonrpc: '2.0' }))));
      const reordered = await node().batch(three);
      served((b, _q, res) => json(res, (b as Req[]).map((r) => ({ jsonrpc: '2.0', id: r.id, results: `answer to ${r.method}` }))));
      const renamed = await node().batch(three);
      expect(reordered.kind === 'answered' ? answers(reordered.value) : reordered).toEqual(three.map((r) => `answer to ${r.method}`));
      expect(renamed).toEqual({ kind: 'failed', detail: 'a batch answer is not a JSON-RPC answer' });
    });
  });
});
