/**
 * Run a coder CLI (claude / codex) HEADLESSLY and get schema-shaped JSON back.
 *
 * This is the non-interactive twin of `workflow/executors/liveCoderDelivery.ts`.
 * That module talks to a coder that is ALIVE IN A PTY — it frames a human
 * message, injects keystrokes, and never sees a return value, because the coder
 * there is doing open-ended work and reports back through the job channel.
 *
 * Here the coder is a function: prompt in, JSON out, process exits. That is what
 * a server-side analysis (a PR audit, and any future model call we move off the
 * metered API) actually needs — a single answer, validated, with a timeout.
 *
 * Both CLIs can be constrained to a JSON Schema for their FINAL message
 * (`claude --json-schema`, `codex exec --output-schema`), which is the headless
 * equivalent of forcing a tool call on the API. So the caller gets the same
 * guarantee it had from the proxy's `tool_choice`: a payload shaped like the
 * schema, not free text to regex at.
 *
 * The tool loop is switched OFF by default (claude `--tools ""`, codex
 * `--sandbox read-only`). Callers pass everything the model needs in the
 * prompt, and the model answers from it. That keeps a headless run bounded,
 * side-effect-free, and — for the audit — a pure function of the diff, exactly
 * as the API call it replaces was.
 *
 * A `tools: 'write'` mode exists for the one class of caller that genuinely
 * needs the model to mutate files rather than just answer from them — an
 * instrumentation/edit pass over a throwaway git worktree the caller owns.
 * `'write'` widens the sandbox (claude gets `Edit`/`Write` added to its
 * allowlist; codex relaxes to `--sandbox workspace-write`) but is still
 * confined to `cwd` — it does not make this module safe to point at a repo
 * the caller cares about keeping.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CoderKind } from '../workflow/executors/liveCoderDelivery.js';
import { ensureClaudeTempDirOwnership } from '../utils/claudeTempDir.js';
import { asWorkload } from './workloadPriority.js';
import { cwdForJob } from './principals/isolationRegistry.js';
import { liveClaudeLocation } from './claudeAccounts/claudeConfig.js';
import { readGatewayKeys } from './claudeAccounts/claudeGatewayKeys.js';
import { codexGatewayOverrides, readCodexGateway, type CodexGateway } from './codexSessions/codexGateway.js';
import { codexHomeDir } from './codexSessions/codexModelCatalog.js';
import { callSourceEnv, type CallSource } from './coderUsageAttribution.js';
import { claudeGatewayEnv, codexGatewayConfigArgs, codexGatewayEnv, type CoderGatewayLaunch } from './coderGateway/coderGatewayLaunch.js';

export type { CoderKind };

/** How long a headless run may take before it is killed. */
export const DEFAULT_HEADLESS_TIMEOUT_MS = 8 * 60_000;

/** Stderr/stdout tail length quoted in a thrown error — enough to diagnose, short enough to store. */
const ERROR_TAIL_CHARS = 400;

/**
 * Env vars that would make a coder CLI authenticate as a METERED API CLIENT
 * instead of using the workspace's logged-in subscription — stripped from every
 * headless run.
 *
 * This is not a hardening nicety, it is the whole point. Claude Code says so
 * itself when a key is present: "ANTHROPIC_API_KEY or another auth source is set
 * and takes precedence over your claude.ai login". `ANTHROPIC_API_KEY` is a
 * normal part of a RunHQ workspace's environment (OperatorService requires it,
 * and `safeEnv` lists it among the server secrets), so a headless `claude` that
 * simply inherited `process.env` would quietly bill the Anthropic API for every
 * audit — which is precisely the cost this engine exists to remove. It would
 * still WORK, so nothing would ever look broken; the bill would just never go
 * down.
 *
 * Stripping them forces the CLI onto the OAuth session in `~/.claude` /
 * `~/.codex` — the same subscription the coder that FIXES the issues already
 * runs on. What the server's own environment happens to hold is never the
 * decision; a gateway is: a project that configured one (coder gateway,
 * `HeadlessCoderRun.gateway`) has its base URL and token set on the run
 * explicitly, AFTER this strip, from that configuration alone. A deployment that has API credits but no logged-in CLI should select
 * the API engine explicitly (RUNHQ_AUDIT_ENGINE=api) rather than get it by
 * accident here.
 *
 * SCOPE: this closes the ENVIRONMENT vector only. A key wired through Claude
 * Code's own config — an `env` block in `~/.claude/settings.json`, or an
 * `apiKeyHelper` — resolves inside the CLI, downstream of the env we control,
 * and would still re-meter the audit. That is deliberately out of scope: those
 * files are owner-managed and not part of a RunHQ workspace's default setup
 * (which authenticates the CLIs by OAuth), whereas `ANTHROPIC_API_KEY` IS in
 * every workspace's env by default. If a deployment sets one of those, treat it
 * as an explicit choice to meter and select RUNHQ_AUDIT_ENGINE=api to match.
 */
export const METERED_AUTH_ENV_VARS: readonly string[] = [
  // Anthropic / Claude Code
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  // OpenAI / Codex
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
];

