/**
 * Signing in to Claude from the chat surface — for the person who cannot be
 * told "run `claude setup-token` in a terminal".
 *
 * What the installed CLI supports, verified on 2.1.266:
 *
 *   - `claude auth status --json` (documented) says whether the workspace is
 *     signed in at all (`loggedIn`, `authMethod`, `apiProvider`, and for a
 *     claude.ai login `email` / `subscriptionType`; `apiKeySource` when an
 *     API key is in play). It does NOT know that a credential has expired — a
 *     login whose token is past its expiry still reports `loggedIn: true`;
 *     only a 401 from a real turn reveals that. The client combines both into
 *     one honest state.
 *   - `claude auth login` (documented) is an OAuth paste-a-code flow. It wants
 *     a TTY, prints
 *         Opening browser to sign in…
 *         If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?…
 *         Paste code here if prompted >
 *     and answers a wrong code with "Invalid code. Please make sure the full
 *     code was copied." So the flow IS surfaceable as a link plus an input
 *     box; the TTY it needs is a pty this service drives on the user's
 *     behalf. Success is never inferred from its output: when the process
 *     exits, `auth status` is asked again, and only its answer counts.
 *   - `claude auth login --console` (documented: "Use Anthropic Console (API
 *     usage billing) instead of Claude subscription") is the SAME flow with a
 *     different link — https://platform.claude.com/oauth/authorize?… — and the
 *     same prompt and rejection text (probed under a pty on 2.1.266). What it
 *     leaves behind is a Console-managed API key, which `auth status` reports
 *     as `apiKeySource: "/login managed key"` (read from the CLI's own status
 *     builder; `authMethod` still says `claude.ai` for it, so `apiKeySource`
 *     is the field that tells the two accounts apart). `--claudeai` names the
 *     default explicitly. `--sso` / `--email` exist and are not used here.
 *
 *   - `claude auth logout` (documented, takes no options) is the opposite and
 *     nothing like the login: probed on 2.1.266 under both a pipe and a real
 *     pty, it asks nothing, needs no TTY, prints one line — "Successfully
 *     logged out from your Anthropic account." — exits 0 in ~0.7s and removes
 *     `~/.claude/.credentials.json`. It prints that same line and exits 0 when
 *     there was no credential to remove, so its output and its exit code are
 *     worth nothing as evidence: success is read from `auth status` afterwards,
 *     the same way the login reads it. Because it never prompts, it runs
 *     through `execFile` rather than a pty.
 *
 * One login at a time per server: the credential is the workspace's (one
 * HOME), so there is exactly one thing to sign in — and therefore signing out
 * is not a personal act. It ends every Claude Code session in the workspace,
 * for every user of it. Saying so before it happens is the client's job; doing
 * it without being asked twice is not this service's.
 */

import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

export interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod: string | null;
  email: string | null;
  subscriptionType: string | null;
  /** Where an API key came from, when one is in use — `/login managed key` after `auth login --console`. */
  apiKeySource: string | null;
  apiProvider: string | null;
}

/** Which account a sign-in binds: a Claude plan, or an Anthropic Console account billed per API usage. */
export type ClaudeLoginMethod = 'claudeai' | 'console';
export const CLAUDE_LOGIN_METHODS: readonly ClaudeLoginMethod[] = ['claudeai', 'console'];

export function isClaudeLoginMethod(value: unknown): value is ClaudeLoginMethod {
  return typeof value === 'string' && (CLAUDE_LOGIN_METHODS as readonly string[]).includes(value);
}

export type ClaudeLoginPhase =
  | { phase: 'idle' }
  | { phase: 'starting'; method: ClaudeLoginMethod }
  | { phase: 'awaiting-code'; method: ClaudeLoginMethod; url: string; error: string | null }
  | { phase: 'verifying'; method: ClaudeLoginMethod; url: string }
  | { phase: 'done'; status: ClaudeAuthStatus }
  | { phase: 'failed'; error: string };

