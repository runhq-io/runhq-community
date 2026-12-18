import * as fs from 'node:fs';
import * as path from 'node:path';
import { applyHomePlan, type HomeOp } from './homePlan.js';
import { configDirLocation } from './claudeAccounts/claudeConfig.js';
import { GATEWAY_ENV_KEYS, readGatewayKeys } from './claudeAccounts/claudeGatewayKeys.js';

/**
 * Per-agent coder HOME for CONFINED (widget/untrusted) coder runs.
 *
 * A strict sandbox hides all of HOME, which both logs the coding tool out and
 * — if we substitute a throwaway tmpfs — makes its session/history state
 * EPHEMERAL, so a confined coder can't natively `resume` after its PTY exits or
 * the machine restarts (the work in the worktree survives, but the coder's own
 * conversational continuity is lost). Instead we give each agent a PERSISTENT
 * home on the data volume:
 *
 *   <dataDir>/coder-homes/<agentId>/{.codex,.claude}
 *
 * bound RW at the sandbox's `~/.codex` / `~/.claude` so Codex/Claude write their
 * `sessions/` (codex rollouts) and `projects/` (claude conversations) there and
 * they survive restarts. Isolated per agent, so one untrusted agent never sees
 * another's sessions or the owner's real dotfiles.
 *
 * Credentials are handled separately from persistence: the owner's sign-in
 * files (`.claude/.credentials.json`, `.codex/auth.json`, `.codex/config.toml`)
 * are MIRRORED into the per-agent home as regular files and kept current for as
 * long as the coder runs (see {@link syncOwnerCredentials} and
 * {@link startCoderCredentialSync}). They used to be `--ro-bind`-ed in from the
 * owner's HOME one FILE at a time, and that broke every long-running confined
 * coder: bwrap binds a file by INODE, and a token refresh saves a NEW file
 * (write a sibling, rename over), so the sandbox kept reading the deleted
 * original — an access token that expires within hours and a refresh token the
 * refresh had already rotated away ⇒ "OAuth token revoked" in the confined job
 * while every unconfined coder was signed in. The per-agent `~/.claude` /
 * `~/.codex` are DIRECTORY binds, so a copy replaced there by rename is what the
 * sandbox sees, and Claude Code re-reads its credentials when their mtime moves.
 * (A symlink to a read-only mirror would not do: Claude Code opens its
 * credentials with O_NOFOLLOW.)
 *
 * The copy is writable inside the sandbox, which costs nothing: it is the
 * agent's own copy, the owner's file is not in the sandbox at all, and every
 * prepare and every change of the owner's file puts the owner's version back.
 * What stays open is the shared refresh token itself — a confined coder that
 * refreshes before any of the owner's does rotates the token they share. The
 * fix for that is a scoped per-agent credential, tracked separately.
 *
 * Writable config the tool rewrites on every run (`.claude.json`) is seeded once
 * into the per-agent home and bound RW, so the tool works without touching the
 * owner's real file.
 */

interface CoderHomeDir {
  /** HOME-relative dir, mounted RW per-agent (persistent). */
  dir: string;
  /** HOME-relative sign-in files mirrored from the owner into this dir. */
  ownerFiles: string[];
}

/**
 * The owner's Claude settings: not mirrored (they are the owner's), but the RunHQ pool's two gateway keys in them are, so a
 * confined coder runs on what the workspace runs on. See ee/services/inference/RunhqInference.ts (cloud).
 */
const OWNER_CLAUDE_SETTINGS = '.claude/settings.json';

const CODER_HOME_DIRS: readonly CoderHomeDir[] = [
  { dir: '.codex', ownerFiles: ['.codex/auth.json', '.codex/config.toml'] },
  { dir: '.claude', ownerFiles: ['.claude/.credentials.json'] },
];

/**
 * HOME-relative writable config files the tool rewrites on every run, bound RW
 * per-agent — deliberately NOT copied from the owner. The owner's `~/.claude.json`
 * holds MCP configs, project trust, and other state an untrusted agent must not
 * read; the tool's actual auth lives in `~/.claude/.credentials.json` (mirrored
 * above). See {@link CLAUDE_JSON_SEED} for what `.claude.json` is seeded with and
 * why it must PERSIST rather than reset every run.
 */
