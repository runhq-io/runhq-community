/**
 * Run a coder CLI (claude / codex) in a REAL, USER-VISIBLE PTY and get
 * schema-shaped JSON back.
 *
 * This is the observable twin of `headlessCoder.ts`. That module spawns the CLI
 * with `child_process.spawn`: correct, bounded, and completely invisible — there
 * is no session id, no output buffer, nothing the terminal UI can attach to. So
 * a PR audit running on the coder CLI looked, from the outside, exactly like one
 * running on the metered API: a spinner that says "Auditing…" for up to eight
 * minutes with no way to see what the reviewer is doing.
 *
 * Here the same run goes through `TerminalSessionManager` in one-shot command
 * mode (`shell --login -c <command>`, the PTY exits with the command's code —
 * the same mechanism the Deploy tab uses). That yields an ordinary terminal
 * session: live output over the existing WebSocket bridge, a replay buffer for
 * clients that connect late, and an id the client can render a `TerminalViewport`
 * against. The audit badge becomes a link into the review as it happens.
 *
 * ── Why the RESULT never comes out of the terminal ───────────────────────────
 *
 * The PTY is a display surface and is treated as nothing else. Its bytes carry
 * ANSI decoration, its newlines are ONLCR-translated to CRLF, and its buffers
 * are deliberately bounded (512 KiB raw / 50 KiB ANSI-stripped) so one chatty
 * session cannot pin the server's memory. Every one of those properties is
 * correct for something a human reads and disqualifying for something a parser
 * consumes — a large audit would parse fine in development and silently truncate
 * to invalid JSON on the first PR that produced fifty findings.
 *
 * So both CLIs are told to write their machine-readable answer to a FILE, and
 * that file is what this module parses. `codex exec` has `--output-last-message`
 * for exactly this; `claude -p` has no output-file flag, so its stdout is piped
 * through `tee`, which puts byte-exact output in the file and a live copy on the
 * terminal. The terminal can be truncated, wrapped, or garbled without the
 * verdict being affected, because the verdict never travelled that way.
 *
 * ── What the terminal actually shows ─────────────────────────────────────────
 *
 * Each CLI's own live output, whatever that happens to be:
 *
 *  - `codex exec` prints a human-readable trace of the review as it works.
 *  - `claude -p` prints NOTHING until it is finished — its only streaming
 *    channel in print mode is `--output-format stream-json`, one JSON event per
 *    line. That is what runs here. Raw event JSON is a poor read next to codex's
 *    trace, but it is the CLI's real output and it arrives as the review is
 *    written; the alternative (`--output-format json`) is a blank screen for the
 *    entire run followed by one blob, which reads as a hang. Nothing is
 *    reformatted or synthesized for display — what the user sees is what the
 *    tool emitted.
 *
 * ── Deliberately not sandboxed, deliberately not job-scoped ──────────────────
 *
 * `createSession` is called WITHOUT `projectId`/`jobId`. Passing either can
 * route the spawn through `bwrap`, whose private `--tmpfs /tmp` would hide the
 * prompt file this run redirects into the CLI's stdin, and would bind a
 * scrollback directory for a job this session does not belong to. The run reads
 * no repository state (the tool loop is off; everything the model needs is in
 * the prompt), so confinement buys nothing here — matching `headlessCoder`,
 * which is likewise unsandboxed.
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isAuthFailureMessage, isSignInRefusalResult } from '@runhq/server-protocol';
import {
  HeadlessCoderError,
  HeadlessCoderSignInError,
  METERED_AUTH_ENV_VARS,
  READONLY_CLAUDE_TOOLS,
  extractJsonObject,
  parseClaudeStreamResult,
  repairedHome,
  writeIsolatedClaudeSettings,
  type CoderKind,
} from './headlessCoder.js';
import { shellQuote } from '../utils/shellQuoting.js';
import { callSourceEnv, type CallSource } from './coderUsageAttribution.js';

/** Terminal columns/rows the session starts at, before any viewer connects. */
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;

/** How much of the terminal's output to quote when a run fails without a result. */
const ERROR_TAIL_CHARS = 400;

/**
 * The slice of `TerminalSessionManager` this module needs. Narrowed to an
 * interface so the runner is testable without a PTY, and so it is obvious that
 * nothing here writes to the session or reaches for session internals.
 */
