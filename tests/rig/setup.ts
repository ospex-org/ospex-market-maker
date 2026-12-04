import { existsSync } from 'node:fs';
import { join } from 'node:path';

// The rig suite fails, and never skips, when what it needs is missing: the courier's checkout, its chain rig, the
// contracts' build, or the throwaway database's address. A dead courier or database fails the tests that use it.
export default function setup(): void {
  const dir = process.env.OSPEX_COURIER_DIR;
  if (dir === undefined || dir === '') throw new Error('rig: OSPEX_COURIER_DIR is not set; the rig tests need the courier checkout at its pin');
  for (const part of ['tests/support/rig.ts', 'tests/support/stack.ts', 'docs/API.md', 'contracts/out/OspexMatching.sol/OspexMatching.json']) {
    if (!existsSync(join(dir, part))) throw new Error(`rig: the courier checkout has no ${part}; install it and build its contracts first`);
  }
  if (process.env.TEST_DATABASE_URL === undefined || process.env.TEST_DATABASE_URL === '') {
    throw new Error('rig: TEST_DATABASE_URL is not set; the courier tests need a throwaway database on the loopback');
  }
}
