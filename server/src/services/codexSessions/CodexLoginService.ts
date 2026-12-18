/**
 * Signing in to Codex from the chat surface — the Codex half of what
 * `ClaudeLoginService` does for Claude, for the person who cannot be told
 * "run `codex login` in a terminal".
 *
 * What the installed CLI supports, verified on codex-cli 0.159.0 against a
 * scratch `CODEX_HOME`:
 *
 *   - `codex login status` prints one line — `Logged in using ChatGPT`,
 *     `Logged in using an API key - sk-test-***56789`, or `Not logged in` — on
 *     stderr, and exits 0 when signed in, 1 when not. The exit code is part of
 *     the answer, not a failure. It names no account; the ChatGPT account's
 *     email and plan are read from the claims of the `id_token` the CLI
 *     stores in `$CODEX_HOME/auth.json` — for display only, never to decide
 *     whether the workspace is signed in.
 *   - `codex login` (no flags) is useless here: it starts a callback server
 *     on the SERVER's localhost:1455 and redirects the user's browser there,
 *     which on a remote workspace is the user's own machine.
 *   - `codex login --device-auth` is the flow that works from anywhere. It
 *     needs no TTY (probed under a pipe and under a pty: same output), prints
 *         1. Open this link in your browser and sign in to your account
 *            https://auth.openai.com/codex/device
 *         2. Enter this one-time code (expires in 15 minutes)
 *            4OAU-UK68N
 *     in colour, then waits — polling OpenAI — until the code is approved,
 *     and exits. There is nothing to paste back: approving in the browser IS
 *     the sign-in. So the flow is a link plus a code to show, and success is
 *     never inferred from output — when the process exits, `login status` is
 *     asked again, and only its answer counts.
 *   - `codex login --with-api-key` reads an OpenAI API key from stdin
 *     ("Reading API key from stdin..." / "Successfully logged in", exit 0) and
 *     writes it into `auth.json`. The key travels over stdin only — never on
 *     argv, where any process listing would show it.
 *   - `codex logout` asks nothing, needs no TTY, prints "Successfully logged
 *     out" and removes `auth.json`; with nothing to remove it prints "Not
 *     logged in" and STILL exits 0. So its output and exit code are worth
 *     nothing as evidence, and `login status` afterwards is the result.
 *
 * One login at a time per server: the credential is `$CODEX_HOME/auth.json`,
 * shared by every Codex chat and every terminal `codex` in the workspace — so
 * signing in or out is not a personal act. Saying so before it happens is the
 * client's job.
 */

import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { accountHome } from '../../workflow/codexSession.js';

/** How the CLI says it is signed in. */
export type CodexAuthMode = 'chatgpt' | 'api_key' | 'other';

export interface CodexAuthStatus {
  loggedIn: boolean;
  authMode: CodexAuthMode | null;
  /** The ChatGPT account's email, from the stored id_token's claims. */
  email: string | null;
  /** The ChatGPT plan (`plus`, `pro`, `team`, …), from the same claims. */
  planType: string | null;
  /** The CLI's own masked rendering of an API key, e.g. `sk-test-***56789`. */
  apiKeyHint: string | null;
}

/** Which account a sign-in binds: a ChatGPT plan (device code), or an OpenAI API key billed per token. */
export type CodexLoginMethod = 'chatgpt' | 'api-key';
export const CODEX_LOGIN_METHODS: readonly CodexLoginMethod[] = ['chatgpt', 'api-key'];

export function isCodexLoginMethod(value: unknown): value is CodexLoginMethod {
  return typeof value === 'string' && (CODEX_LOGIN_METHODS as readonly string[]).includes(value);
}

export type CodexLoginPhase =
  | { phase: 'idle' }
  | { phase: 'starting'; method: CodexLoginMethod }
  | { phase: 'awaiting-approval'; method: 'chatgpt'; url: string; code: string; expiresAt: number | null }
  | { phase: 'done'; status: CodexAuthStatus }
  | { phase: 'failed'; error: string };

/** The running `codex login --device-auth` — a child process's shape, injectable for tests. */
export interface CodexLoginProcess {
  onData(cb: (data: string) => void): void;
  onExit(cb: (e: { exitCode: number | null }) => void): void;
  kill(signal?: NodeJS.Signals): void;
}

