import { writeFileSync } from 'node:fs';
import type { Reporter, SerializedError, TestModule, TestRunEndReason } from 'vitest/node';

/** The variable that names the file this reporter writes; the battery sets it for each run. */
export const REPORT_VARIABLE = 'BREAKS_REPORT';

/** The battery's folder, from the repo's root. */
export const BREAKS_DIR = 'tests/breaks';

/** The path a run gives Vitest to load this reporter, from the repo's root. */
export const REPORTER_FILE = `./${BREAKS_DIR}/reporter.ts`;

/** The made-up test files the offline checks run through this reporter, from the repo's root. */
export const FIXTURES_DIR = `${BREAKS_DIR}/fixtures`;

/** Vitest's own entry, from the repo's root, that every run of the battery starts with Node. */
export const VITEST_BIN = ['node_modules', 'vitest', 'vitest.mjs'];

interface RawError {
  name?: string;
  message: string;
  stack?: string;
}

function raw(errors: ReadonlyArray<RawError> | undefined): { name: string; message: string; stack: string }[] {
  return (errors ?? []).map((error) => ({ name: error.name ?? '', message: error.message, stack: error.stack ?? '' }));
}

function moduleOf(module: TestModule): {
  file: string;
  errors: ReturnType<typeof raw>;
  suites: { name: string; mode: string; fails: boolean }[];
  cases: { name: string; mode: string; fails: boolean; state: string; errors: ReturnType<typeof raw> }[];
} {
  const suites = [...module.children.allSuites()];
  return {
    file: module.moduleId,
    errors: [...raw(module.errors()), ...suites.flatMap((suite) => raw(suite.errors()))],
    suites: suites.map((suite) => ({ name: suite.fullName, mode: suite.options.mode, fails: suite.options.fails === true })),
    cases: [...module.children.allTests()].map((item) => {
      const result = item.result();
      return { name: item.fullName, mode: item.options.mode, fails: item.options.fails === true, state: result.state, errors: raw(result.errors) };
    }),
  };
}

/**
 * Writes, when the run ends, every file, suite, case, state and error as the run reported them, with nothing read into
 * them: each suite's and case's declared mode, and whether it declares that it fails, which Vitest reports as a pass.
 */
export default class BreaksReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>, unhandled: ReadonlyArray<SerializedError>, reason: TestRunEndReason): void {
    const path = process.env[REPORT_VARIABLE];
    if (path === undefined || path === '') throw new Error(`${REPORT_VARIABLE} is not set: the battery names the report's file`);
    writeFileSync(path, JSON.stringify({ reason, unhandled: raw(unhandled), modules: modules.map(moduleOf) }), { flag: 'wx' });
  }
}