const CODER_WRITABLE_FILES: readonly string[] = ['.claude.json'];

/**
 * `~/.claude.json` in a per-agent home is SYNTHESIZED — never copied from the
 * owner (that leaks MCP configs / project trust). It starts as `{}` and gets the
 * first-run flags merged in ({@link CLAUDE_FIRST_RUN_DONE}); anything Claude
 * writes later (per-project trust, tips counters) persists on top.
 */
const CLAUDE_JSON_SEED = '{}\n';

/**
 * Claude Code's first-run screens, recorded as done for a RunHQ job coder. A job's coder is an interactive TUI nobody
 * is watching; each of these screens otherwise stops it before it starts (verified on Claude Code 2.1.316):
 *
 *  - `hasCompletedOnboarding` (`~/.claude.json`): the theme picker, shown to a HOME signed in through RunHQ
 *    (`claude auth login`, a subcommand, never completes the TUI onboarding).
 *  - `skipDangerousModePermissionPrompt` (`~/.claude/settings.json`, user settings): the "Bypass Permissions mode"
 *    disclaimer, shown whenever `--dangerously-skip-permissions` launches a TUI without recorded consent — cursor on
 *    "No, exit". RunHQ launches every job coder in that mode (jobClaudeLaunchSpec.ts JOB_PERMISSION_MODE) inside its
 *    workspace; the disclaimer would otherwise swallow the job's start, and a live message typed into it lands its
 *    Enter on "No, exit" — the coder quits and the message is lost. Accepting the dialog by hand writes this same key;
 *    the legacy `bypassPermissionsModeAccepted` in `.claude.json` is migrated into it by Claude Code itself.
 *
 * Folder trust is per working directory, so it is added per job (the `trust` op), not here.
 */
const CLAUDE_FIRST_RUN_DONE: readonly HomeOp[] = [
  { op: 'flags', rel: '.claude.json', flags: { hasCompletedOnboarding: true } },
  { op: 'flags', rel: '.claude/settings.json', flags: { skipDangerousModePermissionPrompt: true } },
];

/** Bookkeeping marker (coder-home root, NOT bound into the sandbox) recording that
 * the persistent-seed scheme has run once for this home — so a home provisioned
 * under the OLD reset-to-`{}` behavior (or, older still, an owner-copied file) is
 * scrubbed to the safe seed exactly once, then left to persist. */
const CLAUDE_SEED_MARKER = '.runhq-claude-json-seeded';

/** `<dataDir>/coder-homes` — parent of every per-agent home. */
export function coderHomesBase(dataDir: string): string {
  return path.resolve(dataDir, 'coder-homes');
}

/** The persistent per-agent coder HOME dir for `agentId`. */
export function coderHomeDirFor(dataDir: string, agentId: string): string {
  return path.join(coderHomesBase(dataDir), agentId);
}

/**
 * Create the per-agent coder-home dirs, mirror the owner's sign-in into them,
 * and seed writable config.
 * Best-effort: a failure is logged by the caller path, never fatal (bwrap will
 * surface a genuinely missing bind).
 *
 * `trustCwd` (the sandbox's working directory — the job's worktree/checkout) is
 * pre-accepted in Claude Code's per-project trust list so it doesn't prompt "Is
 * this a project you trust?" on every job. RunHQ created that directory as a
 * checkout of the OWNER's own repo, and a non-sandboxed claude effectively does
 * the same by accumulating trust in the real `~/.claude.json` — the sandbox just
 * starts from a fresh per-agent home, so each per-ticket worktree (a NEW path)
 * would otherwise re-prompt. Merged, not overwritten, so it accumulates across
 * jobs and preserves Claude's other state.
 */