/**
 * The account's real home, when the inherited `HOME` cannot be trusted.
 *
 * Both CLIs resolve their OAuth login from HOME (~/.claude/.credentials.json,
 * ~/.codex/auth.json). A run spawned by the SERVER process can inherit a broken
 * HOME — unset, or literally '/' on the workspace image, whose persistent home
 * is /root symlinked to /app/data/home — under which the CLI finds no login and
 * dies "not authenticated", even though the interactive coder terminals (login
 * shells, HOME=/root) are logged in. Reading it back from the passwd db ignores
 * the bad env value so server-spawned calls see the same login the coder agents
 * use.
 *
 * Returns null when HOME is already usable (or the passwd lookup fails), i.e.
 * "nothing to repair" — callers leave the inherited value alone.
 */
export function repairedHome(parent: NodeJS.ProcessEnv = process.env): string | null {
  if (parent.HOME && parent.HOME !== '/') return null;
  try {
    return os.userInfo().homedir || null;
  } catch {
    return null;
  }
}

/** The parent env minus anything that would redirect the CLI onto metered billing. */
export function subscriptionEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent };
  for (const key of METERED_AUTH_ENV_VARS) delete env[key];
  const home = repairedHome(parent);
  if (home) env.HOME = home;
  return env;
}

/**
 * A stdio MCP server the CLI may launch and call during the run.
 *
 * Both CLIs speak MCP over a child process's stdin/stdout, which is how a
 * headless run reaches tools that live in THIS server (the assistant's
 * loopback shim): the CLI spawns `command args…` with `env` merged into its
 * own, and every tool the child advertises becomes callable by the model.
 */
export interface HeadlessMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface HeadlessCoderRun {
  kind: CoderKind;
  /**
   * What this run is for — the `X-Call-Source` a claude run sends on every
   * model call, so the usage ledger can say which feature spent the tokens
   * (coderUsageAttribution.ts). Codex does not use the pool and sends nothing.
   */
  callSource: CallSource;
  prompt: string;
  /** JSON Schema the CLI must shape its final message to. */
  schema: unknown;
  /** Working directory for the CLI process. Must exist. */
  cwd: string;
  /** Model override (`claude --model`, `codex --model`). Omit for the CLI's default. */
  model?: string;
  /** Thinking/reasoning effort override for the current run. Omit for the CLI/model default. */
  effort?: string;
  /**
   * Tool access for the run:
   *  - `'none'` (default) — single-shot, no tools (`claude --tools ""`). The model
   *    answers from the prompt alone. This is what the planner/audit engines use.
   *  - `'readonly'` — the model may READ the repo to inform its answer (`claude`
   *    gets a read-only tool allowlist; `codex` already runs `--sandbox read-only`,
   *    which permits read commands). No writes in either case.
   *  - `'write'` — the model may EDIT the tree at `cwd`. Callers MUST point `cwd`
   *    at a throwaway worktree they own and are prepared to revert: the sandbox
   *    confines writes to that directory, but nothing constrains WHAT the model
   *    changes inside it. The caller is responsible for verifying the result
   *    deterministically before keeping it.
   */
  tools?: 'none' | 'readonly' | 'write';
  /**
   * Stdio MCP servers the CLI may call, by name. Independent of `tools`: the
   * built-in allowlist decides what the model may do to the TREE, this decides
   * which of OUR tools it may reach, and a `'none'` run may still carry one.
   *  - claude: `--mcp-config <inline JSON>` registers them, `--strict-mcp-config`
   *    hides whatever the workspace's own `.mcp.json` / settings would add (a
   *    headless run must not pick up tools its caller never listed), and
   *    `--allowedTools mcp__<name>` pre-approves them — in `-p` mode nobody is
   *    there to answer the permission prompt, so an un-allowed MCP call is
   *    silently denied (the same shape as the `acceptEdits` trap above).
   *  - codex: `-c mcp_servers.<name>.{command,args,env}=…` config overrides.
   */
  mcpServers?: Record<string, HeadlessMcpServer>;
  /**
   * Appended to the CLI's own system prompt (`claude --append-system-prompt`).
   * Codex has no such flag, so it goes in as an `<instructions>` block ahead
   * of the stdin prompt instead — see `renderCodexPrompt`.
   */
  appendSystemPrompt?: string;
  /**
   * The run's WHOLE system prompt, in place of the CLI's own (`claude
   * --system-prompt`). For a run that is not coding at all — a server feature's
   * one question (modelProvider/CoderModelProvider.ts): under Claude Code's own
   * prompt the model treats a ticket's text as a task to carry out and answers
   * that it has no tools, instead of naming the ticket. Codex cannot replace
   * its prompt, so it rides in the same `<instructions>` block as
   * `appendSystemPrompt`. A static prompt of a few KB: it travels on argv,
   * which caps one argument at 128 KiB.
   */
  systemPrompt?: string;
  /**
   * Extra Claude built-in tools beyond what the `tools` mode grants (e.g.
   * `WebSearch`, `WebFetch`). Appended to the `'readonly'` / `'write'`
   * allowlist; ignored for `'none'`, which means what it says. Ignored by
   * codex, whose tool set is fixed by its sandbox.
   */
  extraClaudeTools?: readonly string[];
  timeoutMs?: number;
  /**
   * Cancels the run. A coder CLI costs the workspace's own subscription for as
   * long as it lives, so a caller that stops caring (the user closed the wizard,
   * the HTTP client hung up) must be able to kill the process, not just stop
   * awaiting it. Aborting rejects with `HeadlessCoderAbortedError`.
   */
  signal?: AbortSignal;
  /**
   * Load nothing of the account's own: no MCP server, no settings, no skills
   * (claude), no `config.toml` (codex). For a prompt carrying untrusted text
   * (an untrusted pull request's patch, under review) the run is only the
   * prompt, the schema and the model.
   */
  isolated?: boolean;
  /**
   * The project's coder gateway (coderGateway/CoderGateways.ts `launchFor`):
   * the run answers on it instead of the CLI's own sign-in — Claude Code
   * through `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`, Codex through a
   * `model_providers` entry. Absent (no gateway): the subscription env, as
   * {@link METERED_AUTH_ENV_VARS} explains, and nothing else changes.
   */
  gateway?: CoderGatewayLaunch;
  /**
   * Run the CLI as this says — a sandbox (`SandboxSpawnService.wrapCommand`)
   * — given what would otherwise be spawned. Killing the wrapper (bwrap)
   * collapses its PID namespace, so a timeout or abort still ends the CLI.
   */
  wrap?: (spawn: { command: string; args: string[]; cwd: string }) => { command: string; args: string[]; cwd: string };
  /** Where a run's own files go (codex's schema and answer, an isolated claude's settings); must be visible to a wrapped CLI (its /tmp is private). Default: a temp dir. */
  scratchDir?: string;
  /** The features this codex knows, for an isolated run (`codexFeatures`: `codex features list`); a seam for tests. */
  listCodexFeatures?: () => Promise<ReadonlySet<string>>;
}

