/**
 * CodexExecEngine — a Codex agent answers a chat through `codex exec --json`.
 *
 * Codex has no long-lived stream-json process to keep: every turn is a
 * `codex exec` that ends when the answer does. The conversation lives in
 * the CLI's own thread on disk, so the second turn is
 * `codex exec resume <thread_id>` — the room remembers the thread id
 * (`thread.started` → `rememberSession`) and the model remembers the room.
 * A thread that cannot be resumed (a rebuilt workspace, a pruned rollout —
 * codex says so on stderr, exits 0 and prints nothing) starts the room over,
 * once, under a new thread the room remembers from then on.
 *
 * The assistant's tools reach the CLI through the stdio MCP shim
 * (`../mcp/stdioBridge.ts`), registered as `-c mcp_servers.runhq.*` config
 * overrides — scoped to this process, nothing written to the account's
 * config — with a per-turn credential in the shim's env; `TurnRegistry`
 * resolves each call to the turn's own `call`, so the service's permission
 * checks, action log and call cap run exactly as they do for `ApiEngine`.
 *
 * `--json` narrates the run as JSONL and `spawnLines` hands each line over
 * the moment it is complete; `CodexTraceMapper` turns it into the stream-json
 * vocabulary the room renders and the engine emits it as it goes. Codex
 * exits 0 even when it fails (a usage-limit refusal, an unresumable thread),
 * so the exit code is not the verdict: `turn.completed` is.
 *
 * Spawned without a shell; the prompt rides stdin (`-`), never argv.
 */

import { codexTomlKey, codexTomlString, DEFAULT_HEADLESS_TIMEOUT_MS, renderCodexPrompt, spawnLines, tail, type SpawnLinesOptions, type SpawnLinesResult } from '../../services/headlessCoder.js';
import { codexGatewayOverrides, readCodexGateway, type CodexGateway } from '../../services/codexSessions/codexGateway.js';
import { codexHomeDir } from '../../services/codexSessions/codexModelCatalog.js';
import { ASSISTANT_MCP_SERVER, type TurnRegistry } from '../mcp/TurnRegistry.js';
import type { AssistantEngine, EngineResult, EngineTurn, TurnImage } from './AssistantEngine.js';
import { CodexTraceMapper } from './codexTraceMapper.js';
import { renderTranscript } from './transcript.js';

export type CodexSpawn = (command: string, args: string[], cwd: string, opts: SpawnLinesOptions) => Promise<SpawnLinesResult>;

export interface CodexExecEngineDeps {
  /** Model override; null for the CLI's default. */
  model: string | null;
  registry: TurnRegistry;
  /** http://127.0.0.1:<port> — where the shim calls back. */
  serverUrl: string;
  /** Absolute path of the compiled shim (dist/assistant/mcp/stdioBridge.js). */
  shimPath: string;
  /** The workspace data dir — cwd when the turn has no project. */
  fallbackCwd: string;
  timeoutMs?: number;
  /** Defaults to `spawnLines`; a seam for tests. */
  spawn?: CodexSpawn;
  /** The RunHQ pool's Codex provider while Codex runs on it; defaults to reading the live config.toml. A seam for tests. */
  codexGateway?: () => CodexGateway | null;
}

export interface CodexExecArgsInput {
  cwd: string;
  /** The thread to resume; null starts one. */
  threadId: string | null;
  model: string | null;
  mcp: { command: string; args: string[]; env: Record<string, string> };
  images: TurnImage[];
  /** An unattended turn: web search off (R104), and no user config — its MCP servers, plugins, apps (R138). */
  noWeb?: boolean;
  /**
   * The RunHQ pool's Codex provider while Codex runs on it. A turn without the user config would not find it there,
   * so it is named in overrides; its token goes in the spawn's environment (`codexGatewayOverrides`).
   */
  gateway?: CodexGateway | null;
}

/**
 * The argv for one turn. Pure, so the shape is unit-testable.
 *
 * `exec resume <id>` takes the same `--json`, `-c`, `-i`, `-m` and
 * `--skip-git-repo-check` as `exec` (verified against codex-cli 0.154.0) but
 * NOT `--sandbox` or `--cd`: the sandbox goes in as the equivalent config
 * key, and the working directory is the spawn's cwd — the thread's own.
 */