export interface TerminalCoderHost extends Pick<EventEmitter, 'on' | 'off'> {
  createSession(agentId: string, options: {
    cwd?: string;
    cols?: number;
    rows?: number;
    label?: string;
    source?: string;
    command?: string;
    env?: Record<string, string>;
  }): string;
  close(sessionId: string): void;
  /** ANSI-stripped session output — quoted in the error when a run yields no result. */
  getCleanLog(sessionId: string): string | null;
}

export interface TerminalCoderRun {
  kind: CoderKind;
  /** The full instruction. Written to a file and redirected into the CLI's stdin. */
  prompt: string;
  /** JSON Schema the CLI must shape its machine-readable answer to. */
  schema: unknown;
  /** Working directory for the CLI process. Must exist. */
  cwd: string;
  /** Model override (`claude --model`, `codex --model`). Omit for the CLI's default. */
  model?: string;
  /** Thinking/reasoning effort override. Omit for the CLI/model default. */
  effort?: string;
  /** Channel/agent the terminal session belongs to — what the client subscribes on. */
  agentId: string;
  /** Human-readable session label, e.g. `PR audit #412`. */
  label: string;
  /** Diagnostic provenance recorded by the session manager. */
  source: string;
  /** What this run is for — the `X-Call-Source` a claude run sends on every model call (coderUsageAttribution.ts). */
  callSource: CallSource;
  timeoutMs: number;
  /**
   * Tool access. `'none'` (default) — the model answers from the prompt alone,
   * which is what the PR audit wants (see this file's header). `'readonly'` —
   * the model may READ the tree at `cwd` (and {@link addDirs}): claude gets
   * {@link READONLY_CLAUDE_TOOLS} and nothing of the account's own (no MCP
   * servers, settings, hooks or slash commands); codex keeps its read-only
   * sandbox. The deploy audit reads the checkout that is about to ship.
   */
  tools?: 'none' | 'readonly';
  /** Directories outside `cwd` a `'readonly'` claude run may read (`--add-dir`). */
  addDirs?: readonly string[];
  /**
   * Called once, as soon as the session exists — BEFORE the run completes. This
   * is the whole point of the module: the caller publishes the id so the UI can
   * open a terminal on a review that is still in progress.
   */
  onSession?: (sessionId: string) => void;
}

/** Paths the CLI reads from / writes to. Scratch, removed however the run ends. */
export interface RunFiles {
  dir: string;
  promptPath: string;
  schemaPath: string;
  /** Where the CLI's machine-readable answer lands. Parsed; never the PTY. */
  outputPath: string;
  /** The settings a `'readonly'` claude run starts with ({@link writeIsolatedClaudeSettings}); null: none. */
  claudeSettingsPath?: string | null;
}

/**
 * `env -u VAR …` prefix that drops every variable which would make the CLI
 * authenticate as a metered API client instead of using the workspace's
 * logged-in subscription.
 *
 * `TerminalSessionManager` already strips `ANTHROPIC_API_KEY` from every PTY
 * (it is a server secret), but not the rest of the list — `ANTHROPIC_BASE_URL`,
 * `OPENAI_API_KEY`, the Bedrock/Vertex switches — and a login shell can
 * reintroduce any of them from a profile script. Unsetting them in the command
 * itself is the only place downstream of the shell's own initialization, and it
 * keeps the guarantee identical to the headless path's `subscriptionEnv()`:
 * running the review on the CLI must never quietly bill the API instead.
 */
export function unsetMeteredAuthPrefix(): string {
  return ['env', ...METERED_AUTH_ENV_VARS.map((v) => `-u ${v}`)].join(' ');
}

/**
 * `claude -p` streaming its transcript to the terminal while `tee` captures a
 * byte-exact copy for parsing.
 *
 * `--tools ''` (the documented way to disable every built-in tool) stays LAST
 * before the redirection: it is variadic, so anything appended after it would be
 * swallowed as a tool name.
 */
