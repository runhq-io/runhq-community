/**
 * Keeps the workspace's `claude` CLI current.
 *
 * The coder's model menu is the CLI's own `initialize` list, so a new model
 * (Fable 5.2, …) reaches a workspace only through a newer CLI. The entrypoint
 * installs the CLI once, on first boot, and nothing updated it after that:
 * the CLI's own updater runs only in its interactive TUI and is off on these
 * machines (`autoUpdates: false`), so every workspace kept the model list of
 * the day it was created.
 *
 * This installs the `latest` channel shortly after the server starts and once
 * a day after, through the CLI's native installer (`claude install <target>`:
 * versions sit side by side under ~/.local/share/claude/versions/ and the
 * launcher symlink is switched, so a coder already running keeps its binary
 * and the next one starts on the new version). A new version must answer
 * `initialize` with a model list before it is kept — that is the handshake
 * every chat starts with — otherwise the previous version is reinstalled
 * (it is still on disk, so that is a switch, not a download).
 *
 * Whether a new version still matches what the chat reads from the CLI's
 * internals is claudeCliContract's job: it logs when the installed version is
 * newer than the last one its live test passed against.
 */

import { execFile, spawn } from 'node:child_process';
import * as os from 'node:os';
import { parseClaudeVersion } from './claudeCliContract.js';
import type { ClaudeModelOption } from './sessionSettings.js';
import { callSourceEnv } from '../coderUsageAttribution.js';

/** `latest` rather than `stable`: stable trails by weeks, and new models land on latest first. */
export const CLAUDE_CLI_UPDATE_CHANNEL = 'latest';
/** Let the server finish booting (and the first coders spawn) before downloading ~300 MB. */
export const FIRST_UPDATE_DELAY_MS = 2 * 60_000;
export const UPDATE_INTERVAL_MS = 24 * 60 * 60_000;

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 60_000;

export type ClaudeCliUpdateOutcome =
  | { kind: 'not-installed' }
  | { kind: 'current'; version: string }
  | { kind: 'updated'; from: string; to: string; models: ClaudeModelOption[] }
  | { kind: 'rolled-back'; from: string; to: string; reason: string }
  | { kind: 'failed'; version: string; reason: string };

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface ClaudeCliUpdaterDeps {
  claudeBin: string;
  /** Run the CLI with arguments; injectable for tests. */
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<CommandResult>;
  /** The models the installed CLI offers (its `initialize` list), or a reason it offered none. */
  probeModels?: (bin: string) => Promise<{ models: ClaudeModelOption[] } | { error: string }>;
  log?: (line: string) => void;
  /** Called after a new version was installed and kept, with the models it offers. */
  onUpdated?: (update: { version: string; models: ClaudeModelOption[] }) => void;
}

export function runCommand(bin: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout), stderr: err && !stderr ? err.message : String(stderr) });
    });
  });
}

/**
 * Start the CLI in stream-json mode, send `initialize`, and read the models it
 * offers. Needs no sign-in and sends no turn, so it writes no transcript.
 */