/**
 * Write the settings an isolated claude run starts with (`--settings`) into
 * `dir`; null when it needs none.
 *
 * `--setting-sources ''` keeps out every settings file of the account's, and
 * that includes the RunHQ pool's gateway keys. Those keys live in the user
 * settings, and while the pool is on they ARE this workspace's Claude sign-in.
 * Without them an isolated run is "Not logged in" while every other coder here
 * answers. Only those two keys are carried, nothing else of the account's.
 * They go in a 0600 file in the run's own scratch dir and never on argv, since
 * any process can read a command line.
 */
export async function writeIsolatedClaudeSettings(dir: string): Promise<string | null> {
  const keys = readGatewayKeys(liveClaudeLocation());
  if (!keys) return null;
  const file = path.join(dir, 'claude-settings.json');
  await fs.writeFile(file, JSON.stringify({ env: keys }), { mode: 0o600 });
  return file;
}

/** The spawn the run asked for, or what its `wrap` makes of it. */
function spawnFor(run: HeadlessCoderRun, command: string, args: string[]): { command: string; args: string[]; cwd: string } {
  const spawn = { command, args, cwd: run.cwd };
  return run.wrap ? run.wrap(spawn) : spawn;
}

/** Claude tools that only observe — never mutate — the working tree. */
export const READONLY_CLAUDE_TOOLS = ['Read', 'Grep', 'Glob', 'LS'] as const;

/** Claude tools for a confined edit pass — read the tree, then change it in place. */
export const WRITE_CLAUDE_TOOLS = [...READONLY_CLAUDE_TOOLS, 'Edit', 'Write'] as const;

/** Thrown when a headless run fails, times out, or returns nothing parseable. */
/** An isolated run that could not be isolated on this coder (it could act beyond answering), refused before anything ran. */
export class HeadlessCoderUnconfinableError extends Error {
  override name = 'HeadlessCoderUnconfinableError';
}

export class HeadlessCoderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HeadlessCoderError';
  }
}

/**
 * Thrown when the coder CLI refused the run for want of a working sign-in —
 * never signed in, or a login that expired and could not be renewed. A
 * subclass of `HeadlessCoderError` so every existing `catch` keeps working,
 * distinct so a caller can offer the one fix that works: signing `coder` in.
 */
export class HeadlessCoderSignInError extends HeadlessCoderError {
  constructor(message: string, readonly coder: CoderKind) {
    super(message);
    this.name = 'HeadlessCoderSignInError';
  }
}

/**
 * Thrown when the caller cancelled the run through its `signal`. A subclass of
 * `HeadlessCoderError` so every existing `catch`/`instanceof` keeps working,
 * distinct so callers can tell "the user stopped this" from "this failed".
 */
export class HeadlessCoderAbortedError extends HeadlessCoderError {
  constructor(message: string) {
    super(message);
    this.name = 'HeadlessCoderAbortedError';
  }
}

interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** What `spawnChild` reports once the child is gone; the output went to the sinks as it arrived. */
interface SpawnExit {
  code: number | null;
  timedOut: boolean;
}

interface SpawnChildOptions {
  timeoutMs: number;
  input?: string;
  signal?: AbortSignal;
  /** Extra environment over the subscription env (a job's `RUNHQ_*` variables for the `runhq` CLI). */
  env?: Record<string, string>;
  onStdout: (chunk: string) => void;
  onStderr: (chunk: string) => void;
}

