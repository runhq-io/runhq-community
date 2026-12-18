/**
 * Which paths inside a checkout belong to the CODER RUNTIME rather than to the
 * repository.
 *
 * The harness that drives a job writes its own state into the working tree —
 * `.claude/*.lock` while a scheduled task holds the lock, and similar
 * per-machine scratch. Those files are created, rewritten and deleted as a
 * session runs, so git sees them move even when nobody edited any code.
 *
 * Two callers need exactly this list, and they must not be allowed to drift:
 *
 *  - `scripts/check-tracked-runtime-state.ts` fails the build when one of these
 *    paths is TRACKED, because a tracked runtime file makes every checkout read
 *    a permanently dirty file it never touched.
 *  - {@link WorktreeManager.getResumedRoundWork} measures how much a resumed
 *    session has actually changed, and that measurement decides whether a
 *    SHIPPED ticket falls back to `in_progress`. A lock file rewriting itself
 *    is not a reason to un-ship a merged ticket.
 *
 * The second caller is why the first one exists: a tracked `.claude/scheduled_tasks.lock`
 * once made eight worktrees on one box read as "the agent
 * is working again", and shipped tickets were demoted to `in_progress` with no
 * way back. Ignoring the path in the measurement AND keeping it out of git are
 * belt and braces for the same failure.
 */

/**
 * Directories the coder runtime owns inside a checkout. Scoping the rule to
 * these is what keeps it precise rather than a guess: a `.lock` file is repo
 * content in most of the tree (`pnpm-lock.yaml`, `Cargo.lock`,
 * `apps/mobile/ios/Podfile.lock` — all dependency manifests that belong in
 * git), and runtime state only where the harness is the one writing.
 */
export const CODER_RUNTIME_DIRS = ['.claude'] as const;

/**
 * What the runtime owns inside those directories. Each entry is a matcher plus
 * the phrasing that tells whoever trips it what the file is — a rule nobody
 * can act on is a rule that gets re-broken.
 *
 * Deliberately NOT every file under a runtime dir: `.claude/` also holds repo
 * content (skills, commands, committed settings) that a task may legitimately
 * be about. Only files the harness itself writes belong here.
 */
export const CODER_RUNTIME_STATE_RULES: ReadonlyArray<{ match: (file: string) => boolean; what: string }> = [
  {
    // A lock is by definition about the process holding it right now — a pid,
    // a session id, a timestamp — never about the repository.
    match: (file) => file.endsWith('.lock'),
    what: 'a runtime lock file (the harness writes and deletes it as a session runs)',
  },
];

/** Is this repo-relative path inside a directory the coder runtime owns? */
export function inCoderRuntimeDir(file: string): boolean {
  return CODER_RUNTIME_DIRS.some((dir) => file === dir || file.startsWith(`${dir}/`));
}

/**
 * The rule this repo-relative path trips, or null when the path is ordinary
 * repo content. Callers that only need a yes/no use {@link isCoderRuntimeState};
 * the hygiene check uses the rule's `what` to explain itself.
 */
export function coderRuntimeStateRule(file: string): { what: string } | null {
  if (!file || !inCoderRuntimeDir(file)) return null;
  return CODER_RUNTIME_STATE_RULES.find((rule) => rule.match(file)) ?? null;
}

/** Is this repo-relative path coder-runtime state rather than repo content? */
export function isCoderRuntimeState(file: string): boolean {
  return coderRuntimeStateRule(file) !== null;
}
