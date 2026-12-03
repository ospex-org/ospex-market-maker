// A loopback HTTP proxy of the tests' own, between the courier client and the real courier: it forwards each request
// as it came and hands the courier's answer back, except where a test has armed it for the next request to one route.
// Armed to drop, it forwards the request, lets the courier answer, and closes the client's connection with nothing
// written: the courier acted and the client never heard. Armed to rewrite, it hands back the courier's answer with its
// JSON body changed, under the same status.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type How = { drop: true } | { rewrite: (body: unknown) => unknown };

export interface HttpProxy {
  url: string;
  /** Arms the next request with this method whose path starts with `path`. */
  once(method: 'GET' | 'POST', path: string, how: How): void;
  /** The requests forwarded, and the ones the armed rules took, in order. */
  seen: Array<{ method: string; path: string; status: number; taken: 'drop' | 'rewrite' | null }>;
  close(): Promise<void>;
}

export async function startHttpProxy(target: string): Promise<HttpProxy> {
  const armed: Array<{ method: string; path: string; how: How }> = [];
  const seen: HttpProxy['seen'] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const method = req.method ?? 'GET';
        const path = req.url ?? '/';
        const body = Buffer.concat(chunks);
        const answer = await fetch(`${target}${path}`, {
          method,
          redirect: 'manual',
          ...(method === 'GET' ? {} : { headers: { 'content-type': req.headers['content-type'] ?? 'application/json' }, body }),
        });
        const text = await answer.text();
        const i = armed.findIndex((a) => a.method === method && path.startsWith(a.path));
        const rule = i < 0 ? null : (armed.splice(i, 1)[0] as { how: How });
        seen.push({ method, path, status: answer.status, taken: rule === null ? null : 'drop' in rule.how ? 'drop' : 'rewrite' });
        if (rule !== null && 'drop' in rule.how) {
          res.socket?.destroy();
          return;
        }
        const out = rule === null || !('rewrite' in rule.how) ? text : JSON.stringify(rule.how.rewrite(JSON.parse(text) as unknown));
        const headers: Record<string, string> = { 'content-type': answer.headers.get('content-type') ?? 'application/json' };
        const retry = answer.headers.get('retry-after');
        if (retry !== null) headers['retry-after'] = retry;
        res.writeHead(answer.status, headers);
        res.end(out);
      })().catch(() => res.socket?.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    once(method, path, how) {
      armed.push({ method, path, how });
    },
    seen,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
