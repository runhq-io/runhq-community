/**
 * WorktreeAccessGuard
 *
 * Centralized deny-glob guard for ALL job-scoped file access. Task 12 (P1a)
 * closes a gap found in external review: untrusted (widget-origin) jobs
 * could bypass the deny-glob masks (Worktree Access Rules, e.g. `.env`) by
 * going through the workflow File node, the agentic `file_*` tools, or the
 * `ServerToolExecutor` project-file tools — all of which read straight
 * through Node `fs` on a path clamped only by {@link resolveSafePath}
 * (root-escape prevention, no deny-glob awareness). bwrap already masks
 * these same paths for PTY spawns (`ProjectSandboxService` /
 * `SandboxSpawnService`); this guard applies the identical deny-list to
 * every other job-scoped file access path so the protection is consistent
 * regardless of which surface an untrusted agent uses.
 *
 * Call `assertPathAllowed` right after a path has been resolved (post
 * `resolveSafePath`/root-relative resolution) and before any actual fs
 * operation. It is a NO-OP — by design — for: trusted/native jobs, unknown
 * jobs, a null/undefined jobId, projects with rules disabled, and paths that
 * resolve outside every candidate root (that's `resolveSafePath`'s job, not
 * this guard's).
 *
 * Task 17 (P2): the workflow File node now prefers a worktree-backed job's
 * `gitWorktreePath` over the project's shared `startingFolder` (see
 * `wireWorkflowSubsystem.ts`'s File-executor `resolveRoot`), so a candidate
 * path can legitimately live under EITHER root depending on which surface
 * produced it (File node → worktree when set; `ServerToolExecutor`'s
 * project-file tools → always `startingFolder`, per `FileService`'s
 * `config.projectDir`). The guard therefore evaluates a candidate against
 * BOTH roots and denies if it matches a deny-glob relative to whichever root
 * contains it — checking only `startingFolder` would let a
 * `<worktree>/.env` candidate compute as "outside root" (relative to
 * `startingFolder`) and slip through as an unchecked allow.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { minimatch } from 'minimatch';

// Git control dir: never writable/reachable via the untrusted host-side file
// tools regardless of user deny-glob config — overwriting `.git` (the linked-
// worktree gitdir file) or `.git/config`/`.git/hooks/*` is a code-exec escalation
// (a later host git op runs the coder's hooks unsandboxed). File tools never
// legitimately touch `.git`.
const GIT_CONTROL_GLOBS = ['.git', '.git/**'];

// Well-known NON-secret env-file variants — templates/examples that are committed
// to source with placeholder values. An agent legitimately reads these to learn a
// project's config surface (which vars to set), so the project sandbox's SECRET
// deny exempts them even though they match the broad `.env.*` glob. The `.git`
// control deny never exempts anything, and the untrusted worktree-rules deny
// (evaluateDenied) still denies them — this exemption is scoped to the
// trusted-owner project sandbox only.
const ENV_TEMPLATE_SUFFIXES = ['.example', '.sample', '.template', '.dist'];
function isNonSecretEnvTemplate(relPosix: string): boolean {
  const base = (relPosix.split('/').pop() ?? '').toLowerCase();
  return ENV_TEMPLATE_SUFFIXES.some((s) => base.endsWith(s));
}

export class WorktreeAccessDeniedError extends Error {
  constructor(public readonly relPath: string) {
    super(`Access denied by worktree rules: ${relPath}`);
    this.name = 'WorktreeAccessDeniedError';
  }
}

export interface WorktreeAccessGuardDeps {
  getJob: (jobId: string) => { untrusted: boolean; projectId: string | null; gitWorktreePath?: string | null } | null;
  getProjectStartingFolder: (projectId: string) => string | null;
  isRulesEnabled: (projectId: string) => boolean;
  getDeniedGlobs: (projectId: string) => string[];
  /**
   * True when the project's ordinary Filesystem Sandbox is confining
   * (`sandbox_enabled && !sandbox_trusted`) — independent of untrusted/worktree
   * rules. See {@link WorktreeAccessGuard.evaluateProjectSandboxDeny}.
   */
  isGitControlProtected: (projectId: string) => boolean;
  /**
   * Secret-file globs (e.g. `.env`, `.env.*`) to hide from the AGENT'S file tools
   * in a confining project sandbox. Sourced from the project's denied-globs config
   * (default `.env` patterns) so an owner customises them in one place. Applies only
   * to a sandbox-enabled, non-trusted project — the PTY/terminal is intentionally
   * unaffected (the owner still reads `.env` there). See
   * {@link WorktreeAccessGuard.evaluateProjectSandboxDeny}.
   */
  getSandboxSecretGlobs: (projectId: string) => string[];
}

