/**
 * verifyPreviewCommands — a one-shot, throwaway preview boot used to VERIFY
 * that an AI-proposed (or user-edited) setup + start command actually work,
 * before they're saved as the project's real preview configuration.
 *
 * It mirrors the shape of the real preview pipeline (PreviewSlotService):
 * cut a worktree off the base branch, copy ignored files
 * (.env and friends) in, run the setup command, allocate a port, spawn each
 * start command in a terminal with `$PORT` exported, and probe the port.
 *
 * Everything it creates is scratch: the worktree is keyed by a fixed,
 * per-project `verifyKey` (not a job or ticket), and every resource —
 * terminals, the allocated port, the worktree itself — is torn down in a
 * `finally` on every path (success, probe-timeout, setup failure, or a
 * thrown error), so a verify run never leaks state that would collide with
 * the next one or with a real preview.
 */
import { copyIgnoredFiles } from './envCopy.js';
import { defaultRunSetup } from './previewPipeline.js';
import { probePort } from '../../http/routes/preview-internal.js';
import type { PreviewStartCommandSuggestion } from '@runhq/server-protocol';

/** Deterministic worktree/branch key for a project's throwaway verify boot. */
export function verifyKey(projectId: string): string {
  return `preview-setup:${projectId}`;
}

export interface VerifyPreviewDeps {
  worktreeManager: {
    create(key: string, tankProjectPath: string, baseBranch: string): Promise<{ branch: string; worktreePath: string; headCommit: string }>;
    delete(key: string, tankProjectPath: string): Promise<void>;
  };
  previewManager: {
    allocatePortBlock(key: string, size: number): Promise<number>;
    releasePort(key: string): void;
  };
  terminalManager: {
    createSession(agentId: string, opts?: { cwd?: string; source?: string; label?: string; projectId?: string; commandId?: string }): string;
    write(id: string, data: string): void;
    close(id: string): void;
    getOutputBuffer(id: string): string | null;
  };
  copyEnvFiles?: (mainRepoPath: string, worktreePath: string, globs: string[]) => Promise<string[]>;
  runSetup?: (command: string, cwd: string, onData?: (tail: string) => void) => Promise<{ ok: boolean; output: string }>;
  probe?: (port: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export interface VerifyPreviewInput {
  projectId: string;
  startingFolder: string;
  baseBranch: string;
  setupCommand: string | null;
  startCommands: PreviewStartCommandSuggestion[];
  /** How many times to probe $PORT before declaring failure. Default: 45. */
  probeAttempts?: number;
  /** Milliseconds to wait between probe attempts. Default: 1000. */
  probeIntervalMs?: number;
}

export interface VerifyPreviewResult {
  ok: boolean;
  port: number | null;
  logs: string;
}

/** Keep only the tail of accumulated logs — enough for diagnosis, bounded in size. */
const LOG_TAIL_CHARS = 8000;

export async function verifyPreviewCommands(
  deps: VerifyPreviewDeps,
  input: VerifyPreviewInput,
): Promise<VerifyPreviewResult> {
  const key = verifyKey(input.projectId);
  const copyEnvFiles = deps.copyEnvFiles ?? copyIgnoredFiles;
  const runSetup = deps.runSetup ?? defaultRunSetup;
  const probe = deps.probe ?? ((port: number) => probePort(port, 1000));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attempts = input.probeAttempts ?? 45;
  const interval = input.probeIntervalMs ?? 1000;

  const logs: string[] = [];
  const sessions: string[] = [];
  let port: number | null = null;

  // Best-effort clean slate: WorktreeManager.create() silently REUSES an
  // existing worktree at this deterministic path (it doesn't reset or even
  // re-read baseBranch on the reuse path). If a previous verify run was
  // hard-killed (OOM/SIGKILL/pm2 restart mid-request) between `create` and
  // the `finally` below, the worktree orphans on disk — and the next verify
  // for this project would silently boot the STALE checkout, "verifying"
  // old code while the caller believes it just checked the current branch.
  // Deleting first guarantees every verify run starts from a fresh worktree
  // off the current `baseBranch`. A normal "nothing to delete" is a no-op;
  // any other failure is swallowed here too since `create` will surface a
  // real problem with the path on its own.
  await deps.worktreeManager.delete(key, input.startingFolder).catch((err) => {
    console.warn(`[preview-setup] worktree delete failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
  });

  try {
    const wt = await deps.worktreeManager.create(key, input.startingFolder, input.baseBranch);

    await copyEnvFiles(input.startingFolder, wt.worktreePath, ['.env', '.env.*', '**/.env', '**/.env.*']);

    if (input.setupCommand) {
      // No onData callback: the runner's onData delivers a cumulative
      // last-N-char tail on EVERY output chunk, and pushing each one into
      // `logs` would grow the array unboundedly for a chatty command
      // (up to the full 10-minute timeout) — a DoS before `finally` ever
      // runs. `setupResult.output` below already carries the final tail,
      // so there is nothing to gain from also accumulating per chunk.
      const setupResult = await runSetup(input.setupCommand, wt.worktreePath);
      logs.push(setupResult.output);
      if (!setupResult.ok) {
        return { ok: false, port: null, logs: logs.join('\n').slice(-LOG_TAIL_CHARS) };
      }
    }

    port = await deps.previewManager.allocatePortBlock(key, Math.max(1, input.startCommands.length));

    input.startCommands.forEach((cmd, i) => {
      const sessionId = deps.terminalManager.createSession(`preview-setup:${input.projectId}`, {
        cwd: wt.worktreePath,
        source: 'preview-setup',
        label: `AI setup: ${cmd.name}`,
        projectId: input.projectId,
        commandId: `preview-setup:${input.projectId}:${i}`,
      });
      sessions.push(sessionId);
      deps.terminalManager.write(sessionId, `export PORT=${port}\r`);
      deps.terminalManager.write(sessionId, cmd.command.replace(/\r?\n/g, '\r') + '\r');
    });

    for (let i = 0; i < attempts; i++) {
      if (await probe(port)) {
        return { ok: true, port, logs: logs.join('\n').slice(-LOG_TAIL_CHARS) };
      }
      await sleep(interval);
    }
    // Probe timeout: the start commands never brought $PORT up. Pull each
    // session's captured terminal output into `logs` so the failure
    // (fed back to the coder as a retry prompt, and shown to the client as
    // "Boot logs") carries the real start-command error — e.g. "Missing
    // script: dev" — rather than only the generic no-server message.
    sessions.forEach((sessionId, i) => {
      const out = deps.terminalManager.getOutputBuffer(sessionId);
      if (out) {
        const label = input.startCommands[i]?.name ?? sessionId;
        logs.push(`[${label}] ${out}`);
      }
    });
    return {
      ok: false,
      port: null,
      logs: (logs.join('\n') + `\n(no server on $PORT after ${attempts} probe attempts)`).slice(-LOG_TAIL_CHARS),
    };
  } finally {
    for (const sessionId of sessions) {
      try { deps.terminalManager.close(sessionId); } catch { /* best-effort teardown */ }
    }
    if (port != null) {
      try { deps.previewManager.releasePort(key); } catch { /* best-effort teardown */ }
    }
    await deps.worktreeManager.delete(key, input.startingFolder).catch((err) => {
      console.warn(`[preview-setup] worktree delete failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
