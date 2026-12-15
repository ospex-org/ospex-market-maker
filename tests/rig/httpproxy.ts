// A loopback HTTP proxy of the tests' own, between the courier client and the real courier: it forwards each request
// as it came and hands the courier's answer back, except where a test has armed it for the next request to one route.
// Armed to drop, it forwards the request, lets the courier answer, and closes the client's connection with nothing
// written: the courier acted and the client never heard. Armed to rewrite, it hands back the courier's answer with its
// JSON body changed, under the same status. Armed to block, it never forwards the request and closes the connection:
// the courier never received it. Armed with an answer, it never forwards the request and gives that answer. Armed to
// hold, it forwards the request only once the test lets it go. After each answer the courier gives, a test's own
// check may run before the client hears it.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type How = { drop: true } | { rewrite: (body: unknown) => unknown } | { block: true } | { answer: { status: number; body: unknown } } | { hold: Promise<void> };

type Taken = 'drop' | 'rewrite' | 'block' | 'answer' | 'hold';

export interface HttpProxy {
  url: string;
  /** Arms the next request with this method whose path starts with `path`. */
  once(method: 'GET' | 'POST', path: string, how: How): void;
  /** The requests forwarded, and the ones the armed rules took, in order. A request never forwarded has status 0. */
  seen: Array<{ method: string; path: string; status: number; taken: Taken | null }>;
  /** Each request's own JSON body, in the order received, beside `seen`'s entry of the same index. */
  bodies: unknown[];
  /**
   * Every request with its JSON body, in the order it arrived, written once its body is read and before any hold, block,
   * answer or forward: a request the courier never received, or whose answer never came, is here all the same.
   */
  arrived: Array<{ method: string; path: string; body: unknown }>;
  /** How many requests armed to hold are waiting now, received and not yet forwarded. */
  holding: number;
  /** Runs before a request is forwarded to the courier. */
  beforeForward: ((method: string, path: string) => Promise<void>) | null;
  /** Runs after the courier answers a forwarded request, before the client hears the answer. */
  afterAnswer: ((method: string, path: string, status: number, body: unknown) => Promise<void>) | null;
  close(): Promise<void>;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export async function startHttpProxy(target: string): Promise<HttpProxy> {
  const armed: Array<{ method: string; path: string; how: How }> = [];
  const proxy: HttpProxy = { url: '', once: () => undefined, seen: [], bodies: [], arrived: [], holding: 0, beforeForward: null, afterAnswer: null, close: async () => undefined };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const method = req.method ?? 'GET';
        const path = req.url ?? '/';
        const body = Buffer.concat(chunks);
        proxy.arrived.push({ method, path, body: parsed(body.toString('utf8')) });
        const i = armed.findIndex((a) => a.method === method && path.startsWith(a.path));
        const rule = i < 0 ? null : (armed.splice(i, 1)[0] as { how: How });
        const how = rule?.how ?? null;
        if (how !== null && ('block' in how || 'answer' in how)) {
          proxy.seen.push({ method, path, status: 0, taken: 'block' in how ? 'block' : 'answer' });
          proxy.bodies.push(parsed(body.toString('utf8')));
          if ('block' in how) {
            res.socket?.destroy();
            return;
          }
          res.writeHead(how.answer.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(how.answer.body));
          return;
        }
        if (how !== null && 'hold' in how) {
          proxy.holding += 1;
          await how.hold;
          proxy.holding -= 1;
        }
        if (proxy.beforeForward !== null) await proxy.beforeForward(method, path);
        const answer = await fetch(`${target}${path}`, {
          method,
          redirect: 'manual',
          ...(method === 'GET' ? {} : { headers: { 'content-type': req.headers['content-type'] ?? 'application/json' }, body }),
        });
        const text = await answer.text();
        proxy.seen.push({ method, path, status: answer.status, taken: how === null ? null : 'drop' in how ? 'drop' : 'rewrite' in how ? 'rewrite' : 'hold' });
        proxy.bodies.push(parsed(body.toString('utf8')));
        if (proxy.afterAnswer !== null) await proxy.afterAnswer(method, path, answer.status, parsed(text));
        if (how !== null && 'drop' in how) {
          res.socket?.destroy();
          return;
        }
        const out = how === null || !('rewrite' in how) ? text : JSON.stringify(how.rewrite(JSON.parse(text) as unknown));
        const headers: Record<string, string> = { 'content-type': answer.headers.get('content-type') ?? 'application/json' };
        const retry = answer.headers.get('retry-after');
        if (retry !== null) headers['retry-after'] = retry;
        res.writeHead(answer.status, headers);
        res.end(out);
      })().catch(() => res.socket?.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxy.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  proxy.once = (method, path, how) => {
    armed.push({ method, path, how });
  };
  proxy.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return proxy;
}
