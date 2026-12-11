// A loopback JSON-RPC proxy between the v3 reads and the rig's node, for the faults a real node can give: a call
// refused, an answer rewritten, a batch answered out of order, the chain changed between two exchanges. Every
// request it forwards is kept, so a test can show what reached the node.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RpcCall {
  id: unknown;
  method: string;
  params: unknown[];
}

export interface ProxyRules {
  /** An answer for this call, given here in place of the node's, at once or once read; undefined forwards it. */
  intercept?(call: RpcCall): Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;
  /** The node's answer to a call, rewritten. */
  rewrite?(call: RpcCall, answer: Record<string, unknown>): Record<string, unknown>;
  /** Runs once the node has answered an exchange, before the reader gets the answer. */
  between?(exchange: number, calls: RpcCall[]): Promise<void>;
  /** A batch answered in reverse order. */
  reverse?: boolean;
  /** Every object in every answer with its keys in reverse order. */
  reorderKeys?: boolean;
}

export interface Proxy {
  url: string;
  rules: ProxyRules;
  /** The exchanges the proxy has answered. */
  exchanges: number;
  /** Every call that reached the node, in order. */
  forwarded: RpcCall[];
  close(): Promise<void>;
}

function reordered(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reordered);
  if (typeof v === 'object' && v !== null) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).reverse()) out[k] = reordered((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function startProxy(target: string): Promise<Proxy> {
  const proxy: Proxy = {
    url: '',
    rules: {},
    exchanges: 0,
    forwarded: [],
    close: async () => undefined,
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const text = await body(req);
      const parsed = JSON.parse(text) as unknown;
      const isBatch = Array.isArray(parsed);
      const calls = (isBatch ? parsed : [parsed]) as RpcCall[];
      const answers = new Map<unknown, Record<string, unknown>>();
      const toForward: RpcCall[] = [];
      for (const call of calls) {
        const given = await proxy.rules.intercept?.(call);
        if (given !== undefined) answers.set(call.id, { jsonrpc: '2.0', id: call.id, ...given });
        else toForward.push(call);
      }
      if (toForward.length > 0) {
        proxy.forwarded.push(...toForward);
        const upstream = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(toForward) });
        const got = (await upstream.json()) as Array<Record<string, unknown>>;
        for (const a of got) {
          const call = toForward.find((c) => c.id === a.id) as RpcCall;
          answers.set(a.id, proxy.rules.rewrite === undefined ? a : proxy.rules.rewrite(call, a));
        }
      }
      proxy.exchanges += 1;
      await proxy.rules.between?.(proxy.exchanges, calls);
      let out: unknown[] = calls.map((c) => answers.get(c.id)).filter((a) => a !== undefined);
      if (proxy.rules.reverse === true) out = out.reverse();
      let reply: unknown = isBatch ? out : out[0];
      if (proxy.rules.reorderKeys === true) reply = reordered(reply);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    })().catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxy.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  proxy.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return proxy;
}

/** An eth_call's data, for matching a call by its function and arguments. */
export function callData(call: RpcCall): string | null {
  if (call.method !== 'eth_call') return null;
  const tx = call.params[0] as { data?: unknown } | undefined;
  return typeof tx?.data === 'string' ? tx.data.toLowerCase() : null;
}
