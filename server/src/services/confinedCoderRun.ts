/**
 * One prompt answered by this workspace's Claude Code or Codex, confined. Used
 * for prompts that carry untrusted input: the PR audit of an untrusted job's
 * pull request runs here, because its prompt carries that
 * job's model-written patch verbatim. Every run gets:
 *
 *  - a fresh, empty directory per run (`<dataDir>/confined-runs/<runId>`), the
 *    only part of the disk the sandbox binds, removed when the run ends;
 *  - the strictest sandbox (`SandboxSpawnService` strict: no project, no
 *    allowlist, the server's secrets unset, a private /tmp and /proc), with
 *    the coder signed in through a dedicated coder home that sees only the
 *    account's credential files;
 *  - no tools, and none of the account's MCP servers, settings, skills or
 *    codex config (`isolated`; a codex whose shell cannot be turned off is
 *    refused).
 *
 * A workspace that cannot sandbox refuses the run rather than run it bare.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SandboxUnavailableError, type SandboxSpawnService } from './SandboxSpawnService.js';
import { coderHomeDirFor, prepareCoderHome as realPrepareCoderHome } from './coderHome.js';
import { HeadlessCoderUnconfinableError, runHeadlessCoder, type CoderKind, type HeadlessCoderRun } from './headlessCoder.js';
import type { CallSource } from './coderUsageAttribution.js';

/** The coder home every confined run signs in through: credentials only, nothing of the account's own. */
export const CONFINED_CODER_AGENT_ID = 'confined-prompt';

export class ConfinedCoderUnconfinableError extends Error {
  override name = 'ConfinedCoderUnconfinableError';
}

export interface ConfinedCoderRunInput {
  runId: string;
  kind: CoderKind;
  /** What the run is for: its `X-Call-Source` (coderUsageAttribution.ts). */
  callSource: CallSource;
  prompt: string;
  schema: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Model / effort the caller pins (the PR audit pins its review model); absent: the CLI's own. */
  model?: string;
  effort?: string;
}

export interface ConfinedCoderRunDeps {
  dataDir: string;
  /** HOME of the account the coders are signed in under. */
  ownerHome: string;
  sandboxSpawnService: Pick<SandboxSpawnService, 'wrapCommand'>;
  prepareCoderHome?: typeof realPrepareCoderHome;
  runCoder?: (run: HeadlessCoderRun) => Promise<Record<string, unknown>>;
}

const RUN_ID = /^[A-Za-z0-9-]{1,100}$/;

export async function runConfinedCoder(input: ConfinedCoderRunInput, deps: ConfinedCoderRunDeps): Promise<Record<string, unknown>> {
  if (!RUN_ID.test(input.runId)) throw new ConfinedCoderUnconfinableError(`Refused run id ${JSON.stringify(input.runId)}`);
  const scratch = path.join(deps.dataDir, 'confined-runs', input.runId);
  const homeDir = coderHomeDirFor(deps.dataDir, CONFINED_CODER_AGENT_ID);
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  try {
    (deps.prepareCoderHome ?? realPrepareCoderHome)(homeDir, deps.ownerHome, scratch);
    const wrap: HeadlessCoderRun['wrap'] = (spawn) => {
      try {
        const wrapped = deps.sandboxSpawnService.wrapCommand({
          state: { projectId: CONFINED_CODER_AGENT_ID, enabled: true, trusted: false, strict: true, projectFolder: scratch, allowlist: [], deniedGlobs: [] },
          command: spawn.command,
          commandArgs: spawn.args,
          cwd: scratch,
          sessionDir: scratch,
          coderHomeDir: homeDir,
        });
        return { command: wrapped.command, args: wrapped.args, cwd: scratch };
      } catch (err) {
        if (err instanceof SandboxUnavailableError) throw new ConfinedCoderUnconfinableError('This workspace cannot sandbox a coder run, so it will not run a confined one');
        throw err;
      }
    };
    return await (deps.runCoder ?? runHeadlessCoder)({
      kind: input.kind, callSource: input.callSource, prompt: input.prompt, schema: input.schema, cwd: scratch, scratchDir: scratch,
      tools: 'none', isolated: true, timeoutMs: input.timeoutMs, wrap, ...(input.signal ? { signal: input.signal } : {}),
      ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}),
    });
  } catch (err) {
    if (err instanceof HeadlessCoderUnconfinableError) throw new ConfinedCoderUnconfinableError(err.message);
    throw err;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