export function buildClaudeTerminalCommand(run: TerminalCoderRun, files: RunFiles, inheritedHeaders: string | undefined = process.env.ANTHROPIC_CUSTOM_HEADERS): string {
  const parts = [
    unsetMeteredAuthPrefix(),
    // Set by the same `env`, downstream of the login shell's own initialization: what the run is for, on every
    // model call it makes (a terminal that is not a job's would otherwise say `terminal`).
    `ANTHROPIC_CUSTOM_HEADERS=${shellQuote(callSourceEnv(run.callSource, inheritedHeaders).ANTHROPIC_CUSTOM_HEADERS)}`,
    'claude',
    '-p',
    // stream-json is the only print-mode format that emits anything before the
    // run finishes — see this file's header for why that matters more than the
    // single-blob readability of --output-format json.
    '--output-format', 'stream-json',
    // Required by the CLI for stream-json in print mode.
    '--verbose',
    '--json-schema', shellQuote(JSON.stringify(run.schema)),
  ];
  if (run.model) parts.push('--model', shellQuote(run.model));
  if (run.effort) parts.push('--effort', shellQuote(run.effort));
  if (run.tools === 'readonly') {
    // Reading the tree is the whole job; anything of the account's own — its
    // MCP servers, settings (and the hooks they run), slash commands — is not.
    parts.push(
      '--mcp-config', shellQuote(JSON.stringify({ mcpServers: {} })), '--strict-mcp-config',
      '--setting-sources', "''", '--disable-slash-commands',
    );
    // ...but the sign-in it runs on is, even when that sits in the settings (RunHQ pool).
    if (files.claudeSettingsPath) parts.push('--settings', shellQuote(files.claudeSettingsPath));
    // Variadic: terminated by the `--tools` flag that follows.
    if (run.addDirs?.length) parts.push('--add-dir', ...run.addDirs.map(shellQuote));
    parts.push('--tools', ...READONLY_CLAUDE_TOOLS);
  } else {
    parts.push('--tools', "''");
  }
  // The prompt is redirected rather than passed as an argument: a single exec
  // argument caps at 128 KiB (MAX_ARG_STRLEN) and an audit prompt carries a PR
  // diff far past that — the same reason the headless path writes it to stdin.
  parts.push('<', shellQuote(files.promptPath));
  parts.push('|', 'tee', shellQuote(files.outputPath));
  return parts.join(' ');
}

/**
 * `codex exec` writing its final message to a file, its human-readable trace to
 * the terminal.
 */
export function buildCodexTerminalCommand(run: TerminalCoderRun, files: RunFiles): string {
  const parts = [
    unsetMeteredAuthPrefix(),
    'codex', 'exec',
    // No tool loop: the model answers from the prompt. read-only is the
    // strongest sandbox codex offers short of refusing to run.
    '--sandbox', 'read-only',
    // The cwd need not be a repo (the diff is in the prompt), and codex
    // otherwise refuses to start outside one.
    '--skip-git-repo-check',
    '--cd', shellQuote(run.cwd),
    '--output-schema', shellQuote(files.schemaPath),
    '--output-last-message', shellQuote(files.outputPath),
  ];
  if (run.model) parts.push('--model', shellQuote(run.model));
  if (run.effort) parts.push('-c', shellQuote(`model_reasoning_effort=${JSON.stringify(run.effort)}`));
  // `-` is codex's documented "read instructions from stdin" argument.
  parts.push('-', '<', shellQuote(files.promptPath));
  return parts.join(' ');
}

export function buildTerminalCommand(run: TerminalCoderRun, files: RunFiles): string {
  return run.kind === 'codex' ? buildCodexTerminalCommand(run, files) : buildClaudeTerminalCommand(run, files);
}

const tail = (s: string): string => {
  const t = s.trim();
  return t.length > ERROR_TAIL_CHARS ? `…${t.slice(-ERROR_TAIL_CHARS)}` : t;
};

/**
 * Turn a finished run's output file into the answer object.
 *
 * A missing/empty/unparseable file is a FAILED run whatever the shell exited
 * with. That is not defensiveness for its own sake: `codex exec` exits 0 even
 * when it refuses ("You've hit your usage limit"), and `tee` makes the pipeline
 * report *its* status rather than claude's — so on this path the exit code is
 * evidence of nothing and the file is the only thing that answers the question.
 */