export function probeClaudeModels(bin: string): Promise<{ models: ClaudeModelOption[] } | { error: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], {
      cwd: os.tmpdir(),
      // Any model call the CLI makes while starting up is the probe's (coderUsageAttribution.ts).
      env: { ...process.env, ...callSourceEnv('cli_model_probe', process.env.ANTHROPIC_CUSTOM_HEADERS) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let buffered = '';
    let stderr = '';
    const finish = (result: { models: ClaudeModelOption[] } | { error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      resolve(result);
    };
    const timer = setTimeout(() => finish({ error: `no answer to initialize within ${PROBE_TIMEOUT_MS / 1000}s` }), PROBE_TIMEOUT_MS);
    child.on('error', (err) => finish({ error: err.message }));
    child.on('close', (code) => finish({ error: `exited ${code} before answering initialize${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}` }));
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      let newline: number;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        const models = initializeModels(line);
        if (models) finish(models.length > 0 ? { models } : { error: 'initialize answered with no models' });
      }
    });
    child.stdin.on('error', () => { /* the exit handler reports it */ });
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'runhq-update-probe', request: { subtype: 'initialize' } })}\n`);
  });
}

/** The model entries from the probe's `initialize` control_response line; null for any other line. */
export function initializeModels(line: string): ClaudeModelOption[] | null {
  let message: unknown;
  try { message = JSON.parse(line); } catch { return null; }
  if (!message || typeof message !== 'object') return null;
  const m = message as { type?: unknown; response?: { request_id?: unknown; response?: { models?: unknown } } };
  if (m.type !== 'control_response' || m.response?.request_id !== 'runhq-update-probe') return null;
  const models = m.response.response?.models;
  if (!Array.isArray(models)) return [];
  return models.filter((entry): entry is ClaudeModelOption => {
    if (!entry || typeof entry !== 'object') return false;
    const e = entry as Partial<ClaudeModelOption>;
    return typeof e.value === 'string' && typeof e.resolvedModel === 'string' && typeof e.displayName === 'string';
  });
}

export class ClaudeCliUpdater {
  private readonly bin: string;
  private readonly run: NonNullable<ClaudeCliUpdaterDeps['run']>;
  private readonly probe: NonNullable<ClaudeCliUpdaterDeps['probeModels']>;
  private readonly log: (line: string) => void;
  private readonly onUpdated?: ClaudeCliUpdaterDeps['onUpdated'];
  private inFlight: Promise<ClaudeCliUpdateOutcome> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: ClaudeCliUpdaterDeps) {
    this.bin = deps.claudeBin;
    this.run = deps.run ?? runCommand;
    this.probe = deps.probeModels ?? probeClaudeModels;
    this.log = deps.log ?? ((line) => console.log(line));
    this.onUpdated = deps.onUpdated;
  }

  /** Update shortly after boot, then once a day. */
  start(): void {
    if (this.timer) return;
    const tick = (delay: number) => {
      this.timer = setTimeout(() => {
        void this.update().finally(() => { if (this.timer) tick(UPDATE_INTERVAL_MS); });
      }, delay);
      this.timer.unref();
    };
    tick(FIRST_UPDATE_DELAY_MS);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** One update pass. Concurrent callers share the pass already running. */
  update(): Promise<ClaudeCliUpdateOutcome> {
    if (!this.inFlight) {
      this.inFlight = this.updateOnce()
        .then((outcome) => {
          this.log(describeOutcome(outcome));
          if (outcome.kind === 'updated') this.onUpdated?.({ version: outcome.to, models: outcome.models });
          return outcome;
        })
        .finally(() => { this.inFlight = null; });
    }
    return this.inFlight;
  }

  private async version(): Promise<string | null> {
    const result = await this.run(this.bin, ['--version'], 15_000);
    return result.ok ? parseClaudeVersion(result.stdout) : null;
  }

  private async updateOnce(): Promise<ClaudeCliUpdateOutcome> {
    const before = await this.version();
    // The entrypoint owns the first install; a CLI that is not there is not ours to place.
    if (!before) return { kind: 'not-installed' };

    const install = await this.run(this.bin, ['install', CLAUDE_CLI_UPDATE_CHANNEL], INSTALL_TIMEOUT_MS);
    const after = await this.version();
    if (!install.ok) {
      if (after && after !== before) return this.rollBack(before, after, `install failed: ${firstLine(install.stderr)}`);
      return { kind: 'failed', version: before, reason: `install failed: ${firstLine(install.stderr)}` };
    }
    if (!after) return this.rollBack(before, 'unknown', 'the new CLI does not report a version');
    if (after === before) return { kind: 'current', version: before };

    const probe = await this.probe(this.bin);
    if ('error' in probe) return this.rollBack(before, after, probe.error);
    return { kind: 'updated', from: before, to: after, models: probe.models };
  }

  private async rollBack(previous: string, broken: string, reason: string): Promise<ClaudeCliUpdateOutcome> {
    const restore = await this.run(this.bin, ['install', previous], INSTALL_TIMEOUT_MS);
    const now = await this.version();
    if (!restore.ok || now !== previous) {
      return { kind: 'failed', version: now ?? 'unknown', reason: `${reason}; reinstalling ${previous} also failed: ${firstLine(restore.stderr) || `now on ${now ?? 'nothing'}`}` };
    }
    return { kind: 'rolled-back', from: previous, to: broken, reason };
  }
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.slice(0, 300) ?? '';
}

export function describeOutcome(outcome: ClaudeCliUpdateOutcome): string {
  switch (outcome.kind) {
    case 'not-installed': return '[ClaudeCli] update skipped: claude is not installed';
    case 'current': return `[ClaudeCli] claude ${outcome.version} is the latest`;
    case 'updated': return `[ClaudeCli] updated claude ${outcome.from} → ${outcome.to}; models: ${outcome.models.map((m) => m.resolvedModel).join(', ')}`;
    case 'rolled-back': return `[ClaudeCli] claude ${outcome.to} failed its check (${outcome.reason}); back on ${outcome.from}`;
    case 'failed': return `[ClaudeCli] update failed on claude ${outcome.version}: ${outcome.reason}`;
  }
}
