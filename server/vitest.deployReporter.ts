import { relative } from 'node:path';
import type { RunnerTestFile } from 'vitest';
import type { TestModule } from 'vitest/node';
import { DotReporter } from 'vitest/reporters';

/**
 * Vitest reporter for the Deploy page's test step (scripts/deploy-test.sh).
 *
 * Deploy runs the command in a PTY and keeps all of its output, ANSI stripped,
 * so every redraw a TTY reporter makes is saved as more lines. Vitest's own
 * TTY renderers redraw a block in place every 16 ms to 1 s. Under vitest 2
 * that made one run print 475,527 lines. So this is the `dot` reporter in its
 * non-TTY mode, where each finished test appends one character and nothing is
 * redrawn. Failures are still printed in full (error, diff, code frame, stack)
 * by vitest's error summary, followed by vitest's run summary.
 *
 * The one thing added: after the summary, the names of the tests that failed,
 * plus suites or modules that failed outside a test (collection or hook
 * errors). The detail for each one is printed above it.
 */
export default class DeployReporter extends DotReporter {
  constructor() {
    super({ isTTY: false });
  }

  override onFinished(files: RunnerTestFile[] = this.ctx.state.getFiles(), errors: unknown[] = this.ctx.state.getUnhandledErrors()): void {
    super.onFinished(files, errors);

    const failed: string[] = [];
    for (const file of files) {
      const module = this.ctx.state.getReportedEntity(file) as TestModule | undefined;
      if (!module) continue;
      const path = relative(this.ctx.config.root, module.moduleId);
      if (module.errors().length > 0) failed.push(`${path} (module failed to run)`);
      for (const suite of module.children.allSuites()) {
        if (suite.errors().length > 0) failed.push(`${path} > ${suite.fullName} (suite hook failed)`);
      }
      for (const test of module.children.allTests('failed')) failed.push(`${path} > ${test.fullName}`);
    }
    if (errors.length > 0) failed.push(`${errors.length} unhandled error${errors.length === 1 ? '' : 's'} (see "Unhandled Errors" above)`);
    if (failed.length === 0) return;

    this.log(`Failed (${failed.length}):`);
    for (const line of failed) this.log(`  ${line}`);
  }
}
