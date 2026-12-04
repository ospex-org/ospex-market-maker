// The two test gates: `yarn test` (vitest.config.ts) and `yarn test:rig` (vitest.rig.config.ts). Every test file in
// the repository is selected by exactly one of them, and a file the rig gate selects needs the courier's checkout.

import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

import rig from '../vitest.rig.config.js';
import unit from '../vitest.config.js';

const ROOT = join(__dirname, '..');

/** A glob of the forms the configs use (`**` for any folders, `*` within one name) as a regular expression. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 2;
    } else if (c === '*') re += '[^/]*';
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p));
    else out.push(relative(ROOT, p).split(sep).join('/'));
  }
  return out;
}

const includes = (config: { test?: { include?: string[] } }) => (config.test?.include ?? []).map(globToRegExp);

describe('the test gates', () => {
  const all = [...files(join(ROOT, 'src')), ...files(join(ROOT, 'tests'))];
  const tests = all.filter((f) => /\.(test|rig)\.ts$/.test(f));
  const unitSel = includes(unit as never);
  const rigSel = includes(rig as never);
  const inUnit = (f: string) => unitSel.some((r) => r.test(f));
  const inRig = (f: string) => rigSel.some((r) => r.test(f));

  it('the glob reading is right: the control', () => {
    expect(globToRegExp('tests/**/*.test.ts').test('tests/a.test.ts')).toBe(true);
    expect(globToRegExp('tests/**/*.test.ts').test('tests/x/y/a.test.ts')).toBe(true);
    expect(globToRegExp('tests/**/*.test.ts').test('tests/a.rig.ts')).toBe(false);
    expect(globToRegExp('tests/rig/**/*.rig.ts').test('tests/rig/set.rig.ts')).toBe(true);
    expect(globToRegExp('tests/rig/**/*.rig.ts').test('tests/set.rig.ts')).toBe(false);
  });

  it('every test file is in exactly one gate', () => {
    expect(tests.length).toBeGreaterThan(0);
    const wrong = tests.filter((f) => Number(inUnit(f)) + Number(inRig(f)) !== 1);
    expect(wrong).toEqual([]);
  });

  it('the rig gate holds the rig files and nothing else; the unit gate holds none of them', () => {
    const rigFiles = tests.filter(inRig);
    expect(rigFiles.length).toBeGreaterThan(0);
    expect(rigFiles.every((f) => f.startsWith('tests/rig/') && f.endsWith('.rig.ts'))).toBe(true);
    expect(tests.filter((f) => f.startsWith('tests/rig/')).every((f) => f.endsWith('.rig.ts'))).toBe(true);
    expect(tests.filter(inUnit).some((f) => f.endsWith('.rig.ts'))).toBe(false);
  });

  it('the rig gate fails, never skips, without the courier: its setup is in its config', () => {
    expect((rig as { test?: { globalSetup?: string[] } }).test?.globalSetup).toEqual(['tests/rig/setup.ts']);
  });
});
