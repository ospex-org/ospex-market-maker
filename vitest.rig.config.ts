import { defineConfig } from 'vitest/config';

// The rig tests: the v3 reads against the courier's chain rig (anvil, with the pinned contracts deployed) and the
// courier itself, both from the courier's checkout named by OSPEX_COURIER_DIR. `yarn test` never selects these
// files (they end in `.rig.ts`), and this config selects nothing else.
export default defineConfig({
  test: {
    include: ['tests/rig/**/*.rig.ts'],
    globalSetup: ['tests/rig/setup.ts'],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