/**
 * The one way this module runs a CLI: spawn without a shell, feed the prompt
 * over stdin, stream both pipes to the caller's sinks, and enforce the
 * timeout / abort / SIGKILL escalation. `spawnCollect` (buffer everything)
 * and `spawnLines` (hand over each stdout line as it lands) are two views of
 * it, so a fix to how a child is killed lands in both.
 *
 * Spawn without a shell, so nothing the untrusted diff contains (backticks,
 * `$(...)`, quotes, newlines) is ever parsed as shell syntax — the whole class
 * of injection is absent by construction, which is the reason this does not go
 * through the PTY/terminal path.
 *
 * `input` is written to the child's stdin and the pipe closed. The PROMPT must
 * travel this way, never as an argv element: Linux caps a single exec argument
 * at 128 KiB (MAX_ARG_STRLEN), and an audit prompt carries a PR diff truncated
 * to MAX_PATCH_CHARS = 160,000 chars — already past the cap. Passed as argv,
 * any PR whose diff nears ~128 KiB dies at execve with E2BIG before the CLI
 * exists as a process (observed on a 442 KB diff). stdin has no
 * such limit. With no `input`, stdin is 'ignore' rather than a closed pipe —
 * an empty attached pipe makes claude wait ~3s and codex misread its prompt.
 */
function spawnChild(command: string, args: string[], cwd: string, opts: SpawnChildOptions): Promise<SpawnExit> {
  const { timeoutMs, input, signal } = opts;
  return new Promise((resolve, reject) => {
    const wrap = (err: unknown): HeadlessCoderError => new HeadlessCoderError(
      `Could not run \`${command}\`: ${err instanceof Error ? err.message : String(err)}`,
    );

    // Already cancelled — never pay for a process nobody is waiting on.
    if (signal?.aborted) {
      reject(new HeadlessCoderAbortedError(`\`${command}\` was cancelled before it started`));
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      // Inherit env so the CLI finds its own credentials (~/.claude, ~/.codex) —
      // minus the API-key vars, which would override that login with metered
      // billing and silently undo the reason this runs on the CLI at all.
      const env = { ...subscriptionEnv(), ...(opts.env ?? {}) };
      // A private browser job's coder runs only in its own tree.
      const where = cwdForJob(env.RUNHQ_JOB_ID, cwd) ?? cwd;
      const launch = asWorkload(command, args, env, { cwd: where });
      child = spawn(launch.command, launch.args, {
        cwd: where,
        env: launch.env,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      // Node defers only a handful of spawn errnos (ENOENT, EACCES, …) to the
      // 'error' event; the rest — E2BIG among them — throw synchronously from
      // spawn(). Without this catch the raw errno rejects the promise, skips
      // the wrapper below, and gets stored verbatim as the audit error ("spawn
      // E2BIG"), pointing at nothing. Both paths must fail identically.
      reject(wrap(err));
      return;
    }

    let timedOut = false;
    let settled = false;

    // The escalation timer is captured so a NORMAL exit can cancel it. Left
    // dangling, a `child.kill('SIGKILL')` still fires 5s after the child is gone;
    // once the child is reaped Node routes that to `process.kill(pid)`, so if the
    // OS has recycled that PID for an unrelated process we would signal it. Wildly
    // unlikely, but clearing the timer removes the footgun entirely.
    let killTimer: NodeJS.Timeout | null = null;
    /** Stop waiting on the child: timers down, abort listener off. */
    const detach = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const clearTimers = (): void => {
      detach();
      if (killTimer) clearTimeout(killTimer);
    };

    const kill = (): void => {
      // Once: a timeout followed by an abort (or the reverse) must not arm a
      // second SIGKILL timer — 'close' disarms only the one it knows, and an
      // orphaned timer would signal a recycled pid.
      if (killTimer) return;
      child.kill('SIGTERM');
      // A coder CLI can ignore SIGTERM mid-request; make sure it dies.
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      killTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);

    // Cancellation kills the child and stops listening to it — its remaining
    // output is worthless — but the promise settles only once the child is
    // GONE ('close' below), rejecting with the abort. A caller that awaits a
    // cancelled run is therefore holding an exit barrier: a coder switch
    // that stops a Codex turn and launches the other coder into the same
    // worktree cannot overlap the two, and a queued turn cannot start while
    // the interrupted one is still writing to its thread. The escalation
    // timer stays ARMED so a CLI that ignores SIGTERM still gets SIGKILLed
    // (5 s); 'close' disarms it.
    let aborted = false;
    function onAbort(): void {
      // A run that already timed out is being killed for that reason; its
      // outcome stays "timed out", not "cancelled".
      if (settled || aborted || timedOut) return;
      aborted = true;
      detach();
      kill();
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (d: Buffer) => { if (!settled && !aborted) opts.onStdout(d.toString()); });
    child.stderr?.on('data', (d: Buffer) => { if (!settled && !aborted) opts.onStderr(d.toString()); });

    if (input !== undefined && child.stdin) {
      // A child that dies before draining stdin (bad flag, instant crash) makes
      // the write EPIPE; swallowed here because the 'close' handler already
      // reports that failure with the child's own stderr — a better diagnostic
      // than a broken-pipe error about our end of it.
      child.stdin.on('error', () => { /* EPIPE — child exited first */ });
      child.stdin.end(input);
    }

    // The child is gone — disarm the SIGKILL escalation FIRST, whether or not
    // the promise already settled (a cancelled run settles while the child is
    // still dying, and a stray SIGKILL at a recycled PID is the footgun above).
    const reaped = (): void => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
    };

    child.on('error', (err) => {
      reaped();
      if (settled) return;
      settled = true;
      clearTimers();
      reject(wrap(err));
    });

    child.on('close', (code) => {
      reaped();
      if (settled) return;
      settled = true;
      clearTimers();
      if (aborted) {
        reject(new HeadlessCoderAbortedError(`\`${command}\` was cancelled`));
        return;
      }
      resolve({ code, timedOut });
    });
  });
}

/**
 * Run a CLI to completion and hand back everything it printed. See
 * `spawnChild` for the spawn/stdin/kill contract — this only buffers.
 */
export async function spawnCollect(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  input?: string,
  signal?: AbortSignal,
  /** Extra environment over the subscription env. */
  env?: Record<string, string>,
): Promise<SpawnResult> {
  let stdout = '';
  let stderr = '';
  const { code, timedOut } = await spawnChild(command, args, cwd, {
    timeoutMs,
    input,
    signal,
    env,
    onStdout: (d) => { stdout += d; },
    onStderr: (d) => { stderr += d; },
  });
  return { code, stdout, stderr, timedOut };
}

export interface SpawnLinesOptions {
  timeoutMs: number;
  input?: string;
  signal?: AbortSignal;
  /** Extra environment over the subscription env. */
  env?: Record<string, string>;
  /** Every complete stdout line (newline stripped), in order, as it arrives. */
  onLine: (line: string) => void;
}

export interface SpawnLinesResult {
  code: number | null;
  /** The whole of stderr — the diagnostic when a run ends without an answer. */
  stderr: string;
  timedOut: boolean;
}

/**
 * Run a CLI whose stdout is a line protocol (`codex exec --json`, one event
 * per line) and deliver each line the moment it is complete, so a caller can
 * stream a run's progress instead of learning what happened after the exit.
 * A trailing partial line is delivered on close (a CLI that dies mid-line
 * still gets its last words read). Same spawn/stdin/kill contract as
 * `spawnCollect`.
 */
export async function spawnLines(command: string, args: string[], cwd: string, opts: SpawnLinesOptions): Promise<SpawnLinesResult> {
  let carry = '';
  let stderr = '';
  const { code, timedOut } = await spawnChild(command, args, cwd, {
    timeoutMs: opts.timeoutMs,
    input: opts.input,
    signal: opts.signal,
    env: opts.env,
    onStdout: (chunk) => {
      const lines = (carry + chunk).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) opts.onLine(line);
    },
    onStderr: (d) => { stderr += d; },
  });
  if (carry) opts.onLine(carry);
  return { code, stderr, timedOut };
}

