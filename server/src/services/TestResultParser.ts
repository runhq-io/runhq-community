/**
 * TestResultParser — turns a FAILED (or stopped-partway) test run's raw output
 * into a structured {@link TestReport} via a single structured model call (the
 * server's model, `modelProvider/ModelRouter.ts`). Mirrors ProjectSetupService's
 * pattern: the model is forced onto the schema, but its output is never trusted
 * (all fields clamped).
 *
 * Best-effort by contract: `parse` NEVER throws. When there is no model, or it
 * errors or times out, it resolves to `null` — no analysis happened, which says
 * nothing about the test output itself. The failure UI then shows the raw log
 * (kept on the record). `parseConfidence: 'low'` is reserved for the model's
 * verdict that the output did not identify the failures, which is what marks
 * the output as needing improvement.
 */
import type { TestReport } from '@runhq/server-protocol';
import type { ServerModel } from './modelProvider/ModelProvider.js';

const PARSE_MODEL = 'claude-haiku-4-5-20251001';
const PARSE_TIMEOUT_MS = 60_000;
/** Cap on test output handed to the model; failures cluster at the end, so tail-bias. */
const MAX_OUTPUT_CHARS = 24_000;
const MAX_FAILING_TESTS = 50;

const REPORT_TOOL = {
  name: 'submit_test_report',
  description: 'Submit a structured summary of a failing test run.',
  input_schema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description: 'One sentence: how many tests failed and the gist, e.g. "3 of 128 tests failed in the auth suite".',
      },
      failingTests: {
        type: 'array',
        description: 'Each test that failed, as specifically as the output allows. Empty only if no discrete tests can be identified.',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Test name / title.' },
            file: { type: 'string', description: 'Source file the test lives in, if shown.' },
            error: { type: 'string', description: 'The failure message / assertion, trimmed to the essential lines.' },
          },
          required: ['name', 'error'],
        },
      },
      parseConfidence: {
        type: 'string',
        enum: ['high', 'low'],
        description: 'high when the output names each failing test and its error unambiguously; low when you had to guess which tests failed or why (the failures are missing, buried in noise, or cut off).',
      },
    },
    required: ['summary', 'failingTests', 'parseConfidence'],
  },
} as const;

export interface TestResultParserDeps {
  /** The server's model (`ModelRouter`). Null disables parsing. */
  model: ServerModel | null;
}

export class TestResultParser {
  constructor(private deps: TestResultParserDeps) {}

  /**
   * `stopped`: the run was stopped partway (Stop / Ctrl+C) rather than exiting
   * non-zero — it may not have failed anything yet, and an empty `failingTests`
   * then means exactly that.
   */
  async parse(input: { testCommand: string; output: string; stopped?: boolean }): Promise<TestReport | null> {
    if (!this.deps.model) return null;
    const output = input.output.length > MAX_OUTPUT_CHARS ? input.output.slice(-MAX_OUTPUT_CHARS) : input.output;
    const system = input.stopped
      ? 'You analyze the output of a test run that was stopped partway, before it finished. It may have had no failures yet. ' +
        'Identify each test the output shows FAILING and its error; never list a test that passed or had not run. ' +
        'If nothing had failed, submit an empty failingTests and a summary saying no tests had failed before it was stopped. ' +
        'Set parseConfidence to "low" only when the output shows failures but does not let you tell which tests failed or why. ' +
        'Always answer by calling submit_test_report.'
      : 'You analyze failing test output. Identify each failing test and its error, and summarize concisely. ' +
        'Set parseConfidence to "low" only when the output does not let you tell which tests failed or why; ' +
        'output that is long or starts mid-run is still "high" if every failure in it is named with its error. ' +
        'Always answer by calling submit_test_report.';
    const user = input.stopped
      ? `The test command was:\n${input.testCommand}\n\nIt was stopped partway. Here is its output up to then (tail):\n\n${output}`
      : `The test command was:\n${input.testCommand}\n\nIt exited non-zero. Here is its output (tail):\n\n${output}`;
    try {
      return this.sanitize(await this.deps.model.structured({
        role: 'analysis',
        caller: 'Test Failure Parse',
        model: PARSE_MODEL,
        system,
        user,
        tool: REPORT_TOOL,
        maxTokens: 2048,
        timeoutMs: PARSE_TIMEOUT_MS,
      }));
    } catch {
      // No answer (logged by the router): the run shows its raw output.
      return null;
    }
  }

  // ── output sanitization (model is forced onto the schema, but never trusted) ─

  private sanitize(input: Record<string, unknown>): TestReport {
    const summary = typeof input.summary === 'string' && input.summary.trim()
      ? input.summary.trim().slice(0, 300)
      : 'Tests failed.';
    const failingTests = Array.isArray(input.failingTests)
      ? input.failingTests
          .filter((t): t is Record<string, unknown> => typeof t === 'object' && t !== null)
          .map((t) => ({
            name: typeof t.name === 'string' ? t.name.trim().slice(0, 300) : '',
            file: typeof t.file === 'string' && t.file.trim() ? t.file.trim().slice(0, 300) : undefined,
            error: typeof t.error === 'string' ? t.error.trim().slice(0, 1000) : '',
          }))
          .filter((t) => t.name.length > 0)
          .slice(0, MAX_FAILING_TESTS)
      : [];
    const parseConfidence: TestReport['parseConfidence'] = input.parseConfidence === 'high' ? 'high' : 'low';
    return { summary, failingTests, parseConfidence };
  }
}
