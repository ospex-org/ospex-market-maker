import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(process.cwd(), 'src');

/** Every module path a file names, by `from '…'` or `import('…')`, as written. */
const IMPORT = /(?:from\s+|import\s*\(\s*)'(\.[^']+)'/g;

/** A source file's own path, from the `.js` name an import writes. */
function sourceOf(from: string, spec: string): string {
  return resolve(dirname(from), spec.replace(/\.js$/, '.ts'));
}

/** Every source file a file reaches through relative imports, itself included, as paths under src. */
function reach(start: string): Set<string> {
  const seen = new Set<string>();
  const todo = [resolve(SRC, start)];
  for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
    const name = relative(SRC, file).split('\\').join('/');
    if (seen.has(name)) continue;
    seen.add(name);
    for (const m of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const spec = m[1];
      if (spec !== undefined) todo.push(sourceOf(file, spec));
    }
  }
  return seen;
}

/** What may sign or send a transaction: the attended signer, the hand step, its transport, and the command that wires them. */
const SENDING = ['signer/hand.ts', 'hand/cancel-held.ts', 'hand/transport.ts', 'cli/v3/cancel-held.ts'];

describe('the hand step is reachable only by its command', () => {
  for (const start of ['loop/pass.ts', 'loop/run.ts', 'loop/start.ts', 'loop/read-worker.ts', 'cli/v3/run.ts', 'cli/v3/status.ts', 'cli/v3/summary.ts']) {
    it(`${start} reaches none of the sending files`, () => {
      const reached = reach(start);
      expect(reached.size).toBeGreaterThan(1);
      expect(SENDING.filter((f) => reached.has(f))).toEqual([]);
    });
  }

  it('the command reaches the attended signer, the hand step and its transport', () => {
    const reached = reach('cli/v3/cancel-held.ts');
    expect(SENDING.filter((f) => reached.has(f))).toEqual(SENDING);
  });

  it('the scanner follows a dynamic import: the v3 commands reach both live wirings', () => {
    const reached = reach(join('cli', 'v3', 'index.ts'));
    expect(['cli/v3/run.ts', 'cli/v3/cancel-held.ts'].filter((f) => reached.has(f))).toEqual(['cli/v3/run.ts', 'cli/v3/cancel-held.ts']);
  });
});