function parseRunOutput(kind: CoderKind, raw: string, code: number, transcript: string): Record<string, unknown> {
  const fail = (why: string): never => {
    throw new HeadlessCoderError(`${kind} ${why} (exit ${code}): ${tail(transcript) || 'no output'}`);
  };

  if (!raw.trim()) fail('produced no result');

  if (kind === 'codex') {
    const parsed = extractJsonObject(raw);
    if (!parsed) fail('returned no parseable result');
    return parsed!;
  }

  const envelope = parseClaudeStreamResult(raw);
  if (!envelope) fail('returned no result event');
  if (envelope!.is_error || typeof envelope!.result !== 'string') {
    const message = `claude failed: ${tail(envelope!.result ?? transcript) || `exit ${code}`}`;
    if (isSignInRefusalResult(envelope as Record<string, unknown>, streamHasAuthFailure(raw))) {
      throw new HeadlessCoderSignInError(message, 'claude');
    }
    throw new HeadlessCoderError(message);
  }
  const parsed = extractJsonObject(envelope!.result);
  if (!parsed) fail('did not return a JSON object');
  return parsed!;
}

/**
 * Did the CLI tag a message in this stream-json output as an authentication
 * failure? An expired login that could not be renewed shows ONLY there — its
 * `result` has no 401 and no "/login" wording (see `isAuthFailureMessage`).
 */
function streamHasAuthFailure(raw: string): boolean {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('authentication_failed')) continue;
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      if (event && typeof event === 'object' && isAuthFailureMessage(event)) return true;
    } catch { /* a partial line — keep scanning */ }
  }
  return false;
}

/**
 * Run `prompt` through the coder CLI in a visible terminal session and return
 * its answer parsed as a JSON object shaped by `schema`.
 *
 * Throws `HeadlessCoderError` on any failure — the CLI missing, a crash, a
 * timeout, or output that will not parse — with the terminal's tail quoted, the
 * same contract callers already handle from `runHeadlessCoder`.
 */
export async function runCoderInTerminal(
  run: TerminalCoderRun,
  host: TerminalCoderHost,
): Promise<Record<string, unknown>> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'runhq-coder-'));
  const files: RunFiles = {
    dir,
    promptPath: path.join(dir, 'prompt.txt'),
    schemaPath: path.join(dir, 'schema.json'),
    outputPath: path.join(dir, 'result.out'),
  };

  try {
    await fs.writeFile(files.promptPath, run.prompt, 'utf8');
    await fs.writeFile(files.schemaPath, JSON.stringify(run.schema), 'utf8');
    // `tee`/`--output-last-message` create the file themselves, but an empty one
    // up front means a CLI that dies before writing anything still leaves a file
    // to read rather than an ENOENT that reads as "the scratch dir vanished".
    await fs.writeFile(files.outputPath, '', 'utf8');
    if (run.kind === 'claude' && run.tools === 'readonly') files.claudeSettingsPath = await writeIsolatedClaudeSettings(dir);

    const home = repairedHome();
    const sessionId = host.createSession(run.agentId, {
      cwd: run.cwd,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      label: run.label,
      source: run.source,
      command: buildTerminalCommand(run, files),
      ...(home ? { env: { HOME: home } } : {}),
    });

    // Publish the session before awaiting the run: the caller's whole reason for
    // choosing this path is to show the terminal WHILE it is working.
    run.onSession?.(sessionId);

    const { code, transcript } = await awaitSessionExit(host, sessionId, run.timeoutMs, run.kind);
    const raw = await fs.readFile(files.outputPath, 'utf8').catch(() => '');
    return parseRunOutput(run.kind, raw, code, transcript);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => { /* scratch dir — best effort */ });
  }
}

/**
 * Resolve when the one-shot session's PTY exits, with the exit code and the
 * session's ANSI-stripped output.
 *
 * The transcript is read INSIDE the exit handler on purpose:
 * `TerminalSessionManager` emits 'exit' and then immediately deletes the
 * session, so this is the last moment its output is readable — and it is
 * precisely the moment a failed run needs quoting in the error.
 */
function awaitSessionExit(
  host: TerminalCoderHost,
  sessionId: string,
  timeoutMs: number,
  kind: CoderKind,
): Promise<{ code: number; transcript: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const onExit = (id: string, code: number): void => {
      if (id !== sessionId || settled) return;
      settled = true;
      const transcript = host.getCleanLog(sessionId) ?? '';
      clearTimeout(timer);
      host.off('exit', onExit);
      resolve({ code, transcript });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      host.off('exit', onExit);
      // Killing the PTY reaps the CLI and its descendants; the exit event it
      // raises is ignored because `settled` is already set.
      try { host.close(sessionId); } catch { /* already gone */ }
      reject(new HeadlessCoderError(`${kind} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    host.on('exit', onExit);
  });
}