/** The pty the flow runs in — node-pty's shape, injectable for tests. */
export interface LoginPty {
  pid: number;
  onData(cb: (data: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(data: string): void;
  kill(signal?: string): void;
}

export interface ClaudeLoginServiceConfig {
  claudeBin?: string;
  /** Environment for the spawned CLI (HOME decides which login it is). */
  env?: NodeJS.ProcessEnv;
  spawnPty?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => LoginPty;
  runStatus?: (bin: string, env: NodeJS.ProcessEnv) => Promise<string>;
  /** Runs `claude auth logout`; resolves with whatever it printed. */
  runLogout?: (bin: string, env: NodeJS.ProcessEnv) => Promise<string>;
  /** How long an unfinished login may sit before it is abandoned. */
  timeoutMs?: number;
}

const URL_RE = /https:\/\/[^\s]+oauth\/authorize[^\s]*/;
const PROMPT_RE = /Paste code here/;
const INVALID_RE = /Invalid code[^\n\r]*/;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** ANSI CSI/OSC sequences and carriage returns, so the parser sees plain text. */
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007|\u001b[=>]|\r/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/** Parse `claude auth status --json`. Unknown shape → not logged in, loudly. */
export function parseAuthStatus(json: string): ClaudeAuthStatus {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (typeof parsed.loggedIn !== 'boolean') throw new Error('no loggedIn field');
    return {
      loggedIn: parsed.loggedIn,
      authMethod: typeof parsed.authMethod === 'string' ? parsed.authMethod : null,
      email: typeof parsed.email === 'string' ? parsed.email : null,
      subscriptionType: typeof parsed.subscriptionType === 'string' ? parsed.subscriptionType : null,
      apiKeySource: typeof parsed.apiKeySource === 'string' ? parsed.apiKeySource : null,
      apiProvider: typeof parsed.apiProvider === 'string' ? parsed.apiProvider : null,
    };
  } catch (err) {
    console.warn(`[ClaudeCode] could not read \`claude auth status --json\` (${err instanceof Error ? err.message : err}); treating the workspace as not signed in`);
    return NOT_SIGNED_IN;
  }
}

const NOT_SIGNED_IN: ClaudeAuthStatus = { loggedIn: false, authMethod: null, email: null, subscriptionType: null, apiKeySource: null, apiProvider: null };

/** The flag `claude auth login` takes for each account type (both documented in its --help). */
export function loginArgs(method: ClaudeLoginMethod): string[] {
  return ['auth', 'login', method === 'console' ? '--console' : '--claudeai'];
}

// `claude auth status --json` prints its JSON and then exits 1 when logged
// out (verified 2.1.266) — the exit code is the answer, not a failure.
const defaultRunStatus = (bin: string, env: NodeJS.ProcessEnv): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(bin, ['auth', 'status', '--json'], { env, timeout: 20_000 }, (err, stdout) => {
      const out = String(stdout ?? '').trim();
      if (out.startsWith('{')) resolve(out);
      else reject(err ?? new Error('no output'));
    });
  });

// `claude auth logout` needs no TTY and asks nothing (see the class doc), so a
// plain child process is the whole of it. Its own report is ignored.
const defaultRunLogout = (bin: string, env: NodeJS.ProcessEnv): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(bin, ['auth', 'logout'], { env, timeout: 60_000 }, (err, stdout, stderr) => {
      const printed = `${String(stdout ?? '')}${String(stderr ?? '')}`.trim();
      if (err) reject(new Error(printed || err.message));
      else resolve(printed);
    });
  });

/** What a sign-out attempt ended up doing, as the CLI's own status reports it. */
export interface ClaudeSignOutResult {
  signedOut: boolean;
  status: ClaudeAuthStatus;
  /** Why it did not, when it did not. */
  error?: string;
}

/**
 * Events: 'change' (phase: ClaudeLoginPhase) whenever the flow moves.
 */
export class ClaudeLoginService extends EventEmitter {
  private phase: ClaudeLoginPhase = { phase: 'idle' };
  private pty: LoginPty | null = null;
  private output = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly claudeBin: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnPty: NonNullable<ClaudeLoginServiceConfig['spawnPty']>;
  private readonly runStatus: NonNullable<ClaudeLoginServiceConfig['runStatus']>;
  private readonly runLogout: NonNullable<ClaudeLoginServiceConfig['runLogout']>;
  private readonly timeoutMs: number;