export function prepareCoderHome(coderHomeDir: string, ownerHome: string, trustCwd?: string): void {
  // Everything below is written as the home's owner (homePlan.ts): a job's own uid when jobs are isolated, so a link
  // the job planted in its home can never send a write of root's anywhere else.
  // A new home is made by root under its own (root's) parent; an existing one is only ever written by its owner.
  if (!lstatOrNull(coderHomeDir)) fs.mkdirSync(coderHomeDir, { recursive: true });
  const ops: HomeOp[] = CODER_HOME_DIRS.map(({ dir }) => ({ op: 'mkdir' as const, rel: dir }));
  // The coder starts on the owner's sign-in as it is NOW; the running sync keeps
  // it current from here (startCoderCredentialSync).
  ops.push(...credentialOps(ownerHome));
  // `.claude.json` (and any future writable config) must PERSIST across jobs — the
  // whole point of a persistent per-agent home — so Claude Code doesn't re-run its
  // onboarding (theme picker) and per-project trust dialog on EVERY new job. The
  // old behavior reset it to `{}` each spawn, which is exactly what caused the
  // "every new job asks me to log in / pick a theme" report.
  //
  // But we still must never bind the OWNER's real `~/.claude.json` (MCP configs +
  // project trust). So: seed a MINIMAL synthesized file (onboarding pre-completed,
  // zero owner data), then leave Claude's own writes intact on later prepares. The
  // one-time marker guarantees a home carried over from the old reset-to-`{}` (or,
  // older still, an owner-copied) scheme is scrubbed to the safe seed exactly once.
  const seededBefore = !!lstatOrNull(path.join(coderHomeDir, CLAUDE_SEED_MARKER));
  for (const rel of CODER_WRITABLE_FILES) {
    const seed = CLAUDE_JSON_SEED;
    // First prepare under this scheme → overwrite (scrub any stale/owner content).
    // Thereafter → create-if-absent, so Claude's persisted state survives.
    ops.push({ op: 'write', rel, b64: Buffer.from(seed).toString('base64'), mode: 0o600, when: seededBefore ? 'absent' : 'always' });
  }
  ops.push({ op: 'write', rel: CLAUDE_SEED_MARKER, b64: '', mode: 0o600, when: 'absent' });
  // The first-run screens, merged on top of the seed — so a home seeded before any of them existed gets them too.
  ops.push(...CLAUDE_FIRST_RUN_DONE);

  // Pre-accept the folder-trust dialog for this job's cwd, merged into what the
  // seed/persist step just left (and into trust accumulated by earlier jobs),
  // touching nothing else.
  //
  // Claude keys per-project trust under whatever path it resolves the cwd to, and
  // that differs by context: RunHQ worktrees are `/root/…` where `/root` is a
  // symlink to `/app/data/home/…`. OUTSIDE a sandbox Claude canonicalizes to the
  // realpath (`/app/data/home/…`); INSIDE bwrap `/root` is a real directory (bwrap
  // creates the bind DEST path, it doesn't recreate the host symlink), so Claude
  // sees the given `/root/…` path. Seed BOTH so the lookup matches either way.
  if (trustCwd) ops.push({ op: 'trust', rel: '.claude.json', cwds: trustedPathsOf(trustCwd) });
  applyHomePlan(coderHomeDir, ops);
}

/**
 * The same first-run state for a coder that runs UNCONFINED — in the HOME its
 * shell really has (the owner's, or the job's own when jobs are isolated).
 *
 * A job's coder is started in a terminal as `claude <task>`: an interactive TUI
 * nobody is watching. First-run screens stop it there for good: those in
 * {@link CLAUDE_FIRST_RUN_DONE} (onboarding, the bypass-permissions disclaimer),
 * and the folder-trust dialog ("Is this a project you created or one you
 * trust?", cursor on "No, exit") for a working directory no trusted folder
 * contains, which every new per-ticket worktree is unless the owner once
 * trusted a parent. A widget ticket's coder then never starts — or quits on a
 * live message's Enter — and nothing says why.
 *
 * An unconfined coder IS the owner's own Claude — the same sign-in, the same
 * transcript store that resume, takeover and the widget's follower read — so
 * these are recorded in that HOME, not an overlay. RunHQ made the checkout from
 * the owner's own repo, exactly as for the confined coder
 * ({@link prepareCoderHome}). `trustFolder` is the checkout root holding the
 * job's cwd (Claude Code trusts a folder's descendants), so the owner's file
 * gains one entry per root, once — not one per ticket. Merged into each file,
 * nothing else touched, and a file left alone when it is already so (or is not
 * a JSON object it could merge into): after the first job there is no write.
 */
