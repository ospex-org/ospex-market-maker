import { writeFileSync } from 'node:fs';
import type { Reporter, SerializedError, TestModule, TestRunEndReason } from 'vitest/node';

/** The variable that names the file this reporter writes; the battery sets it for each run. */
export const REPORT_VARIABLE = 'BREAKS_REPORT';

interface RawError {
  name?: string;
  message: string;
  stack?: string;
}

function raw(errors: ReadonlyArray<RawError> | undefined): { name: string; message: string; stack: string }[] {
  return (errors ?? []).map((error) => ({ name: error.name ?? '', message: error.message, stack: error.stack ?? '' }));
}

function moduleOf(module: TestModule): { file: string; errors: ReturnType<typeof raw>; cases: { name: string; mode: string; state: string; errors: ReturnType<typeof raw> }[] } {
  const suiteErrors = [...module.children.allSuites()].flatMap((suite) => raw(suite.errors()));
  return {
    file: module.moduleId,
    errors: [...raw(module.errors()), ...suiteErrors],
    cases: [...module.children.allTests()].map((item) => {
      const result = item.result();
      return { name: item.fullName, mode: item.options.mode, state: result.state, errors: raw(result.errors) };
    }),
  };
}

/** Writes, when the run ends, every file, case, state and error as the run reported them, with nothing read into them. */
export default class BreaksReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>, unhandled: ReadonlyArray<SerializedError>, reason: TestRunEndReason): void {
    const path = process.env[REPORT_VARIABLE];
    if (path === undefined || path === '') throw new Error(`${REPORT_VARIABLE} is not set: the battery names the report's file`);
    writeFileSync(path, JSON.stringify({ reason, unhandled: raw(unhandled), modules: modules.map(moduleOf) }), { flag: 'wx' });
  }
}
