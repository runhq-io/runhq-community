/**
 * DeployFailureSummarizer — says in a sentence or two why a deploy command
 * failed, read from the tail of its output by one structured model call (the
 * server's model, `modelProvider/ModelRouter.ts`). Shown under "Deploy failed"
 * in the Deploy tab, above the raw log it was read from.
 *
 * Best-effort by contract: `summarize` NEVER throws, and resolves to null when
 * no summary could be made (no model, an error, a timeout, an empty answer) —
 * the panel then shows the log alone.
 */
import type { ServerModel } from './modelProvider/ModelProvider.js';

// The same model the test-failure parse uses: a cheap read of a log tail.
const SUMMARY_MODEL = 'claude-haiku-4-5-20251001';
const SUMMARY_TIMEOUT_MS = 60_000;
/** Cap on output handed to the model; the error is at the end, so tail-bias. */
const MAX_OUTPUT_CHARS = 24_000;
export const DEPLOY_FAILURE_SUMMARY_MAX = 400;

const SUMMARY_TOOL = {
  name: 'submit_deploy_failure_summary',
  description: 'Submit why the deploy failed.',
  input_schema: {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description:
          'One or two plain sentences naming the step that failed and the error that stopped it, with the specific ' +
          'file, package, setting or service when the output names it, e.g. "The Docker build failed at `npm ci`: ' +
          'package-lock.json is out of sync with package.json." No advice, no preamble.',
      },
    },
    required: ['summary'],
  },
} as const;

export interface DeployFailureSummarizerDeps {
  /** The server's model (`ModelRouter`). Null disables summaries. */
  model: ServerModel | null;
}

export class DeployFailureSummarizer {
  constructor(private deps: DeployFailureSummarizerDeps) {}

  async summarize(input: { command: string; exitCode: number | null; output: string }): Promise<string | null> {
    if (!input.output.trim()) return null;
    const output = input.output.length > MAX_OUTPUT_CHARS ? input.output.slice(-MAX_OUTPUT_CHARS) : input.output;
    if (!this.deps.model) return null;
    let answer: Record<string, unknown>;
    try {
      answer = await this.deps.model.structured({
        role: 'analysis',
        caller: 'Deploy Failure Summary',
        model: SUMMARY_MODEL,
        system:
          'You read the output of a deploy command that failed and say why it failed. Find the first real error — ' +
          'not the cascade of "exit code 1" lines that follow it — and name it. If the output does not show why, ' +
          'say what it does show (the last step reached). Always answer by calling submit_deploy_failure_summary.',
        user:
          `The deploy command was:\n${input.command}\n\n` +
          `It exited ${input.exitCode ?? 'non-zero'}. Here is its output (tail):\n\n${output}`,
        tool: SUMMARY_TOOL,
        maxTokens: 512,
        timeoutMs: SUMMARY_TIMEOUT_MS,
      });
    } catch {
      // No answer (logged by the router): the failed run shows without a summary.
      return null;
    }
    const summary = typeof answer.summary === 'string' ? answer.summary.trim() : '';
    if (!summary) return null;
    return summary.length > DEPLOY_FAILURE_SUMMARY_MAX
      ? `${summary.slice(0, DEPLOY_FAILURE_SUMMARY_MAX - 1).trimEnd()}…`
      : summary;
  }
}
