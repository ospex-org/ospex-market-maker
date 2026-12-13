import { defineConfig } from 'vitest/config';

// The battery's offline checks: its runner's refusals on made-up reports, and its reporter on made-up test files, with no plant and no rig.
// `yarn test:breaks` runs them before any row; neither `yarn test` nor `yarn test:rig` selects them.
export default defineConfig({
  test: {
    include: ['tests/breaks/**/*.check.ts'],
  },
});