export function prepareUnconfinedCoderHome(home: string, trustFolder: string | undefined): void {
  const ops: HomeOp[] = [...CLAUDE_FIRST_RUN_DONE];
  if (trustFolder) ops.push({ op: 'trust', rel: '.claude.json', cwds: trustedPathsOf(trustFolder) });
  // The HOME path itself is resolved: in the workspace image `/root` is a link to
  // the persistent `/app/data/home` (entrypoint.sh), and the plan refuses a home
  // that is not a directory. Links INSIDE the home stay the plan's to refuse.
  applyHomePlan(fs.realpathSync(home), ops);
}

/** A folder under every path Claude may key its trust by: as given, and its realpath. */
function trustedPathsOf(folder: string): string[] {
  const paths = new Set<string>([folder]);
  try {
    paths.add(fs.realpathSync(folder));
  } catch {
    /* not present yet — the given path is the best we have */
  }
  return [...paths];
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * The owner's sign-in files as the coder home should mirror them: each one's content, or its removal when the owner
 * is signed out. Read by root from root's own home; written by the home's owner (homePlan.ts).
 */
function credentialOps(ownerHome: string): HomeOp[] {
  const ops: HomeOp[] = [];
  for (const { ownerFiles } of CODER_HOME_DIRS) {
    for (const rel of ownerFiles) {
      let content: Buffer | null;
      try {
        content = fs.readFileSync(path.join(ownerHome, rel));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        content = null;
      }
      ops.push(content === null ? { op: 'remove', rel } : { op: 'write', rel, b64: content.toString('base64'), mode: 0o600, when: 'differs' });
    }
  }
  ops.push(gatewayEnvOp(ownerHome));
  return ops;
}

/** the RunHQ pool's keys as the owner's settings hold them: both there, or neither here. */
function gatewayEnvOp(ownerHome: string): HomeOp {
  const keys = readGatewayKeys(configDirLocation(path.join(ownerHome, '.claude')));
  return keys
    ? { op: 'env', rel: OWNER_CLAUDE_SETTINGS, set: keys, unset: [] }
    : { op: 'env', rel: OWNER_CLAUDE_SETTINGS, set: {}, unset: [...GATEWAY_ENV_KEYS] };
}

/**
 * bwrap args exposing the per-agent coder home: each dir bound RW (persistent,
 * holding its mirrored copy of the owner's sign-in), then seeded config bound
 * RW. Existence-gated (bwrap `--bind` requires the source to resolve).
 * `prepareCoderHome` must have run first so the dirs exist.
 *
 * Never a single-FILE bind of anything that is replaced while the coder runs:
 * bwrap pins a file bind's inode, so a rename-over leaves the sandbox reading
 * the deleted original (see the header).
 */
export function coderHomeBindArgs(realHome: string, coderHomeDir: string): string[] {
  const args: string[] = [];
  for (const { dir } of CODER_HOME_DIRS) {
    const persistent = path.join(coderHomeDir, dir);
    if (!fs.existsSync(persistent)) continue;
    args.push('--bind', persistent, path.join(realHome, dir));
  }
  for (const rel of CODER_WRITABLE_FILES) {
    const writable = path.join(coderHomeDir, rel);
    if (fs.existsSync(writable)) args.push('--bind', writable, path.join(realHome, rel));
  }
  return args;
}

/**
 * Make the per-agent home's copies of the owner's sign-in files match the
 * owner's: replaced (by rename, so a running sandbox sees the new file) when the
 * owner's differs, removed when the owner has none (signed out). A home whose
 * dir has not been prepared is left alone.
 *
 * The per-agent dirs are writable by the coder, so nothing here follows what it may have planted: the copy is made
 * by the home's owner (homePlan.ts), in an exclusively created staging file renamed over whatever sits there.
 */
export function syncOwnerCredentials(ownerHome: string, coderHomeDir: string): void {
  // Only a home that was prepared (its coder dirs exist): the sync never creates homes.
  if (!CODER_HOME_DIRS.some(({ dir }) => lstatOrNull(path.join(coderHomeDir, dir))?.isDirectory())) return;
  applyHomePlan(coderHomeDir, credentialOps(ownerHome));
}

/** How often the owner's sign-in files are checked for a change. */
const CREDENTIAL_POLL_MS = 1000;

export interface CoderCredentialSync {
  stop(): void;
}

/**
 * Keep every per-agent coder home's copy of the owner's sign-in current while
 * coders run: whenever one of the owner's sign-in files changes — a token
 * refresh by any unconfined coder, a new sign-in, a sign-out — the change is
 * mirrored into every home under `<dataDir>/coder-homes`, where each confined
 * coder (already running or not) picks it up.
 *
 * The files are watched by stat polling on their paths, not by inotify on an
 * inode: a refresh REPLACES the file, the file may not exist yet (never signed
 * in) and the dir may not either (Codex never used) — a path poll follows all
 * of that without re-arming. The poll is our own rather than `fs.watchFile`
 * because watchFile takes its baseline stat asynchronously after arming: a
 * refresh landing before that stat becomes the baseline and is never reported.
 * Here the baseline is read synchronously BEFORE the initial sync, so any
 * change after it is seen by the next poll.
 */
export function startCoderCredentialSync(opts: {
  dataDir: string;
  ownerHome: string;
  intervalMs?: number;
}): CoderCredentialSync {
  const { dataDir, ownerHome } = opts;
  const syncAll = (): void => {
    let agents: string[];
    try {
      agents = fs.readdirSync(coderHomesBase(dataDir));
    } catch {
      return; // no confined coder has ever run
    }
    for (const agent of agents) {
      try {
        syncOwnerCredentials(ownerHome, coderHomeDirFor(dataDir, agent));
      } catch (err) {
        console.error(`[coderHome] could not mirror the owner's sign-in into ${agent}:`, err);
      }
    }
  };
  const watched = [...CODER_HOME_DIRS.flatMap(({ ownerFiles }) => ownerFiles), OWNER_CLAUDE_SETTINGS].map((rel) => path.join(ownerHome, rel));
  const signature = (file: string): string | null => {
    try {
      const st = fs.statSync(file);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return null; // not signed in (yet), or signed out
    }
  };
  let seen = watched.map(signature);
  // Homes left over from before this process started may hold a stale copy.
  syncAll();
  const timer = setInterval(() => {
    const now = watched.map(signature);
    if (now.every((sig, i) => sig === seen[i])) return;
    seen = now;
    syncAll();
  }, opts.intervalMs ?? CREDENTIAL_POLL_MS);
  timer.unref();
  return {
    stop: () => clearInterval(timer),
  };
}

/**
 * Codex-session-rollout roots to scan when resolving a resumable session id for
 * a CONFINED coder: one `.codex/sessions` per per-agent home. The server-side
 * resolver reads the owner's `~/.codex/sessions` by default, but a confined
 * codex writes its rollouts into its per-agent home instead, so those must be
 * scanned too (matched by cwd). Returns [] if the base doesn't exist yet.
 *
 * Cross-agent note (accepted, Minor): the resolver matches rollouts by cwd
 * across ALL per-agent homes, so in theory two DIFFERENT agents whose codex ran
 * in the SAME cwd could resume each other's session. In practice a cwd is the
 * job's isolated worktree (`ticket-<todoId8hex>`), unique per ticket, and a
 * ticket maps to one job/agent — so the cwds never collide. Worst case is a
 * wrong-session resume (the id is UUID-validated, so no shell injection), not a
 * confinement or secret issue. Scoping the scan to the owning agent would need
 * the jobId threaded through the resolver; not worth it for this bounded risk.
 */
export function codexSessionRoots(dataDir: string): string[] {
  const base = coderHomesBase(dataDir);
  let agents: string[];
  try {
    agents = fs.readdirSync(base);
  } catch {
    return [];
  }
  return agents.map((a) => path.join(base, a, '.codex', 'sessions'));
}

/**
 * Claude-conversation roots to scan when asking whether a job's conversation
 * exists: one `.claude/projects` per per-agent home. The codex counterpart above,
 * for the same reason — a confined claude writes its transcripts into its
 * per-agent home, so a resolver reading only the owner's `~/.claude/projects`
 * would answer "no conversation" for every confined coder and relaunch it from
 * the ticket instead of resuming. Returns [] if the base doesn't exist yet.
 */
export function claudeProjectRoots(dataDir: string): string[] {
  const base = coderHomesBase(dataDir);
  let agents: string[];
  try {
    agents = fs.readdirSync(base);
  } catch {
    return [];
  }
  return agents.map((a) => path.join(base, a, '.claude', 'projects'));
}