export interface CodexLoginServiceConfig {
  codexBin?: string;
  /** Environment for the spawned CLI (`CODEX_HOME`/`HOME` decide which login it is). */
  env?: NodeJS.ProcessEnv;
  spawnLogin?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => CodexLoginProcess;
  /** Runs `codex login status`; resolves with what it printed and its exit code. */
  runStatus?: (bin: string, env: NodeJS.ProcessEnv) => Promise<{ output: string; exitCode: number | null }>;
  /** Runs `codex <args>` with `input` on stdin; resolves with what it printed and its exit code. */
  runWithInput?: (bin: string, args: string[], env: NodeJS.ProcessEnv, input: string) => Promise<{ output: string; exitCode: number | null }>;
  /** The ChatGPT account the stored credential belongs to, for display. */
  readAccount?: (env: NodeJS.ProcessEnv) => { email: string | null; planType: string | null };
  /** How long an unapproved device code may sit before it is abandoned. */
  timeoutMs?: number;
}

export const DEVICE_AUTH_ARGS: readonly string[] = ['login', '--device-auth'];
export const API_KEY_ARGS: readonly string[] = ['login', '--with-api-key'];

const URL_RE = /https:\/\/\S+/;
/** The one-time code: the first `XXXX-XXXXX`-shaped token after the CLI says "one-time code". */
const CODE_RE = /one-time code[\s\S]*?\b([A-Z0-9]{4,}-[A-Z0-9]{4,})\b/;
const EXPIRES_RE = /expires in (\d+) minutes?/i;
/** Codes expire in 15 minutes (the CLI says so); a minute's grace past that before the flow is dropped. */
const DEFAULT_TIMEOUT_MS = 16 * 60_000;
const MAX_API_KEY_LENGTH = 512;
/** ANSI CSI/OSC sequences and carriage returns, so the parser sees plain text. */
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007|\u001b[=>]|\r/g;
/** A warning the CLI prints about its PATH helpers — noise, not an answer. */
const NOISE_RE = /^WARNING: proceeding, even though we could not create PATH aliases/;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/** The lines of CLI output that say something, noise dropped. */
function meaningfulLines(output: string): string[] {
  return stripAnsi(output)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !NOISE_RE.test(l));
}

const NOT_SIGNED_IN: CodexAuthStatus = { loggedIn: false, authMode: null, email: null, planType: null, apiKeyHint: null };

/**
 * Parse `codex login status`. The exit code agrees with the words (0 signed
 * in, 1 not); a "Logged in" line on a failing exit, or no recognisable line
 * at all, is read as not signed in — loudly.
 */
export function parseLoginStatus(output: string, exitCode: number | null): CodexAuthStatus {
  const lines = meaningfulLines(output);
  const line = lines.find((l) => /^(Logged in|Not logged in)/.test(l));
  if (!line) {
    if (lines.length) console.warn(`[Codex] could not read \`codex login status\` (${lines.join(' / ')}); treating the workspace as not signed in`);
    return NOT_SIGNED_IN;
  }
  if (line.startsWith('Not logged in') || exitCode !== 0) return NOT_SIGNED_IN;
  if (/^Logged in using ChatGPT/i.test(line)) return { ...NOT_SIGNED_IN, loggedIn: true, authMode: 'chatgpt' };
  const apiKey = line.match(/^Logged in using an API key(?:\s*-\s*(\S+))?/i);
  if (apiKey) return { ...NOT_SIGNED_IN, loggedIn: true, authMode: 'api_key', apiKeyHint: apiKey[1] ?? null };
  return { ...NOT_SIGNED_IN, loggedIn: true, authMode: 'other' };
}

/** Where the CLI keeps its state for this environment — the repaired account home, as every other codex reader resolves it. */
export function codexHomeFor(env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME || path.join(env.HOME && env.HOME !== '/' ? env.HOME : accountHome(), '.codex');
}

/**
 * The ChatGPT account behind the stored credential: the `email` and
 * `https://api.openai.com/auth.chatgpt_plan_type` claims of the id_token in
 * `auth.json`. Unverified on purpose — it labels the account on screen and
 * decides nothing; `login status` is the authority on whether it works.
 */
export function readCodexAccount(env: NodeJS.ProcessEnv): { email: string | null; planType: string | null } {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(codexHomeFor(env), 'auth.json'), 'utf8')) as { tokens?: { id_token?: unknown } };
    const token = auth.tokens?.id_token;
    if (typeof token !== 'string') return { email: null, planType: null };
    const payload = token.split('.')[1];
    if (!payload) return { email: null, planType: null };
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const openai = (claims['https://api.openai.com/auth'] ?? {}) as Record<string, unknown>;
    return {
      email: typeof claims.email === 'string' ? claims.email : null,
      planType: typeof openai.chatgpt_plan_type === 'string' ? openai.chatgpt_plan_type : null,
    };
  } catch {
    return { email: null, planType: null };
  }
}

function collect(child: ReturnType<typeof spawn>, input: string | null, timeoutMs: number): Promise<{ output: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr?.on('data', (d: Buffer) => { output += d.toString(); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (exitCode) => { clearTimeout(timer); resolve({ output, exitCode }); });
    if (input !== null) child.stdin?.end(input);
  });
}

