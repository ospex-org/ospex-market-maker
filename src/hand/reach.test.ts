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

/** Where the maker runs and where it is read: none of them may reach the replay. */
const NOT_REPLAYING = ['loop/pass.ts', 'loop/run.ts', 'loop/start.ts', 'loop/read-worker.ts', 'cli/v3/run.ts', 'cli/v3/status.ts', 'cli/v3/summary.ts', 'cli/v3/cancel-held.ts'];

/** What sends a held operation's kept bytes again: the replay and the command that wires it. */
const REPLAYING = ['hand/resend-held.ts', 'cli/v3/resend-held.ts'];

describe('the replay is reachable only by its command', () => {
  for (const start of NOT_REPLAYING) {
    it(`${start} reaches neither of the replay's files`, () => {
      const reached = reach(start);
      expect(reached.size).toBeGreaterThan(1);
      expect(REPLAYING.filter((f) => reached.has(f))).toEqual([]);
    });
  }

  it("the v3 commands reach the replay's live wiring by a dynamic import, and it reaches the replay and the transport", () => {
    expect(reach(join('cli', 'v3', 'index.ts')).has('cli/v3/resend-held.ts')).toBe(true);
    const reached = reach('cli/v3/resend-held.ts');
    expect(['hand/resend-held.ts', 'hand/transport.ts'].filter((f) => reached.has(f))).toEqual(['hand/resend-held.ts', 'hand/transport.ts']);
  });
});