/** The end of a CLI's output, for an error message: enough to diagnose, short enough to store. */
export const tail = (s: string): string => {
  const t = s.trim();
  return t.length > ERROR_TAIL_CHARS ? `…${t.slice(-ERROR_TAIL_CHARS)}` : t;
};

/**
 * Pull a JSON object out of a final assistant message.
 *
 * The schema flags make bare JSON the norm, so the fast path is a plain parse.
 * The fallbacks cover a model that wraps its answer in a ```json fence or lets a
 * sentence lead — cheap to tolerate, and the alternative (failing the whole
 * audit over a code fence) is strictly worse.
 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const attempt = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  const trimmed = text.trim();
  if (!trimmed) return null;

  const direct = attempt(trimmed);
  if (direct) return direct;

  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
  if (fenced) {
    const inner = attempt(fenced[1].trim());
    if (inner) return inner;
  }

  // Widest span between the first '{' and the last '}' — the outermost object
  // in a message that carried prose around it.
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const span = attempt(trimmed.slice(start, end + 1));
    if (span) return span;
  }
  return null;
}

/** The `claude -p` result envelope (`--output-format json`). */
export interface ClaudeResultEnvelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
}

/**
 * The result envelope out of a `--output-format stream-json` transcript.
 *
 * stream-json emits one JSON object per line — hook/init/assistant/user events
 * as the run progresses, then exactly one `{"type":"result", …}` line carrying
 * the same envelope `--output-format json` would have printed on its own. The
 * LAST such line is taken (a resumed or retried run can emit more than one) and
 * everything else is progress, which is the whole reason that format exists:
 * see `terminalCoderRun.ts`, which needs a live channel to render.
 *
 * Returns null when the transcript holds no result line at all — a run that
 * died before answering.
 */
export function parseClaudeStreamResult(transcript: string): ClaudeResultEnvelope | null {
  let found: ClaudeResultEnvelope | null = null;
  for (const line of transcript.split('\n')) {
    const trimmed = line.trim();
    // Cheap pre-filter: the result line is the only one that has to be parsed,
    // and a transcript can carry megabytes of assistant events.
    if (!trimmed.startsWith('{') || !trimmed.includes('"result"')) continue;
    try {
      const parsed = JSON.parse(trimmed) as ClaudeResultEnvelope;
      if (parsed && typeof parsed === 'object' && parsed.type === 'result') found = parsed;
    } catch { /* a partial/interleaved line — keep scanning */ }
  }
  return found;
}