// `codex login status` exits 1 when logged out — the exit code is the answer,
// so it is returned, never thrown.
const defaultRunStatus = (bin: string, env: NodeJS.ProcessEnv) =>
  collect(spawn(bin, ['login', 'status'], { env, stdio: ['ignore', 'pipe', 'pipe'] }), null, 20_000);

const defaultRunWithInput = (bin: string, args: string[], env: NodeJS.ProcessEnv, input: string) =>
  collect(spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] }), input, 60_000);

function defaultSpawnLogin(bin: string, args: string[], env: NodeJS.ProcessEnv): CodexLoginProcess {
  // No TTY needed (see the class doc): a plain child, both streams read — the
  // banner goes to stdout, the link and code to stderr.
  const child = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    onData: (cb) => {
      child.stdout?.on('data', (d: Buffer) => cb(d.toString()));
      child.stderr?.on('data', (d: Buffer) => cb(d.toString()));
    },
    onExit: (cb) => {
      let exited = false;
      const once = (exitCode: number | null) => { if (!exited) { exited = true; cb({ exitCode }); } };
      child.on('close', once);
      child.on('error', () => once(null));
    },
    kill: (signal) => { child.kill(signal ?? 'SIGTERM'); },
  };
}

/** What a sign-out attempt ended up doing, as the CLI's own status reports it. */
export interface CodexSignOutResult {
  signedOut: boolean;
  status: CodexAuthStatus;
  /** Why it did not, when it did not. */
  error?: string;
}

/**
 * Events: 'change' (phase: CodexLoginPhase) whenever the flow moves.
 */
export class CodexLoginService extends EventEmitter {
  private phase: CodexLoginPhase = { phase: 'idle' };
  private proc: CodexLoginProcess | null = null;
  private output = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly codexBin: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnLogin: NonNullable<CodexLoginServiceConfig['spawnLogin']>;
  private readonly runStatus: NonNullable<CodexLoginServiceConfig['runStatus']>;
  private readonly runWithInput: NonNullable<CodexLoginServiceConfig['runWithInput']>;
  private readonly readAccount: NonNullable<CodexLoginServiceConfig['readAccount']>;
  private readonly timeoutMs: number;