/**
 * True if a project-relative posix path is covered by a deny glob (the file
 * itself or anything inside a denied directory).
 */
export function isPathDenied(relPosix: string, globs: string[]): boolean {
  const p = relPosix.replace(/^\.\/+/, '');
  for (const g of globs) {
    const glob = g.replace(/\/+$/, '');
    if (minimatch(p, glob, { dot: true })) return true;
    if (minimatch(p, glob + '/**', { dot: true })) return true; // inside a denied dir
  }
  return false;
}

/**
 * Resolve the symlink-real form of `absPath`, tolerating a leaf (or trailing
 * run of components) that doesn't exist yet — e.g. a file about to be
 * created under an aliased directory. Walks up to the deepest EXISTING
 * ancestor (via `lstatSync`, so a dangling symlink still counts as
 * "existing" — an actual dangling-symlink write-escape is caught elsewhere,
 * by `assertRealpathWithin`'s own containment check, which runs before this
 * guard does), realpath-resolves that ancestor, then re-appends the
 * non-existent tail components verbatim (they don't exist yet, so they can't
 * have symlinks of their own to resolve). Returns `null` when even the
 * deepest ancestor can't be realpath-resolved — callers must treat that as
 * "can't verify via realpath, fall back to lexical-only", not as "safe".
 */