/** `settingsFile`: from {@link writeIsolatedClaudeSettings}, for an isolated run. */
export function buildClaudeArgs(run: HeadlessCoderRun, settingsFile: string | null = null): string[] {
  const args = [
    // -p is print (headless) mode; the prompt itself is NOT an argument — it is
    // written to stdin (see spawnCollect), because a single argv element caps at
    // 128 KiB and a PR-diff prompt does not fit. With no positional prompt,
    // `claude -p` reads it from the attached pipe until EOF.
    '-p',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(run.schema),
  ];
  // A gateway that names its model answers on it (ANTHROPIC_MODEL); a run's override would ask it for one it may not serve.
  if (run.model && !run.gateway?.claude?.model) args.push('--model', run.model);
  if (run.effort) args.push('--effort', run.effort);
  if (run.tools === 'write') {
    // AVAILABILITY IS NOT PERMISSION. `--tools` decides which tools the model
    // may CALL; the permission layer decides whether a call is allowed to take
    // effect. In `-p` (headless) mode there is no human to answer a permission
    // prompt, so an `Edit` on a write-mode run is DENIED by default — and the
    // run still exits 0 with `is_error: false` and a schema-valid object, so
    // the caller sees a clean success over a tree that was never touched. That
    // silent-success shape is exactly what made this bug invisible: every
    // symptom appeared downstream, as "the coder did not instrument it".
    //
    // `acceptEdits` auto-approves file edits only. It must be passed
    // EXPLICITLY rather than relying on the host's `defaultMode` in
    // ~/.claude/settings.json or on directory trust: this process runs against
    // worktrees and HOMEs this code does not control, and a denied edit is
    // indistinguishable from a model that chose not to edit. Bash is not in
    // WRITE_CLAUDE_TOOLS, so this grants no command execution.
    args.push('--permission-mode', 'acceptEdits');
  }
  // Single-value flag: safe anywhere before the variadic tail.
  if (run.systemPrompt) args.push('--system-prompt', run.systemPrompt);
  if (run.appendSystemPrompt) args.push('--append-system-prompt', run.appendSystemPrompt);
  if (run.isolated && !run.mcpServers) {
    // None of the account's MCP servers, settings or skills: only what this run passes.
    args.push('--mcp-config', JSON.stringify({ mcpServers: {} }), '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands');
    if (settingsFile) args.push('--settings', settingsFile);
  }
  if (run.mcpServers) {
    args.push(
      // Inline JSON rather than a config FILE: nothing to write, nothing to
      // clean up, and the run stays a pure function of its arguments.
      '--mcp-config', JSON.stringify({ mcpServers: run.mcpServers }),
      // Only the servers listed here — never the workspace's own .mcp.json or
      // the user's settings, which a headless run has no business inheriting.
      '--strict-mcp-config',
      // `--allowedTools` is VARIADIC like `--tools`: it consumes every
      // following non-flag value. It is emitted here, immediately before the
      // `--tools` group, so that flag is what terminates it — anywhere else it
      // would swallow the next positional-looking value (a model name, an
      // effort level) as a tool name and the CLI would refuse to start.
      '--allowedTools', ...Object.keys(run.mcpServers).map((name) => `mcp__${name}`),
    );
  }
  // Variadic flag — keep it LAST so it only eats the values we append here.
  const extra = run.extraClaudeTools ?? [];
  if (run.tools === 'write') {
    args.push('--tools', ...WRITE_CLAUDE_TOOLS, ...extra);
  } else if (run.tools === 'readonly') {
    // Read-only exploration: the model may inspect the repo but never write.
    args.push('--tools', ...READONLY_CLAUDE_TOOLS, ...extra);
  } else {
    // `--tools ""` is the documented way to disable every built-in tool.
    // `extraClaudeTools` is deliberately NOT honoured here: a tool-less run
    // means tool-less, and MCP servers are governed separately above.
    args.push('--tools', '');
  }
  return args;
}

async function runClaude(run: HeadlessCoderRun, timeoutMs: number): Promise<Record<string, unknown>> {
  // Headless runs (PR audits, planners) launch the CLI without a terminal, so
  // they need the same temp-root ownership guarantee the PTY path gets.
  ensureClaudeTempDirOwnership();
  // An isolated run loads no settings, so it is handed the pool's sign-in (see writeIsolatedClaudeSettings).
  const dir = run.isolated && !run.mcpServers ? await fs.mkdtemp(path.join(run.scratchDir ?? os.tmpdir(), 'runhq-claude-')) : null;
  let collected: Awaited<ReturnType<typeof spawnCollect>>;
  try {
    // A gateway replaces the pool's sign-in: the pool's keys in the settings file would outrank its env.
    const settingsFile = dir && !run.gateway?.claude ? await writeIsolatedClaudeSettings(dir) : null;
    const spawn = spawnFor(run, 'claude', buildClaudeArgs(run, settingsFile));
    // Environment survives the sandbox (bwrap unsets only the server's secrets) and `--setting-sources ''`.
    const env = { ...callSourceEnv(run.callSource, process.env.ANTHROPIC_CUSTOM_HEADERS), ...claudeGatewayEnv(run.gateway?.claude) };
    collected = await spawnCollect(spawn.command, spawn.args, spawn.cwd, timeoutMs, run.prompt, run.signal, env);
  } finally {
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => { /* scratch — best effort */ });
  }
  const { code, stdout, stderr, timedOut } = collected;
  if (timedOut) {
    throw new HeadlessCoderError(`claude timed out after ${Math.round(timeoutMs / 1000)}s`);
  }

  let envelope: ClaudeResultEnvelope | null = null;
  try {
    envelope = JSON.parse(stdout.trim()) as ClaudeResultEnvelope;
  } catch {
    envelope = null;
  }
  // Exit code is checked only as a fallback: what matters is whether a usable
  // result came back. (`is_error` on a 0 exit is a real shape — see runCodex.)
  if (!envelope) {
    throw new HeadlessCoderError(
      `claude returned no parseable result (exit ${code}): ${tail(stderr || stdout) || 'no output'}`,
    );
  }
  if (envelope.is_error || typeof envelope.result !== 'string') {
    throw new HeadlessCoderError(`claude failed: ${tail(envelope.result ?? stderr) || `exit ${code}`}`);
  }

  const parsed = extractJsonObject(envelope.result);
  if (!parsed) {
    throw new HeadlessCoderError(`claude did not return a JSON object: ${tail(envelope.result)}`);
  }
  return parsed;
}

