import { defineConfig } from 'vitest/config';

// The battery's offline checks: its runner's refusals, run on made-up reports with no plant, no rig and no child.
// `yarn test:breaks` runs them before any row; neither `yarn test` nor `yarn test:rig` selects them.
export default defineConfig({
  test: {
    include: ['tests/breaks/**/*.check.ts'],
  },
});