function resolveRealTolerant(absPath: string): string | null {
  const lexists = (p: string): boolean => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  let probe = absPath;
  const tail: string[] = [];
  for (let i = 0; i < 4096 && !lexists(probe); i++) {
    const parent = path.dirname(probe);
    if (parent === probe) break; // reached filesystem root without finding anything — bail
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  try {
    const realProbe = fs.realpathSync(probe);
    return tail.length ? path.join(realProbe, ...tail) : realProbe;
  } catch {
    return null;
  }
}

export class WorktreeAccessGuard {
  constructor(private deps: WorktreeAccessGuardDeps) {}

  /**
   * The job's live (existing-on-disk) filesystem roots, most-specific first:
   * the isolated `gitWorktreePath` (only when it still exists — a container
   * recreate can lose it), then the project `startingFolder` (only when it
   * exists). Deduped. Empty when neither is live.
   *
   * SINGLE SOURCE OF TRUTH for confinement roots: `jobRoot()` returns `[0]`
   * (the effective root the file op uses) and `evaluateDenied` uses the full
   * list for relative-resolution base (`[0]`) + deny-glob membership. Keeping
   * both on this one helper makes "evaluateDenied's root === jobRoot()"
   * structural, not hand-maintained (a prior divergence let a stale worktree
   * bypass the deny filter).
   */
  private liveRoots(job: { projectId: string | null; gitWorktreePath?: string | null }): string[] {
    // The worktree is included regardless of projectId (it's the job's own
    // isolated dir) — this preserves jobRoot()'s original precedence exactly,
    // where the live worktree is returned BEFORE the no-projectId guard. Only
    // startingFolder needs a projectId to resolve.
    const worktree = job.gitWorktreePath && fs.existsSync(job.gitWorktreePath) ? job.gitWorktreePath : undefined;
    const startingFolder = job.projectId ? this.deps.getProjectStartingFolder(job.projectId) : null;
    const sf = startingFolder && fs.existsSync(startingFolder) ? startingFolder : undefined;
    return [...new Set([worktree, sf].filter((r): r is string => !!r))];
  }

  /**
   * Shared evaluation core for both {@link assertPathAllowed} (throwing) and
   * {@link isDenied} (non-throwing). Resolves `candidatePath` against the
   * job's candidate roots — the project's `startingFolder` (which MUST equal
   * the same directory `FileService` treats as `config.projectDir`) AND, when
   * it still exists on disk, the job's `gitWorktreePath` (the File node's
   * preferred root for worktree-backed jobs; see `wireWorkflowSubsystem.ts`)
   * — and returns the root-relative posix path when it should be denied, or
   * `null` when the access is allowed (including every no-op case:
   * trusted/native jobs, unknown jobs, null/undefined jobId, rules-off, or
   * paths that resolve outside EVERY candidate root, which is
   * `resolveSafePath`'s concern, not ours).
   *
   * A relative `candidatePath` (test convenience only — real callers always
   * pass an already-resolved absolute path) is resolved against the first
   * available LIVE root (worktree if it still exists, else startingFolder if
   * IT still exists) before the multi-root membership check runs — this must
   * match {@link jobRoot}'s existence semantics exactly, or a stale worktree
   * becomes a relative-resolution base that no live file operation actually
   * uses (see the `rawRoots` comment below for the concrete bypass this once
   * caused).
   */
  private evaluateDenied(jobId: string | null | undefined, candidatePath: string): string | null {
    if (!jobId) return null;
    const job = this.deps.getJob(jobId);
    if (!job) return null; // unknown job → no-op, as before
    if (!job.untrusted) {
      // Trusted job → the untrusted worktree-rules machinery (root clamps, the
      // read-then-filter fail-closed) stays off, as before. But a sandbox-enabled
      // project still needs two things guarded for the AGENT'S file tools, which run
      // in the UNSANDBOXED host process (a parallel path around the PTY's bwrap mount):
      //  - `.git/**` — an exec-control surface; `write_file('.git/hooks/pre-commit')`
      //    would land a payload the server's next git op runs as host root.
      //  - the project's secret globs (`.env` &c.) — so a prompt-injected agent can't
      //    exfiltrate secrets through read_file/search.
      // Both are handled by evaluateProjectSandboxDeny (which no-ops when the sandbox
      // is off or trusted).
      return this.evaluateProjectSandboxDeny(job, candidatePath);
    }
    // An untrusted job with NO project can't be confined to anything (no rules
    // config, no startingFolder, no deny-glob source). `backfillUntrustedJobs`
    // can flip `untrusted=1` on a widget-origin todo without a projectId, so
    // this state is reachable — fail CLOSED (deny every path) rather than fold
    // it into the trusted no-op, which would let every file-tool skip the deny
    // check. Mirrors the no-resolvable-root fail-closed below.
    if (!job.projectId) return '(untrusted job without a resolvable project)';
    if (!this.deps.isRulesEnabled(job.projectId)) return null;
    // MUST existsSync-gate exactly like `jobRoot()` does: `roots[0]` below is
    // the base a RELATIVE candidatePath resolves against, and that base must
    // equal the file op's actual effective root or the guard and the file op
    // silently diverge. A stale `gitWorktreePath` (worktree deleted, e.g. a
    // container recreate) is a real case where they used to diverge: `jobRoot()`
    // already falls back to `startingFolder` once the worktree is gone, so the
    // real fs operation runs there — but if this guard still used the stale
    // worktree as `roots[0]`, a RELATIVE alias path (e.g. `alias.txt` symlinked
    // to `.env`) would resolve to a path under the (nonexistent) stale worktree
    // instead of the live startingFolder. That dead path can't be
    // `fs.realpathSync`-resolved, so the realpath alias-deny-check below is
    // silently skipped, and the lexical path `alias.txt` isn't itself
    // deny-globbed — an outright bypass, not a conservative over-denial. Gating
    // on existence makes `roots[0]` track `jobRoot()` exactly: prefer the
    // worktree only while it's live, else fall back to startingFolder only
    // while IT'S live, else (below) fail closed. path.resolve() also normalizes
    // ('.'/'..' segments) and strips any trailing separator, so a root stored
    // as e.g. `/proj/` (trailing slash) still matches a candidate `/proj/.env`
    // below — without this, the raw `abs.startsWith(root + path.sep)` check
    // would look for the literal prefix `/proj//` and silently fail the
    // membership test, letting the deny-glob check be skipped entirely.
    const rawRoots = this.liveRoots(job);
    // Fail closed: an untrusted job (rules enabled, per the early returns
    // above) with NO resolvable root — no worktree, no project
    // startingFolder — cannot be safely confined to anything. Rather than
    // allow (which lets ServerToolExecutor's project-file tools fall back to
    // the shared `dataDir`, i.e. every sibling project unrestricted; see
    // FileService.getProjectPath), deny every path. This mirrors the
    // PTY/sandbox path's fail-closed behavior for the same startingFolder-less
    // state (see SandboxSpawnService).
    if (rawRoots.length === 0) return '(no resolvable project root)';
    const roots = rawRoots.map((r) => path.resolve(r));
    const abs = path.isAbsolute(candidatePath) ? path.resolve(candidatePath) : path.resolve(roots[0], candidatePath);
    // Union the user-configured deny-globs with the always-on git-control-dir
    // deny (GIT_CONTROL_GLOBS) — `.git` is a control-plane escalation surface
    // regardless of what the project's own deny-glob config says.
    const deniedGlobs = [...this.deps.getDeniedGlobs(job.projectId), ...GIT_CONTROL_GLOBS];
    for (const root of roots) {
      if (abs !== root && !abs.startsWith(root + path.sep)) continue; // not under THIS root
      const rel = path.relative(root, abs);
      const relPosix = rel.split(path.sep).join('/');
      if (isPathDenied(relPosix, deniedGlobs)) return relPosix;
    }
    // Defeat in-root symlink aliases (Fix pass, P1): `ln -s .env alias.txt`
    // inside the worktree lexically resolves to `alias.txt` — not
    // deny-glob-matched by the loop above — while its REAL target is the
    // denied `.env`. `assertRealpathWithin` (FileService) only verifies the
    // real target stays INSIDE the root, so it happily allows this; a host
    // tool then follows the symlink and reads/writes the real `.env`. Check
    // the realpath of the candidate too, and deny if IT matches a deny-glob
    // relative to whichever root contains it. Also covers the analogous
    // directory-alias case (`ln -s secrets alias-dir` where `secrets` is
    // denied, then a NEW file is written as `alias-dir/new.txt`) by
    // resolving to the deepest EXISTING ancestor first — see
    // `resolveRealTolerant` below, which mirrors the same deepest-ancestor
    // walk `assertRealpathWithin` already uses for containment.
    //
    // Membership here must be canonical-vs-canonical: `realAbs` is fully
    // symlink-resolved, but `roots` (above) is only lexically `path.resolve`d
    // — it does NOT resolve symlinks in the root's OWN path. If a
    // confinement root is itself reached through a symlinked component (e.g.
    // `startingFolder`/`gitWorktreePath` is `/data/link-to-proj` where `link-
    // to-proj -> /data/real-proj`), `realAbs` comes back rooted at
    // `/data/real-proj/...` and would never lexically prefix-match the
    // non-canonical root, silently skipping this whole check — letting an
    // in-root symlink alias to a denied file slip through undetected. Realpath
    // each root once (tolerating a root that doesn't exist, e.g. a lost
    // worktree — see the fail-open-toward-deny comment above) and compare
    // `realAbs` against THOSE instead.
    //
    // Note: this only defeats symlink aliases. A HARDLINK alias (`ln .env
    // alias.txt`) is not caught here — `realpath(alias.txt) === alias.txt`,
    // there's no symlink target to resolve. That's accepted, not missed:
    // creating a hardlink to `.env` requires read access to `.env` in the
    // first place, and untrusted jobs have neither (bwrap masks `.env` from
    // the PTY) nor a host tool that exposes a link/hardlink operation.
    const realAbs = resolveRealTolerant(abs);
    if (realAbs && realAbs !== abs) {
      const realRoots = roots.map((root) => {
        try {
          return fs.realpathSync(root);
        } catch {
          return root; // root doesn't exist (e.g. lost worktree) — fall back to lexical form
        }
      });
      for (const root of realRoots) {
        if (realAbs !== root && !realAbs.startsWith(root + path.sep)) continue;
        const realRel = path.relative(root, realAbs);
        const realRelPosix = realRel.split(path.sep).join('/');
        if (isPathDenied(realRelPosix, deniedGlobs)) return realRelPosix;
      }
    }
    return null; // outside every candidate root — resolveSafePath's concern, not ours
  }

  /**
   * The job's project root for filesystem ops that need a single confinement
   * boundary (Task 19/P1: `ServerToolExecutor`'s project-file tools rooting
   * at `config.dataDir` let an untrusted job reach SIBLING projects, since
   * every project lives under the shared dataDir). Mirrors the File-executor
   * `resolveRoot` semantics in `wireWorkflowSubsystem.ts`: prefer the job's
   * isolated `gitWorktreePath` when it still exists on disk, else fall back
   * to the project's `startingFolder`. Returns `undefined` for a
   * jobless/projectless/unknown-job context — callers treat that as "no
   * override, use legacy default" rather than an error.
   */
  jobRoot(jobId: string | null | undefined): string | undefined {
    if (!jobId) return undefined;
    const job = this.deps.getJob(jobId);
    if (!job) return undefined;
    return this.liveRoots(job)[0];
  }

  /**
   * Throws {@link WorktreeAccessDeniedError} when an untrusted job (with
   * rules enabled) touches a deny-glob path. No-op for trusted jobs, unknown
   * jobs, or rules-off. Use this right before a single-path fs operation
   * (read/write/list) where denial should hard-fail the tool call.
   */
  /**
   * The file-tool deny for a TRUSTED job in a project whose ordinary Filesystem
   * Sandbox is confining. Applies two glob sets and nothing else:
   *  - {@link GIT_CONTROL_GLOBS} — the exec-control plane (`.git/**`), an escalation
   *    surface regardless of trust; and
   *  - the project's SECRET globs (`.env` &c.) — confidentiality, to stop a
   *    prompt-injected agent exfiltrating secrets through its file tools.
   *
   * Deliberately narrower than {@link evaluateDenied}: it never applies the untrusted
   * worktree-rules machinery, and never fail-closes on a missing root — a trusted job
   * with no resolvable root is the normal free-floating case, and denying every path
   * there would break ordinary work. Scope note: this guards the AGENT'S host-process
   * file tools only. The PTY/terminal keeps full access by design (the owner reads
   * `.env` there), and this is host-side realpath containment, not the kernel-enforced
   * bwrap confinement the untrusted path gets — the accepted trade-off for a
   * trusted-owner sandbox (see the git-control-parity design doc's non-goals).
   *
   * Checks the lexical path AND the symlink-real path, so `ln -s .env alias` inside
   * the project can't be used to reach a denied file through the back door — the
   * same alias defence `evaluateDenied` applies below.
   */
  private evaluateProjectSandboxDeny(
    job: { untrusted: boolean; projectId: string | null; gitWorktreePath?: string | null },
    candidatePath: string,
  ): string | null {
    if (!job.projectId) return null;
    if (!this.deps.isGitControlProtected(job.projectId)) return null;

    // `.git/**` is denied unconditionally; the secret globs (`.env` &c.) come from
    // the project's config and exempt committed templates (`.env.example`).
    const secretGlobs = this.deps.getSandboxSecretGlobs(job.projectId);

    const rawRoots = this.liveRoots(job);
    if (rawRoots.length === 0) return null; // no root to be relative to — not an escalation surface
    const roots = rawRoots.map((r) => path.resolve(r));
    const abs = path.isAbsolute(candidatePath)
      ? path.resolve(candidatePath)
      : path.resolve(roots[0], candidatePath);

    // Match `p` against whichever of `rootsList` contains it. `.git` matches deny
    // outright; a secret match denies unless the file is a non-secret env template.
    const matchUnderRoots = (p: string, rootsList: string[]): string | null => {
      for (const root of rootsList) {
        if (p !== root && !p.startsWith(root + path.sep)) continue;
        const relPosix = path.relative(root, p).split(path.sep).join('/');
        if (isPathDenied(relPosix, GIT_CONTROL_GLOBS)) return relPosix;
        if (isPathDenied(relPosix, secretGlobs) && !isNonSecretEnvTemplate(relPosix)) return relPosix;
      }
      return null;
    };

    const lexical = matchUnderRoots(abs, roots);
    if (lexical !== null) return lexical;

    // Symlink-alias defence: `ln -s .env alias.txt` is lexically allowed but its
    // realpath is the denied `.env`. Membership must be canonical-vs-canonical —
    // realpath the roots too (tolerating a lost one), or a confinement root reached
    // through a symlinked component would never prefix-match `real` and the whole
    // check would silently no-op. Mirrors evaluateDenied's realpath-root handling.
    const real = resolveRealTolerant(abs);
    if (real !== null && real !== abs) {
      const realRoots = roots.map((root) => {
        try {
          return fs.realpathSync(root);
        } catch {
          return root; // root gone (e.g. lost worktree) — fall back to lexical form
        }
      });
      const aliased = matchUnderRoots(real, realRoots);
      if (aliased !== null) return aliased;
    }
    return null;
  }

  assertPathAllowed(jobId: string | null | undefined, candidatePath: string): void {
    const relPosix = this.evaluateDenied(jobId, candidatePath);
    if (relPosix !== null) {
      throw new WorktreeAccessDeniedError(relPosix);
    }
  }

  /**
   * True when a job is CONFINED (untrusted + rules enabled) — i.e. the deny
   * guard is actively enforcing. No-op cases (trusted/native, unknown, rules-off)
   * are false. An untrusted job with no project fails closed (true) — it can't be
   * confined, so it must not get host file access either.
   */
  isConfined(jobId: string | null | undefined): boolean {
    if (!jobId) return false;
    const job = this.deps.getJob(jobId);
    if (!job?.untrusted) return false;
    if (!job.projectId) return true; // untrusted + no project → fail closed
    return this.deps.isRulesEnabled(job.projectId);
  }

  /**
   * FAIL-CLOSED gate for the host-process (non-PTY) file tools. These run in the
   * UNSANDBOXED server process — a parallel path to the filesystem that, in pure
   * Node, has unavoidable check/open TOCTOU races (no `openat2`/parent
   * `O_NOFOLLOW`). For a CONFINED job we therefore DENY them entirely; the agent
   * must do file I/O through the race-safe bwrap PTY instead. (Target follow-up:
   * re-enable by routing these tools through bwrap so they share the PTY's
   * confined view — see docs/…/2026-07-… file-tool-confinement design.)
   * No-op for trusted/native/rules-off jobs.
   */
  assertFileToolsPermitted(jobId: string | null | undefined): void {
    if (this.isConfined(jobId)) {
      throw new WorktreeAccessDeniedError(
        '(host file tools are disabled for a confined agent — run file operations through the terminal instead)',
      );
    }
  }

  /**
   * Non-throwing sibling of {@link assertPathAllowed}: true when an
   * untrusted job (with rules enabled) is denied this path, false otherwise
   * (including every no-op case listed above). Use this to FILTER a list of
   * result entries (e.g. search/find results) rather than reject the whole
   * call — the caller should silently omit denied entries instead of
   * surfacing an error.
   */
  isDenied(jobId: string | null | undefined, candidatePath: string): boolean {
    return this.evaluateDenied(jobId, candidatePath) !== null;
  }

  /**
   * True when an untrusted, rules-enabled job has NO resolvable root (no
   * worktree, no project startingFolder). Filesystem access must then be
   * REFUSED (fail closed) — callers that read BEFORE filtering (project
   * search/find, e.g. `find_project_files`/`search_project` and
   * `find_files`/`search_files` with `scope: 'project'`) must short-circuit
   * on this instead of letting `FileService` fall back to the shared
   * `dataDir`/`projectDir` (every sibling project's parent) and scan/read
   * file contents before `filterDeniedResults` gets a chance to strip them
   * out. Single-path tools (`read_project_file` etc.) already fail closed
   * correctly via `assertPathAllowed` throwing for this same state — this is
   * the equivalent guard for the read-then-filter search/find tools.
   *
   * Mirrors `evaluateDenied`'s own no-root early return (which denies
   * everything for this state); exposed separately because search/find need
   * to know BEFORE calling `fileService`, not just per-result-entry after.
   * False for every no-op case: trusted/native jobs, unknown jobs, a
   * null/undefined jobId, rules-off projects, and untrusted jobs that DO have
   * a resolvable root.
   */
  requiresRootButHasNone(jobId: string | null | undefined): boolean {
    if (!jobId) return false;
    const job = this.deps.getJob(jobId);
    if (!job?.untrusted) return false; // trusted/unknown job → no-op
    // Untrusted + no project → cannot confine → refuse (fail closed), matching
    // evaluateDenied. See the note there on how this state is reachable.
    if (!job.projectId) return true;
    if (!this.deps.isRulesEnabled(job.projectId)) return false;
    return this.jobRoot(jobId) === undefined;
  }
}