/**
 * Quote a value for a codex `-c key=value` override.
 *
 * `-c` values are parsed as TOML. A TOML basic string uses the same delimiters
 * and escapes as a JSON string (`\"`, `\\`, `\n`, `\uXXXX`), so `JSON.stringify`
 * produces a valid one — no hand-rolled escaping, and the TOML inline table
 * for `env` (`{A="1",B="x\"y"}`) composes from the same primitive.
 */
export function codexTomlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * A TOML key for a codex `-c` path segment or inline-table entry: bare when
 * TOML allows it (`A-Za-z0-9_-`), quoted otherwise. Server names and env var
 * names are bare in practice; quoting the rest keeps a stray character from
 * turning a whole override into a parse error.
 */
export function codexTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : codexTomlString(key);
}

/**
 * The stdin prompt for a codex run.
 *
 * Codex has no `--append-system-prompt`: its instructions come from
 * AGENTS.md files it discovers under `--cd`, which a headless caller does not
 * control and must not write into. The one channel we do own is the prompt,
 * so the system prompt rides at the top of it as an `<instructions>` block —
 * visibly framed as instructions rather than as part of the user's message.
 */
export function renderCodexPrompt(run: Pick<HeadlessCoderRun, 'prompt' | 'appendSystemPrompt' | 'systemPrompt'> & Partial<HeadlessCoderRun>): string {
  const instructions = [run.systemPrompt, run.appendSystemPrompt].filter(Boolean).join('\n\n');
  return instructions ? `<instructions>\n${instructions}\n</instructions>\n\n${run.prompt}` : run.prompt;
}

/**
 * The codex features an isolated run turns off (`codex features list`):
 * every way it could act beyond answering — run commands, reach apps,
 * plugins, browsers or the screen, spawn agents, run hooks, read images.
 * Codex refuses to start on a feature name it does not know, and names come
 * and go between versions, so only those the installed codex lists are
 * named (review N4).
 */
export const CODEX_ISOLATED_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'remote_plugin', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access',
  'computer_use', 'in_app_browser', 'code_mode_host', 'multi_agent', 'hooks', 'image_generation', 'view_image',
] as const;
/** Without these turned off an isolated run could still act, so a codex that does not list them is refused. */
const CODEX_ISOLATION_REQUIRED_FEATURES: readonly string[] = ['shell_tool'];

/** The feature names in `codex features list` output: the first word of each `name  stage  enabled` line. */
export function parseCodexFeatures(listing: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const line of listing.split('\n')) {
    const match = /^([a-z0-9_]+)\s+\S+.*\s(?:true|false)\s*$/.exec(line);
    if (match) names.add(match[1]!);
  }
  return names;
}

/** The features the installed codex knows. Asked per run (~0.1 s): codex can be upgraded under a running server. */
export async function codexFeatures(): Promise<ReadonlySet<string>> {
  const { code, stdout, stderr } = await spawnCollect('codex', ['features', 'list'], os.tmpdir(), 30_000, '');
  if (code !== 0) throw new HeadlessCoderError(`codex features list failed (exit ${code}): ${tail(stderr || stdout) || 'no output'}`);
  return parseCodexFeatures(stdout);
}

/**
 * `known`: the features this codex lists (`codexFeatures`), which an isolated run needs.
 * `gateway`: the RunHQ pool's Codex provider, while Codex runs on it (`readCodexGateway`): an isolated run loads no
 * config.toml, where every other codex here finds it, so it is handed the provider instead. Its token is not on argv:
 * it goes in the run's environment (`codexGatewayOverrides`).
 */