export function buildCodexExecArgs(input: CodexExecArgsInput): string[] {
  const args = input.threadId ? ['exec', 'resume', input.threadId, '--json'] : ['exec', '--json'];
  // `-i` is variadic on `exec` (`-i <FILE>...`): one flag per image, placed
  // before the next flag so nothing else is read as a file — least of all the
  // trailing `-`.
  for (const image of input.images) args.push('-i', image.path);
  if (input.threadId) {
    args.push('-c', `sandbox_mode=${codexTomlString('read-only')}`);
  } else {
    // read-only is the strongest sandbox codex offers short of refusing to
    // run; the cwd need not be a repo (a project folder may be anything), and
    // codex otherwise refuses to start outside one.
    args.push('--sandbox', 'read-only', '--cd', input.cwd);
  }
  args.push('--skip-git-repo-check');
  if (input.model) args.push('--model', input.model);
  // Web content is outsider text with no door to pass through (R104), and an
  // unattended turn loads none of the user's own MCP servers, plugins or apps
  // (R138): `--ignore-user-config` skips $CODEX_HOME/config.toml (auth still
  // comes from CODEX_HOME), so the only MCP server is the assistant's, below.
  if (input.noWeb) {
    args.push('-c', 'web_search="disabled"', '--ignore-user-config');
    if (input.gateway) args.push(...codexGatewayOverrides(input.gateway).args);
  }
  // MCP servers go in as config overrides — the same `mcp_servers.<name>`
  // table a user would write in ~/.codex/config.toml, scoped to this
  // process. `env` is a TOML inline table; the array and the table are built
  // from `codexTomlString` so a quote or backslash in a value cannot break
  // the override.
  const key = `mcp_servers.${codexTomlKey(ASSISTANT_MCP_SERVER)}`;
  args.push('-c', `${key}.command=${codexTomlString(input.mcp.command)}`);
  args.push('-c', `${key}.args=[${input.mcp.args.map(codexTomlString).join(',')}]`);
  const table = Object.entries(input.mcp.env).map(([k, v]) => `${codexTomlKey(k)}=${codexTomlString(v)}`).join(',');
  args.push('-c', `${key}.env={${table}}`);
  // `-` is codex's documented "read the prompt from stdin" argument.
  args.push('-');
  return args;
}

export class CodexExecEngine implements AssistantEngine {
  readonly kind = 'codex' as const;
  private readonly spawn: CodexSpawn;

  constructor(private readonly deps: CodexExecEngineDeps) {
    this.spawn = deps.spawn ?? spawnLines;
  }

  async run(turn: EngineTurn): Promise<EngineResult> {
    const { registry } = this.deps;
    // The credential lives exactly as long as the CLI: minted here, handed
    // to the shim through its environment and nothing else, and forgotten
    // in `finally` so a crashed or cancelled run leaves nothing a late shim
    // could use.
    const { handle, token } = registry.open(turn);
    try {
      const first = await this.exec(turn, turn.sessionId, { handle, token });
      if (first.ok) return { reply: first.reply };
      // A resume that never announced its thread had nothing to resume — the
      // stored thread is gone from this machine. Start the room over, once;
      // a fresh run that also fails is a real failure.
      if (turn.sessionId && !first.threadStarted) {
        const again = await this.exec(turn, null, { handle, token });
        if (again.ok) return { reply: again.reply };
        throw new Error(again.error);
      }
      throw new Error(first.error);
    } finally {
      registry.close(handle);
    }
  }

  /** One `codex exec`, streamed into the trace; `ok` iff codex completed the turn. */
  private async exec(turn: EngineTurn, threadId: string | null, credential: { handle: string; token: string }): Promise<
    { ok: true; reply: string } | { ok: false; error: string; threadStarted: boolean }
  > {
    const { model, serverUrl, shimPath, fallbackCwd } = this.deps;
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS;
    const cwd = turn.cwd ?? fallbackCwd;
    const noWeb = turn.unattended === true;
    const gateway = noWeb ? (this.deps.codexGateway ?? (() => readCodexGateway(codexHomeDir())))() : null;
    const args = buildCodexExecArgs({
      cwd,
      threadId,
      model,
      noWeb,
      gateway,
      mcp: {
        command: process.execPath,
        args: [shimPath],
        env: {
          RUNHQ_ASSISTANT_URL: serverUrl,
          RUNHQ_ASSISTANT_TURN: credential.handle,
          RUNHQ_ASSISTANT_TOKEN: credential.token,
        },
      },
      images: turn.attachments,
    });
    // Codex has no --append-system-prompt: the persona and the operator
    // layer ride at the top of the prompt as an <instructions> block. The
    // thread carries them from its first turn, but each turn's situation
    // block is new, so they go in every time.
    const prompt = renderCodexPrompt({ appendSystemPrompt: turn.system, prompt: renderTranscript(turn.messages) });

    const mapper = new CodexTraceMapper();
    const stray: string[] = [];
    const { code, stderr, timedOut } = await this.spawn('codex', args, cwd, {
      timeoutMs,
      input: prompt,
      ...(gateway ? { env: codexGatewayOverrides(gateway).env } : {}),
      signal: turn.signal,
      onLine: (line) => {
        const mapped = mapper.map(line);
        if (mapped.unparsed) stray.push(mapped.unparsed);
        // The thread is the room's from its first word: remembered as soon
        // as codex names it, so a turn that fails halfway still resumes.
        if (mapped.threadId && mapped.threadId !== turn.sessionId) turn.rememberSession(mapped.threadId);
        for (const event of mapped.events) turn.emit(event);
      },
    });

    if (timedOut) {
      return { ok: false, error: `codex did not finish within ${Math.round(timeoutMs / 1000)}s`, threadStarted: mapper.threadId !== null };
    }
    if (mapper.failure) return { ok: false, error: `codex failed: ${mapper.failure}`, threadStarted: mapper.threadId !== null };
    if (!mapper.completed) {
      const detail = tail(stderr) || tail(stray.join('\n')) || 'no output';
      return { ok: false, error: `codex ended without completing the turn (exit ${code}): ${detail}`, threadStarted: mapper.threadId !== null };
    }
    return { ok: true, reply: mapper.reply };
  }
}
