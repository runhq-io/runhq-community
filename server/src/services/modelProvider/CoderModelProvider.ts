/**
 * claude-code / codex — a model call answered by the coder CLI on this
 * computer, headless, on the sign-in its owner made there. What RunHQ Free's
 * server features run on: nothing here touches RunHQ's keys or credit.
 *
 * One call is one `runHeadlessCoder` run (the engine the PR audit's CLI path
 * already uses): no tools, none of the account's MCP servers, settings or
 * skills (`isolated`), in an empty directory of the server's own. The prompts
 * these calls carry quote text the server did not write — a ticket, terminal
 * output, a repo's files — so the run is only the prompt, the schema and the
 * model: the worst a hostile prompt can do is a wrong answer, exactly as on
 * the hosted call it replaces.
 *
 * The answer's shape is the CLI's schema flag (`strictSchema.ts`), the
 * headless twin of a forced tool call. A text call asks for `{ text }`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  HeadlessCoderSignInError,
  runHeadlessCoder,
  type CoderKind,
  type HeadlessCoderRun,
} from '../headlessCoder.js';
import { ModelCallError, type ModelCall, type ModelProvider, type ModelProviderId, type StructuredModelCall } from './ModelProvider.js';
import { dropNulls, toStrictSchema } from './strictSchema.js';

/**
 * Added to a call's own timeout: starting the CLI and its first request take
 * seconds an HTTP call does not spend, and callers size `timeoutMs` for HTTP.
 */
export const CLI_STARTUP_ALLOWANCE_MS = 45_000;

/**
 * CLI runs at once, per provider. Each is a process of a few hundred MB on the
 * owner's own computer; the rest wait their turn (a call's timeout starts when
 * its run does).
 */
export const MAX_CONCURRENT_CLI_RUNS = 2;

const TEXT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: { text: { type: 'string', description: 'The whole answer, as plain text.' } },
} as const;

export const PROVIDER_ID_OF: Record<CoderKind, ModelProviderId> = { claude: 'claude-code', codex: 'codex' };

export interface CoderModelProviderDeps {
  kind: CoderKind;
  /** A directory of the server's own for the runs' cwd; created on first use. */
  workDir: string;
  /** Seam for tests — the real one spawns the CLI. */
  run?: (run: HeadlessCoderRun) => Promise<Record<string, unknown>>;
}

export class CoderModelProvider implements ModelProvider {
  readonly id: ModelProviderId;
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly deps: CoderModelProviderDeps) {
    this.id = PROVIDER_ID_OF[deps.kind];
  }

  async text(call: ModelCall): Promise<string> {
    const answer = await this.ask(call, TEXT_SCHEMA);
    const text = typeof answer.text === 'string' ? answer.text.trim() : '';
    if (!text) throw new ModelCallError(`${call.caller}: the model returned no text`, 'failed', this.id);
    return text;
  }

  async structured(call: StructuredModelCall): Promise<Record<string, unknown>> {
    return dropNulls(await this.ask(call, toStrictSchema(call.tool.input_schema)));
  }

  private async ask(call: ModelCall, schema: unknown): Promise<Record<string, unknown>> {
    await this.acquire(call.signal);
    try {
      fs.mkdirSync(this.deps.workDir, { recursive: true });
      return await (this.deps.run ?? runHeadlessCoder)({
        kind: this.deps.kind,
        callSource: 'server_feature',
        prompt: call.user,
        // In place of the CLI's own coding prompt: this is a question, not a task in a repo.
        systemPrompt: call.system,
        schema,
        cwd: this.deps.workDir,
        scratchDir: this.deps.workDir,
        // Codex has no Anthropic model ids; it answers on its own default.
        ...(this.deps.kind === 'claude' && call.model ? { model: call.model } : {}),
        tools: 'none',
        isolated: true,
        timeoutMs: call.timeoutMs + CLI_STARTUP_ALLOWANCE_MS,
        ...(call.signal ? { signal: call.signal } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ModelCallError(`${call.caller}: ${message}`, err instanceof HeadlessCoderSignInError ? 'sign_in' : 'failed', this.id);
    } finally {
      this.release();
    }
  }

  /** Take a run slot, waiting for one if all are busy. A cancelled wait gives its place up. */
  private acquire(signal?: AbortSignal): Promise<void> {
    if (this.running < MAX_CONCURRENT_CLI_RUNS) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        this.waiting.splice(this.waiting.indexOf(grant), 1);
        reject(new ModelCallError('cancelled while waiting for a coder run', 'failed', this.id));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(grant);
    });
  }

  /** Hand the slot to the next waiter, or free it. */
  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running--;
  }
}

/** Where the coder providers run, under the server's data dir. */
export function coderModelWorkDir(dataDir: string): string {
  return path.join(dataDir, 'server-ai');
}