  constructor(config: ClaudeLoginServiceConfig = {}) {
    super();
    this.claudeBin = config.claudeBin ?? 'claude';
    const env: NodeJS.ProcessEnv = { ...(config.env ?? process.env) };
    // The login must bind the user's own account, never an API key in the box.
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    this.env = env;
    this.spawnPty = config.spawnPty ?? ClaudeLoginService.defaultSpawnPty;
    this.runStatus = config.runStatus ?? defaultRunStatus;
    this.runLogout = config.runLogout ?? defaultRunLogout;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private static defaultSpawnPty(bin: string, args: string[], env: NodeJS.ProcessEnv): LoginPty {
    // node-pty is a CommonJS native module; this package is ESM, so it is
    // loaded through createRequire — lazily, so the service stays importable
    // (and testable) without it.
    const nodePty = createRequire(import.meta.url)('node-pty') as typeof import('node-pty');
    const term = nodePty.spawn(bin, args, { name: 'xterm-256color', cols: 120, rows: 30, cwd: env.HOME || process.cwd(), env: env as Record<string, string> });
    return {
      pid: term.pid,
      onData: (cb) => { term.onData(cb); },
      onExit: (cb) => { term.onExit((e) => cb({ exitCode: e.exitCode })); },
      write: (data) => term.write(data),
      kill: (signal) => term.kill(signal),
    };
  }

  /** Is the workspace signed in to Claude? (Says nothing about expiry — see class doc.) */
  async status(): Promise<ClaudeAuthStatus> {
    try {
      return parseAuthStatus(await this.runStatus(this.claudeBin, this.env));
    } catch (err) {
      console.warn(`[ClaudeCode] \`claude auth status\` failed: ${err instanceof Error ? err.message : err}`);
      return NOT_SIGNED_IN;
    }
  }

  current(): ClaudeLoginPhase {
    return this.phase;
  }

  /**
   * Begin a sign-in for the given account type; resolves once the CLI has
   * printed the link (or failed). A sign-in already under way is returned as
   * it stands — cancel it to start over with the other account type.
   */
  start(method: ClaudeLoginMethod = 'claudeai'): Promise<ClaudeLoginPhase> {
    if (this.phase.phase === 'awaiting-code' || this.phase.phase === 'starting' || this.phase.phase === 'verifying') {
      return Promise.resolve(this.phase);
    }
    this.output = '';
    this.setPhase({ phase: 'starting', method });
    let pty: LoginPty;
    try {
      pty = this.spawnPty(this.claudeBin, loginArgs(method), this.env);
    } catch (err) {
      this.setPhase({ phase: 'failed', error: `Could not start \`claude auth login\`: ${err instanceof Error ? err.message : err}` });
      return Promise.resolve(this.phase);
    }
    this.pty = pty;
    this.timer = setTimeout(() => this.abandon('Sign-in timed out'), this.timeoutMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();

    return new Promise<ClaudeLoginPhase>((resolve) => {
      let resolved = false;
      const settle = () => {
        if (!resolved) {
          resolved = true;
          resolve(this.phase);
        }
      };
      pty.onData((data) => {
        this.output += stripAnsi(data);
        if (this.phase.phase === 'starting') {
          const url = this.output.match(URL_RE)?.[0];
          if (url && PROMPT_RE.test(this.output)) {
            this.setPhase({ phase: 'awaiting-code', method: this.phase.method, url, error: null });
            settle();
          }
        } else if (this.phase.phase === 'verifying') {
          const invalid = this.output.match(INVALID_RE)?.[0];
          if (invalid) {
            this.output = this.output.replace(INVALID_RE, '');
            this.setPhase({ phase: 'awaiting-code', method: this.phase.method, url: this.phase.url, error: invalid.trim() });
          }
        }
      });
      pty.onExit(({ exitCode }) => {
        // A pty we already let go of (cancelled, timed out) has nothing to
        // say: its late exit must not turn a cancel into "done".
        if (this.pty !== pty) return settle();
        void this.onExit(exitCode).then(settle);
      });
    });
  }

  /** Paste the code the browser showed. */
  submitCode(code: string): ClaudeLoginPhase {
    if (this.phase.phase !== 'awaiting-code' || !this.pty) return this.phase;
    const trimmed = code.trim();
    if (!trimmed || /[\r\n]/.test(trimmed)) {
      return this.setPhase({ ...this.phase, error: 'Paste the whole code, on one line' });
    }
    this.setPhase({ phase: 'verifying', method: this.phase.method, url: this.phase.url });
    this.pty.write(trimmed + '\r');
    return this.phase;
  }

  cancel(): ClaudeLoginPhase {
    if (this.pty) this.abandon('Sign-in cancelled');
    return this.setPhase({ phase: 'idle' });
  }

  /**
   * Sign the workspace out — `claude auth logout`.
   *
   * A sign-in still in flight is dropped first: it is racing to write the very
   * credential this removes, and letting it land afterwards would leave the
   * workspace signed in by something the user just asked to end. The result is
   * never read from the command's output or exit code (it reports success
   * either way — see the class doc); `auth status` is asked again and its
   * answer is the result.
   */
  async signOut(): Promise<ClaudeSignOutResult> {
    this.cancel();
    let failure: string | null = null;
    try {
      await this.runLogout(this.claudeBin, this.env);
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    const status = await this.status();
    if (!status.loggedIn) return { signedOut: true, status };
    return {
      signedOut: false,
      status,
      error: failure
        ? `\`claude auth logout\` failed: ${failure}`
        : '`claude auth logout` reported success, but the workspace is still signed in',
    };
  }

  private async onExit(exitCode: number): Promise<void> {
    this.clearPty();
    // The CLI's own answer decides — not the exit code, not its output.
    const status = await this.status();
    if (status.loggedIn) this.setPhase({ phase: 'done', status });
    else if (this.phase.phase !== 'idle') {
      this.setPhase({ phase: 'failed', error: exitCode === 0 ? 'The sign-in did not complete' : `\`claude auth login\` exited with code ${exitCode}` });
    }
  }

  private abandon(reason: string): void {
    const pty = this.pty;
    this.clearPty();
    try {
      pty?.kill('SIGTERM');
    } catch {
      /* gone */
    }
    if (this.phase.phase !== 'idle') this.setPhase({ phase: 'failed', error: reason });
  }

  private clearPty(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pty = null;
  }

  private setPhase(next: ClaudeLoginPhase): ClaudeLoginPhase {
    this.phase = next;
    this.emit('change', next);
    return next;
  }
}
