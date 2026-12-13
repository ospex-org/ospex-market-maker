import { defineConfig } from 'vitest/config';

import { FIXTURES_DIR } from '../reporter.js';

// Made-up test files that the offline checks run through the battery's reporter, to see what it keeps of each directive.
// Only those checks select them: no other config includes this folder.
export default defineConfig({
  test: {
    include: [`${FIXTURES_DIR}/*.fixture.ts`],
  },
});