  constructor(config: CodexLoginServiceConfig = {}) {
    super();
    this.codexBin = config.codexBin ?? 'codex';
    this.env = { ...(config.env ?? process.env) };
    this.spawnLogin = config.spawnLogin ?? defaultSpawnLogin;
    this.runStatus = config.runStatus ?? defaultRunStatus;
    this.runWithInput = config.runWithInput ?? defaultRunWithInput;
    this.readAccount = config.readAccount ?? readCodexAccount;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Is the workspace signed in to Codex, and as whom? */
  async status(): Promise<CodexAuthStatus> {
    let status: CodexAuthStatus;
    try {
      const { output, exitCode } = await this.runStatus(this.codexBin, this.env);
      status = parseLoginStatus(output, exitCode);
    } catch (err) {
      console.warn(`[Codex] \`codex login status\` failed: ${err instanceof Error ? err.message : err}`);
      return NOT_SIGNED_IN;
    }
    if (status.authMode !== 'chatgpt') return status;
    return { ...status, ...this.readAccount(this.env) };
  }

  current(): CodexLoginPhase {
    return this.phase;
  }

  private inFlight(): boolean {
    return this.phase.phase === 'starting' || this.phase.phase === 'awaiting-approval';
  }

  /**
   * Begin a ChatGPT sign-in (`codex login --device-auth`); resolves once the
   * CLI has printed the link and code (or failed). A sign-in already under way
   * is returned as it stands — cancel it to start over.
   */
  start(): Promise<CodexLoginPhase> {
    if (this.inFlight()) return Promise.resolve(this.phase);
    this.output = '';
    this.setPhase({ phase: 'starting', method: 'chatgpt' });
    let proc: CodexLoginProcess;
    try {
      proc = this.spawnLogin(this.codexBin, [...DEVICE_AUTH_ARGS], this.env);
    } catch (err) {
      this.setPhase({ phase: 'failed', error: `Could not start \`codex login --device-auth\`: ${err instanceof Error ? err.message : err}` });
      return Promise.resolve(this.phase);
    }
    this.proc = proc;
    this.timer = setTimeout(() => this.abandon('The sign-in code expired before it was approved'), this.timeoutMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();

    return new Promise<CodexLoginPhase>((resolve) => {
      let resolved = false;
      const settle = () => {
        if (!resolved) {
          resolved = true;
          resolve(this.phase);
        }
      };
      proc.onData((data) => {
        this.output += stripAnsi(data);
        if (this.phase.phase !== 'starting') return;
        const url = this.output.match(URL_RE)?.[0];
        const code = this.output.match(CODE_RE)?.[1];
        if (!url || !code) return;
        const minutes = this.output.match(EXPIRES_RE)?.[1];
        this.setPhase({ phase: 'awaiting-approval', method: 'chatgpt', url, code, expiresAt: minutes ? Date.now() + Number(minutes) * 60_000 : null });
        settle();
      });
      proc.onExit(({ exitCode }) => {
        // A process we already let go of (cancelled, timed out) has nothing
        // to say: its late exit must not turn a cancel into "done".
        if (this.proc !== proc) return settle();
        void this.onExit(exitCode).then(settle);
      });
    });
  }

  /**
   * Sign in with an OpenAI API key (`codex login --with-api-key`, the key on
   * stdin). A device-code sign-in still waiting is dropped first — the user
   * chose the other account type.
   */
  async signInWithApiKey(apiKey: string): Promise<CodexLoginPhase> {
    const key = apiKey.trim();
    if (!key || key.length > MAX_API_KEY_LENGTH || /\s/.test(key)) {
      return this.setPhase({ phase: 'failed', error: 'Paste the whole API key, on one line' });
    }
    if (this.proc) this.abandon('Replaced by an API key sign-in');
    this.setPhase({ phase: 'starting', method: 'api-key' });
    let failure: string | null = null;
    try {
      const { output, exitCode } = await this.runWithInput(this.codexBin, [...API_KEY_ARGS], this.env, key + '\n');
      if (exitCode !== 0) failure = meaningfulLines(output).filter((l) => !/^Reading API key/.test(l)).pop() ?? `\`codex login --with-api-key\` exited with code ${exitCode}`;
    } catch (err) {
      failure = `Could not run \`codex login --with-api-key\`: ${err instanceof Error ? err.message : err}`;
    }
    // A cancel that landed while the CLI ran wins over whatever it did.
    if (this.phase.phase !== 'starting') return this.phase;
    const status = await this.status();
    if (status.loggedIn && status.authMode === 'api_key' && !failure) return this.setPhase({ phase: 'done', status });
    return this.setPhase({ phase: 'failed', error: failure ?? 'The API key was not accepted' });
  }

  cancel(): CodexLoginPhase {
    if (this.proc) this.abandon('Sign-in cancelled');
    return this.setPhase({ phase: 'idle' });
  }

  /**
   * Sign the workspace out — `codex logout`.
   *
   * A sign-in still in flight is dropped first: letting it land afterwards
   * would leave the workspace signed in by something the user just asked to
   * end. The result is `login status` re-asked, never the command's own report
   * (it exits 0 either way — see the class doc).
   */
  async signOut(): Promise<CodexSignOutResult> {
    this.cancel();
    let failure: string | null = null;
    try {
      const { output, exitCode } = await this.runWithInput(this.codexBin, ['logout'], this.env, '');
      if (exitCode !== 0) failure = meaningfulLines(output).pop() ?? `exit code ${exitCode}`;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    const status = await this.status();
    if (!status.loggedIn) return { signedOut: true, status };
    return {
      signedOut: false,
      status,
      error: failure
        ? `\`codex logout\` failed: ${failure}`
        : '`codex logout` reported success, but the workspace is still signed in',
    };
  }

  private async onExit(exitCode: number | null): Promise<void> {
    this.clearProc();
    // The CLI's own answer decides — not the exit code, not its output.
    const status = await this.status();
    if (status.loggedIn) {
      this.setPhase({ phase: 'done', status });
      return;
    }
    if (this.phase.phase === 'idle') return;
    // What the CLI said last is the most useful thing to show — e.g. a code
    // that expired, or device sign-in being off for the account.
    const said = meaningfulLines(this.output).pop();
    const fallback = exitCode === 0 ? 'The sign-in did not complete' : `\`codex login --device-auth\` exited with code ${exitCode}`;
    this.setPhase({ phase: 'failed', error: said && /error|expired|denied|failed|not enabled|disabled/i.test(said) ? said : fallback });
  }

  private abandon(reason: string): void {
    const proc = this.proc;
    this.clearProc();
    try {
      proc?.kill('SIGTERM');
    } catch {
      /* gone */
    }
    if (this.phase.phase !== 'idle') this.setPhase({ phase: 'failed', error: reason });
  }

  private clearProc(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.proc = null;
  }

  private setPhase(next: CodexLoginPhase): CodexLoginPhase {
    this.phase = next;
    this.emit('change', next);
    return next;
  }
}
