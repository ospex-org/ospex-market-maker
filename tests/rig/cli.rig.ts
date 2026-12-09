import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/** The longest one start of the whole command line under the TypeScript loader may take. */
const START_MS = 60_000;
/** A transaction hash made up for the line, naming no transaction. */
const TX = `0x${'b'.repeat(64)}`;
/** The command line's entry, as the user starts it. */
const CLI = join(process.cwd(), 'src', 'cli', 'index.ts');

/** A folder of its own for the settings path the line names; the line is refused before it is read. */
const FOLDER = mkdtempSync(join(tmpdir(), 'v3-cli-'));
afterAll(() => rmSync(FOLDER, { recursive: true, force: true }));

/** The whole command line started with `v3 cancel-held` and the given words: its exit status and its error output. */
function cancelHeldLine(args: string[]): { status: number | null; stderr: string } {
  const r = spawnSync(process.execPath, ['--import', 'tsx', CLI, 'v3', 'cancel-held', ...args], { encoding: 'utf8', timeout: START_MS });
  return { status: r.status, stderr: r.stderr };
}

describe('v3 cancel-held takes no hash, the whole command line started', () => {
  it('a typed hash as an argument: refused at the arguments, exit 1', () => {
    const r = cancelHeldLine(['-c', join(FOLDER, 'made-up.yaml'), TX]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('too many arguments');
  });

  it('a hash given as an option: refused at the arguments, exit 1', () => {
    const r = cancelHeldLine(['-c', join(FOLDER, 'made-up.yaml'), '--tx', TX]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown option '--tx'");
  });
});
