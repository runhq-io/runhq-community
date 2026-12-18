/**
 * Does a job's Claude Code conversation actually EXIST?
 *
 * A job's session id is DERIVED, not learned: `jobClaudeSessionId(taskId)` is a
 * v5 UUID every part of the system can recompute (see jobSession.ts). That
 * makes "which conversation is this job's?" free — and hides the only question
 * that is left, which is whether that conversation was ever written.
 *
 * It often was not. `claude --session-id <id>` writes NO transcript if the
 * process exits before its first model turn (verified on 2.1.273: a session
 * launched and closed at the prompt leaves nothing behind), the CLI prunes old
 * transcripts on its own retention schedule, and a job whose coder predates the
 * pinned-id scheme has its conversation under an id the CLI minted instead. In
 * every one of those cases `claude --resume <derived id>` exits 1 with
 *
 *   No conversation found with session ID: <id>
 *
 * and no coder starts. So a relaunch must never assume; it asks here, and falls
 * back to starting the session when the answer is no. This is the claude
 * counterpart of `workflow/codexSession.ts` — same contract
 * (`resolve(taskId, cwd) → resumable session id | null`), far less work, because
 * claude's id needs no recovering, only confirming.
 *
 * The CLI owns these files; nothing here writes. The store layout it reads
 * (`<home>/.claude/projects/<slug(cwd)>/<sessionId>.jsonl`) is pinned by
 * `claudeCliContract.ts` and its live test, like every other read of it.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { jobClaudeSessionId } from './jobSession.js';
import { isValidSessionId, projectSlug } from './transcriptPaths.js';

export interface ClaudeConversationStoreOptions {
  /**
   * Every `<home>/.claude/projects` tree to look in.
   *
   * A FUNCTION, not an array, for the same reason codex's rollout roots are one:
   * a CONFINED (widget/untrusted) coder runs with a per-agent HOME under
   * `<dataDir>/coder-homes/<agentId>`, and those homes are created LAZILY when an
   * agent's first confined terminal spawns. A list snapshotted at boot would miss
   * every agent created afterwards — their conversations would sit in a tree
   * nobody scans, every resume would answer "no conversation", and each relaunch
   * would restart the ticket from scratch.
   */
  projectRoots: () => string[];
}

/** Is there a transcript with anything in it for this session id? */
function transcriptExists(file: string): boolean {
  try {
    return fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

export class ClaudeConversationStore {
  private readonly projectRoots: () => string[];

  constructor(options: ClaudeConversationStoreOptions) {
    this.projectRoots = options.projectRoots;
  }

  /**
   * The conversation id a relaunch of this task can resume, or null when the
   * CLI has nothing to resume and the coder must be started instead.
   */
  resolve(taskId: string, cwd: string | undefined): string | null {
    const sessionId = jobClaudeSessionId(taskId);
    return this.has(sessionId, cwd) ? sessionId : null;
  }

  /** Is `sessionId` a conversation the CLI can resume? `cwd` is only a hint. */
  has(sessionId: string, cwd?: string): boolean {
    return this.locate(sessionId, cwd) !== null;
  }

  /**
   * The transcript of `sessionId` — the file the CLI will resume from — or null
   * when the CLI holds no such conversation. `cwd` is only a hint: the fast
   * path. Whoever is about to relaunch decides start-vs-resume on this answer
   * and, on a resume, replays the conversation from the file it names — one
   * lookup for both, so the two cannot disagree (a resume seeded from a file
   * found one way and decided on another is how a message gets lost).
   */
  locate(sessionId: string, cwd?: string): string | null {
    // The id is interpolated into a filesystem path. It is always ours (derived,
    // never user input), so anything that is not a plain UUID is a bug, not
    // something to sanitise around.
    if (!isValidSessionId(sessionId)) return null;
    const file = `${sessionId}.jsonl`;

    for (const root of this.projectRoots()) {
      // Fast path: the coder almost always runs in the job's own directory, so
      // the conversation is one stat away.
      if (cwd) {
        const expected = path.join(root, projectSlug(cwd), file);
        if (transcriptExists(expected)) return expected;
      }

      // Otherwise look across the tree — a job's coder may have run in the
      // shared checkout before its worktree existed, or in a worktree that has
      // since been renamed, and the CLI resumes by id regardless of directory
      // (verified on 2.1.273).
      let dirs: string[];
      try {
        dirs = fs.readdirSync(root);
      } catch {
        continue; // tree not created yet — nothing of ours can be in it
      }
      for (const dir of dirs) {
        const candidate = path.join(root, dir, file);
        if (transcriptExists(candidate)) return candidate;
      }
    }
    return null;
  }
}