export function buildCodexArgs(run: HeadlessCoderRun, schemaPath: string, outputPath: string, known?: ReadonlySet<string>, gateway?: CodexGateway | null): string[] {
  const args = [
    'exec',
    // read-only is the strongest sandbox codex offers short of refusing to run;
    // 'write' relaxes it to workspace-write, confined to --cd.
    '--sandbox', run.tools === 'write' ? 'workspace-write' : 'read-only',
    // The cwd need not be a repo (the diff is in the prompt), and codex
    // otherwise refuses to start outside one.
    '--skip-git-repo-check',
    '--cd', run.cwd,
    '--output-schema', schemaPath,
    '--output-last-message', outputPath,
  ];
  // A gateway names its own model; a run's model override would ask it for one it may not serve.
  if (run.gateway?.codex) args.push(...codexGatewayConfigArgs(run.gateway.codex));
  else if (run.model) args.push('--model', run.model);
  if (run.effort) args.push('-c', `model_reasoning_effort=${codexTomlString(run.effort)}`);
  // Not the account's config.toml (its MCP servers, its profiles); sign-in still comes from CODEX_HOME.
  // And no tool at all: a read-only sandbox still lets codex RUN read commands, and its own
  // credentials file is readable where it signs in — a prompt carrying untrusted text must not reach either.
  if (run.isolated) {
    const missing = CODEX_ISOLATION_REQUIRED_FEATURES.filter((f) => !known?.has(f));
    if (missing.length > 0) throw new HeadlessCoderUnconfinableError(`This workspace's Codex has no feature named ${missing.join(', ')} to turn off, so it cannot run without tools`);
    args.push('--ignore-user-config', '-c', 'web_search="disabled"');
    for (const feature of CODEX_ISOLATED_DISABLED_FEATURES) if (known!.has(feature)) args.push('--disable', feature);
    if (gateway) args.push(...codexGatewayOverrides(gateway).args);
  }
  // MCP servers go in as config overrides — the same `mcp_servers.<name>`
  // table a user would write in ~/.codex/config.toml, but scoped to this
  // process so nothing is written to the account's config. `env` is a TOML
  // inline table; the array and the table are built from `codexTomlString`
  // so a quote or backslash in a value cannot break the override.
  for (const [name, server] of Object.entries(run.mcpServers ?? {})) {
    const key = `mcp_servers.${codexTomlKey(name)}`;
    args.push('-c', `${key}.command=${codexTomlString(server.command)}`);
    args.push('-c', `${key}.args=[${server.args.map(codexTomlString).join(',')}]`);
    if (server.env) {
      const table = Object.entries(server.env).map(([k, v]) => `${codexTomlKey(k)}=${codexTomlString(v)}`).join(',');
      args.push('-c', `${key}.env={${table}}`);
    }
  }
  // `-` is codex's documented "read instructions from stdin" argument — same
  // reason as claude's: the prompt is bigger than an argv element may be.
  args.push('-');
  return args;
}

async function runCodex(run: HeadlessCoderRun, timeoutMs: number): Promise<Record<string, unknown>> {
  // codex takes its schema and hands back its final message as FILES, so both
  // need a scratch dir that is removed however this run ends.
  const known = run.isolated ? await (run.listCodexFeatures ?? codexFeatures)() : undefined;
  const dir = await fs.mkdtemp(path.join(run.scratchDir ?? os.tmpdir(), 'runhq-audit-'));
  const schemaPath = path.join(dir, 'schema.json');
  const outputPath = path.join(dir, 'last-message.txt');
  try {
    await fs.writeFile(schemaPath, JSON.stringify(run.schema), 'utf8');

    // Without the account's config.toml, an isolated run is told the RunHQ pool's provider (and given its token) here,
    // unless the project names a gateway of its own: that one is the run's provider, and the pool's would override it.
    const gateway = run.isolated && !run.gateway?.codex ? readCodexGateway(codexHomeDir()) : null;
    const spawn = spawnFor(run, 'codex', buildCodexArgs(run, schemaPath, outputPath, known, gateway));

    // The project's own gateway's key, or the RunHQ pool's token (never both: the project's gateway wins, above).
    const gatewayEnv = run.gateway?.codex ? codexGatewayEnv(run.gateway.codex) : gateway ? codexGatewayOverrides(gateway).env : {};
    const { code, stdout, stderr, timedOut } = await spawnCollect(spawn.command, spawn.args, spawn.cwd, timeoutMs, renderCodexPrompt(run), run.signal, Object.keys(gatewayEnv).length > 0 ? gatewayEnv : undefined);
    if (timedOut) {
      throw new HeadlessCoderError(`codex timed out after ${Math.round(timeoutMs / 1000)}s`);
    }

    // `codex exec` EXITS 0 EVEN WHEN IT FAILS — a usage-limit refusal prints
    // "ERROR: You've hit your usage limit" to stdout and still exits 0
    // (observed, codex-cli 0.144.4). So the exit code is not evidence of
    // anything: the last-message file is. No parseable message → failed run,
    // whatever the code says.
    let message = '';
    try {
      message = await fs.readFile(outputPath, 'utf8');
    } catch {
      message = '';
    }
    const parsed = message.trim() ? extractJsonObject(message) : null;
    if (!parsed) {
      throw new HeadlessCoderError(
        `codex returned no parseable result (exit ${code}): ${tail(stderr || stdout) || 'no output'}`,
      );
    }
    return parsed;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => { /* scratch dir — best effort */ });
  }
}

/**
 * Run `prompt` through the coder CLI and return its final message parsed as a
 * JSON object shaped by `schema`. Throws `HeadlessCoderError` on any failure —
 * the CLI missing, a non-zero exit, a timeout, or output that will not parse.
 */
export async function runHeadlessCoder(run: HeadlessCoderRun): Promise<Record<string, unknown>> {
  const timeoutMs = run.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS;
  return run.kind === 'codex' ? runCodex(run, timeoutMs) : runClaude(run, timeoutMs);
}
