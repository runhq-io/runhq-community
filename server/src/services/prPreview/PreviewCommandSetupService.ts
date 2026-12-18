/**
 * PreviewCommandSetupService — the bounded propose→verify→revise loop that
 * ties `proposePreviewCommands` (read-only coder proposes setup + start
 * commands) to `verifyPreviewCommands` (throwaway worktree boot + port
 * probe) to automatically land on a working AI preview configuration.
 *
 * Loop shape, up to `MAX_ROUNDS` attempts:
 *   propose → verify → (ok: return) | (fail: feed prior attempt + boot logs
 *   back into the next `propose` call so it revises instead of repeating the
 *   same mistake blind).
 *
 * Only one `setup()` run is allowed per project at a time — `verifyPreviewCommands`
 * keys its throwaway worktree/port/terminal state deterministically off
 * `verifyKey(projectId)`, so a concurrent second run for the same project
 * would collide with the first's in-flight scratch state. The `running` set
 * guards against that; it is added synchronously before the first `await`
 * (so a same-tick concurrent call always sees it) and removed in `finally`
 * so it clears on every exit path — success, verify failure exhausting
 * `MAX_ROUNDS`, or a thrown error from `propose`/`verify`.
 */
import type { CoderKind } from '../headlessCoder.js';
import type { PreviewSetupResult, PreviewSetupProgress, PreviewStartCommandSuggestion } from '@runhq/server-protocol';
import { proposePreviewCommands } from './proposePreviewCommands.js';
import { verifyPreviewCommands, type VerifyPreviewDeps } from './verifyPreviewCommands.js';

export const MAX_ROUNDS = 3;

export interface PreviewCommandSetupDeps {
  propose?: typeof proposePreviewCommands;
  verify?: typeof verifyPreviewCommands;
  /** Real dependencies for `verifyPreviewCommands` (worktree/preview/terminal managers). Production wiring (Task 5) supplies this; tests inject a `verify` fake that ignores it. */
  verifyDeps?: VerifyPreviewDeps;
  verifyExtra?: { probeAttempts?: number };
}

export class PreviewCommandSetupService {
  private readonly running = new Set<string>();

  constructor(private readonly deps: PreviewCommandSetupDeps = {}) {}

  isRunning(projectId: string): boolean {
    return this.running.has(projectId);
  }

  /**
   * Run `fn` holding this project's one-run-at-a-time gate — the same gate
   * `setup()` takes — and return its result, or null if a setup already holds
   * it. Both are added synchronously before any await, so a caller can never
   * interleave with a `setup()` that is already under way.
   *
   * Exists for boot-time reclamation of a worktree an interrupted verify left
   * behind: deleting one takes tens of seconds (a multi-GB `node_modules`),
   * the server is already serving by then, and a user retrying "Set up with
   * AI" in that window would otherwise have their live worktree removed from
   * under the running install. Sharing the gate makes the two mutually
   * exclusive; the loser is simply told the project is busy.
   */
  async withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T | null> {
    if (this.running.has(projectId)) return null;
    this.running.add(projectId);
    try {
      return await fn();
    } finally {
      this.running.delete(projectId);
    }
  }

  async setup(input: {
    projectId: string;
    startingFolder: string;
    baseBranch: string;
    kind: CoderKind;
    onProgress?: (p: PreviewSetupProgress) => void;
  }): Promise<PreviewSetupResult> {
    if (this.running.has(input.projectId)) throw new Error('AI preview setup is already running for this project');
    this.running.add(input.projectId);
    const propose = this.deps.propose ?? proposePreviewCommands;
    const verify = this.deps.verify ?? verifyPreviewCommands;
    const emit = (stage: PreviewSetupProgress['stage'], round: number, message: string) =>
      input.onProgress?.({ stage, round, maxRounds: MAX_ROUNDS, message });
    try {
      let prior: { setupCommand: string | null; startCommands: PreviewStartCommandSuggestion[]; logs: string } | undefined;
      let last: { setupCommand: string | null; startCommands: PreviewStartCommandSuggestion[] } = { setupCommand: null, startCommands: [] };
      let lastLogs = '';
      for (let round = 1; round <= MAX_ROUNDS; round++) {
        emit('reading', round, round === 1 ? 'Reading your repo…' : `Revising (attempt ${round}/${MAX_ROUNDS})…`);
        const proposed = await propose({}, { cwd: input.startingFolder, kind: input.kind, prior });
        last = proposed;
        emit('testing', round, `Testing the commands… (attempt ${round}/${MAX_ROUNDS})`);
        const v = await verify(this.deps.verifyDeps as VerifyPreviewDeps, {
          projectId: input.projectId,
          startingFolder: input.startingFolder,
          baseBranch: input.baseBranch,
          setupCommand: proposed.setupCommand,
          startCommands: proposed.startCommands,
          probeAttempts: this.deps.verifyExtra?.probeAttempts,
        });
        lastLogs = v.logs;
        if (v.ok) {
          emit('done', round, 'Preview is up — commands verified.');
          return { ok: true, setupCommand: proposed.setupCommand, startCommands: proposed.startCommands, rounds: round };
        }
        if (round < MAX_ROUNDS) emit('retry', round, 'That didn’t bring up a server — trying again…');
        prior = { setupCommand: proposed.setupCommand, startCommands: proposed.startCommands, logs: v.logs };
      }
      emit('failed', MAX_ROUNDS, 'Couldn’t get a working preview automatically — here’s the best attempt to edit.');
      return { ok: false, setupCommand: last.setupCommand, startCommands: last.startCommands, rounds: MAX_ROUNDS, logs: lastLogs, error: 'Could not verify a working preview after retries' };
    } finally {
      this.running.delete(input.projectId);
    }
  }
}
