import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** The command's module, and the rig's harness that drives the maker pass by pass. */
const RUN = readFileSync(new URL('./run.ts', import.meta.url), 'utf8');
const HARNESS = readFileSync(new URL('../../../tests/rig/maker.ts', import.meta.url), 'utf8');

/** The calls that make up the maker's wiring: only `openMaker` makes them. */
const WIRING = ['startMaker(', 'readSet(', 'runPass(', 'runLoop(', 'runReadPhase(', 'freshMemory(', 'stopEverything(', 'new EventWriter(', 'new Episodes(', 'new CourierClient(', 'new ChainNode('];

/** The text of `runV3`, from its declaration to the end of the module. */
const RUN_V3 = RUN.slice(RUN.indexOf('export async function runV3('));

/** The text of `openMaker`, from its declaration to the next exported declaration. */
const OPEN_MAKER = RUN.slice(RUN.indexOf('export async function openMaker('), RUN.indexOf('export async function runV3('));

describe("the rig and `v3 run` share one wiring", () => {
  it('`v3 run` opens the maker through `openMaker` and makes none of the wiring’s calls itself', () => {
    expect(RUN_V3.length).toBeGreaterThan(0);
    expect(RUN_V3.split('openMaker(')).toHaveLength(2);
    for (const call of WIRING) expect(RUN_V3.includes(call), call).toBe(false);
  });

  it('`openMaker` makes the wiring’s calls', () => {
    for (const call of ['startMaker(', 'readSet(', 'runPass(', 'runLoop(']) expect(OPEN_MAKER.includes(call), call).toBe(true);
  });

  it('the harness imports `openMaker` from the command’s module, calls it once, and makes none of the wiring’s calls itself', () => {
    expect(HARNESS).toMatch(/import \{ openMaker, [^}]*\} from '\.\.\/\.\.\/src\/cli\/v3\/run\.js';/);
    expect(HARNESS.split('openMaker(')).toHaveLength(2);
    for (const call of WIRING) expect(HARNESS.includes(call), call).toBe(false);
  });
});
