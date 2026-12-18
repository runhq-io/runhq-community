/**
 * codexSession.ts — task-scoped, durable identity for a codex session.
 *
 * Claude Code has named sessions: the claude-code template launches with
 * `--name task:<taskId>` and can therefore always say `--resume task:<taskId>`.
 * Codex has no equivalent — it mints its own UUID at launch and only records it
 * in the rollout file it writes:
 *
 *   <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl
 *     line 0  session_meta   → payload { id, cwd, timestamp }
 *     line n  response_item  → payload { type: 'message', role: 'user', … }
 *
 * So a task's session id can only be LEARNED after the fact, which means it has
 * to be learned against something that actually identifies the task.
 *
 * ## Why cwd + a time window is not enough
 *
 * The obvious key is `cwd`. It IS an exact identity for a worktree-backed job —
 * one worktree per ticket — but not for a job in the shared project checkout.
 * There, "the newest codex session in this directory" is whatever coder ran last:
 *
 *   task A launches at t=0        task B launches at t=1 in the SAME checkout
 *   codex A writes its session     codex B writes its session (newer)
 *   → A restarts, asks "newest session here since t=0", and gets B's.
 *
 * A launch timestamp does not save you: it only rejects sessions OLDER than the
 * launch, while the session that steals the resume is a NEWER one belonging to
 * someone else. Handing a task another task's conversation is worse than not
 * resuming at all, so a time window is not an acceptable answer here.
 *
 * ## What actually identifies the session
 *
 * The prompt. Codex records the text it was launched with as the first real user
 * message in the rollout (verified byte-exact, anchored at offset 0, against live
 * rollouts). So at launch we record what we sent; to resolve, we look for the
 * session in `cwd` whose first user message begins with exactly that.
 *
 * The launch timestamp stays, demoted to what it is actually good for: telling
 * THIS run's session apart from one a previous run of the SAME task left behind
 * (identical prompt, older session).
 *
 * ## Why an anchored match is still not enough
 *
 * One task's prompt can be a strict PREFIX of another's — "Fix login" vs "Fix login
 * redirect loop", or on the live-chat path "continue" vs "continue please". The
 * longer task's session then BEGINS with the shorter task's whole prompt, so it
 * matches it too, and uniqueness does not save you: if the short task's own codex
 * hasn't booted yet, the rival's session is the only match on disk and looks
 * perfectly unambiguous.
 *
 * Three checks close it. A candidate is ours only when:
 *
 *   1. its first user message matches our prompt — anchored at 0, length-bounded,
 *      compared by hash. The live-chat path matches on EQUALITY rather than prefix,
 *      because there the prompt IS the entire message (nothing is appended), which
 *      removes the hazard outright exactly where short colliding prompts are common;
 *   2. no OTHER task launched with a LONGER prompt that also matches it. We know what
 *      they launched with — their markers say so — and a longer claim on the same
 *      bytes is a stronger claim. We step aside;
 *   3. it is not already pinned to a different task.
 *
 * ...and it is the ONLY candidate left. Anything else — no match, several matches, no
 * prompt to match on — resolves to null and the coder starts fresh. Starting fresh
 * costs a task its history; resuming a stranger's conversation corrupts two tasks at
 * once. When we cannot tell, we refuse.
 *
 * ## The marker
 *
 *   ~/.codex-sessions/<taskId>   (JSON, the codex counterpart of ~/.claude-sessions/)
 *     { launches: [ {at, len, hash, whole}, … ] }  → launched; session not yet identified
 *     { launches: [], sessionId }                  → PINNED; never re-derived, so a
 *                                                    later session in a shared checkout
 *                                                    cannot steal it after the fact
 *
 * The prompt is stored as a length + SHA-256, never as text: we only ever compare it,
 * and a ticket body (or a customer's live-chat message) has no business sitting in a
 * marker file.
 *
 * `launches` is a LIST because "which launch do we keep?" is a false choice. The
 * kickoff path launches with the task details and the live-chat path with the framed
 * message; either can fire first, and either can die before codex writes its rollout.
 * Keep only the first and the second's session is orphaned; keep only the last and the
 * first's is. Keeping them all orphans nothing — `resolve` tries each, and the first
 * that matches a session wins and gets pinned.
 *
 * It is a file, not memory, because the entire point is to outlive the server restart
 * that killed the coder. A pin is honoured whatever else the file holds — abandoning a
 * session because a sibling field was renamed would silently restart the work — and an
 * unparseable marker resolves to null rather than throwing, because this runs on the
 * launch path of every coder job.
 *
 * ## Known limit
 *
 * Two tasks launched with byte-IDENTICAL prompts into the same checkout are
 * indistinguishable — codex records nothing else that differs. Both resolve to
 * "ambiguous" and start fresh, losing their history rather than swapping it. That is
 * two copies of one ticket.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

/** Where per-task codex session markers live. Mirrors `~/.claude-sessions/`. */
export const CODEX_SESSIONS_DIR = '.codex-sessions';

/** Canonical UUID — the only shape we will ever interpolate into a shell command. */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Tolerance between the instant we stamp the marker and the `timestamp` codex
 * writes into its `session_meta`. Both come from the same system clock and we
 * stamp BEFORE the launch command is written to the PTY, so codex's stamp is
 * always later — this only absorbs clock granularity. It can stay tiny precisely
 * because the prompt, not the clock, is what identifies the session.
 */
const LAUNCH_SKEW_MS = 2_000;

/**
 * How many unidentified launches to remember for a task. A task normally has one; it
 * gets more only when a launch produced no findable session (its codex died at boot)
 * and something launched again. Bounded so a pathological restart loop cannot grow
 * the marker without limit — the oldest are dropped, being the least likely to still
 * have a session waiting to be matched.
 */
const MAX_PENDING_LAUNCHES = 8;

/** Codex's own preamble, which it injects as a user message ahead of the prompt. */
const ENV_CONTEXT_PREFIX = '<environment_context>';

/** How many rollout lines to scan for the first user message before giving up. */
const MAX_ROLLOUT_LINES = 200;

/**
 * Bound the launch list, dropping the entries least likely to still have a session
 * waiting to be matched.
 *
 * A KICKOFF launch (`whole: false` — the task details, with the template's finish-up text
 * appended) is the one carrying the ticket, and there is normally exactly one. LIVE-CHAT
 * launches (`whole: true` — a framed message) are ephemeral and can be many. So kickoffs
 * are kept and chat launches are trimmed, oldest first.
 *
 * The previous rule protected "slot 0", which only protected the kickoff when it happened
 * to be FIRST — a live-chat launch that came in ahead of it (and died) pushed it to slot 1,
 * where a burst of later chat launches evicted it, and the ticket's session became
 * unfindable. Protect the launch by what it IS, not by where it landed.
 */
function capLaunches(all: readonly Launch[]): Launch[] {
  if (all.length <= MAX_PENDING_LAUNCHES) return [...all];
  const byAge = [...all].sort((a, b) => a.at - b.at);
  const kickoffs = byAge.filter(l => !l.whole).slice(-MAX_PENDING_LAUNCHES);
  const room = Math.max(0, MAX_PENDING_LAUNCHES - kickoffs.length);
  const chats = byAge.filter(l => l.whole).slice(-room);
  return [...kickoffs, ...chats].sort((a, b) => a.at - b.at);
}

/** One launch whose session we have not identified yet. */
interface Launch {
  /** Epoch ms, stamped just before the launch command reached the PTY. */
  at: number;
  /** Length of the prompt codex was launched with, in JS string units. */
  len: number;
  /** SHA-256 of that prompt. Stored instead of the text — we only ever compare. */
  hash: string;
  /** True when the prompt is the WHOLE first user message (the live-chat path). */
  whole: boolean;
  /**
   * The directory the coder was launched in. A rival task only competes with us for a
   * session if it launched into the SAME directory — codex stamps the cwd into every
   * session, so a task in another worktree can never own a session in ours. Without
   * this, two live-chat messages that happen to read "continue", in two different
   * worktrees, would each suppress the other's perfectly unambiguous match.
   */
  cwd?: string;
}

interface Marker {
  /**
   * Every launch for this task whose session is still unidentified, oldest first.
   *
   * A LIST, not a single entry, because "which launch do we keep?" is a false choice.
   * The kickoff path launches with the task details and the live-chat path with the
   * framed message; either can fire first, and either can die before codex writes its
   * rollout. Keeping only one orphans the other's session — whichever we drop, some
   * ordering makes it the real one. Keeping them all orphans nothing: `resolve` tries
   * each, and the first that matches a session wins and gets pinned.
   */
  launches: Launch[];
  /** Set once the session has been identified. From then on it is never re-derived. */
  sessionId?: string;
}

const sha256 = (s: string): string => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * The canonical form of a working directory. Worktree paths in this system ARE symlinks
 * (/root/sessions/… → /app/data/home/sessions/…), and codex stamps the resolved path into
 * the session it records. Every cwd — recorded on a launch, compared against a rival,
 * matched against a rollout — must go through here, or the same directory reached by two
 * names looks like two directories: the rollout search would canonicalise and find a
 * session, while the rival check compared raw strings, missed the rival, and pinned
 * someone else's conversation.
 */
function canonicalCwd(cwd: string): string {
  return tryCanonicalCwd(cwd) ?? cwd;
}

/** The canonical form, or null when the path cannot be resolved (it no longer exists). */
function tryCanonicalCwd(cwd: string): string | null {
  try { return fs.realpathSync(cwd); } catch { return null; }
}

/** The launch-prompt fingerprint a session must carry to be this task's. */
export interface PromptKey {
  len: number;
  hash: string;
  /**
   * Is the recorded prompt the WHOLE first user message, or only its beginning?
   *
   * - Live-chat launches (`codex <flags> '<framed message>'`) send the prompt and
   *   nothing else, so the session's first user message equals it EXACTLY. Matching
   *   on equality there removes the prefix hazard outright: "continue" can no longer
   *   match a session launched with "continue please".
   * - Kickoff launches append the template's finish-up instructions to the task
   *   details inside the same shell argument, so the prompt we know is a PREFIX of
   *   what codex received. Those we can only anchor.
   */
  whole: boolean;
}

/**
 * @param whole true when `prompt` is the entire text codex receives (the live-chat
 *   path), false when the command appends more to it (the kickoff path).
 */
export function promptKey(prompt: string, whole = false): PromptKey {
  return { len: prompt.length, hash: sha256(prompt), whole };
}

/**
 * Was this session launched with the prompt we recorded?
 *
 * `whole` → the first user message must equal it. `!whole` → it must BEGIN with it,
 * anchored at 0 and length-bounded, so a prompt that merely appears somewhere inside
 * a longer message is not a match. An anchored match still cannot rule out a prompt
 * that is a strict PREFIX of another task's — hence the uniqueness and
 * already-claimed checks in `findCodexSession`.
 */
function matchesPrompt(firstUserMessage: string, key: PromptKey): boolean {
  if (key.whole) {
    if (firstUserMessage.length !== key.len) return false;
  } else if (firstUserMessage.length < key.len) {
    return false;
  }
  return sha256(firstUserMessage.slice(0, key.len)) === key.hash;
}

export interface CodexSessionStoreOptions {
  /** Root for the marker files. Defaults to `~`; overridable in tests. */
  homeDir?: string;
  /**
   * Roots of codex's rollout trees. Defaults to `$CODEX_HOME/sessions` (or
   * `~/.codex/sessions`).
   *
   * A FUNCTION, not an array, and that matters. There is more than one root: a CONFINED
   * (widget/untrusted) coder runs with a per-agent HOME — `<dataDir>/coder-homes/<agentId>/.codex`
   * — bound at `~/.codex` inside its sandbox, so it writes its rollouts THERE, not into the
   * owner's home (see `services/coderHome.ts`). Those homes are created LAZILY, when an
   * agent's first confined terminal spawns. A snapshot taken when the subsystem boots would
   * miss every agent created afterwards: their sessions would sit in a root nobody scans,
   * resolve would return null, and each restart would start the ticket over — the exact bug
   * this module exists to fix, reintroduced through the back door. So the roots are
   * enumerated per resolve.
   */
  rolloutRoots?: () => string[];
  /** Injectable clock so tests don't have to sleep. */
  now?: () => number;
}

export class CodexSessionStore {
  private readonly homeDir: string;
  private readonly rolloutRoots: () => string[];
  private readonly now: () => number;

  constructor(opts: CodexSessionStoreOptions = {}) {
    this.homeDir = opts.homeDir ?? accountHome();
    this.rolloutRoots = opts.rolloutRoots ?? (() => [defaultRolloutRoot()]);
    this.now = opts.now ?? Date.now;
  }

  private markerPath(taskId: string): string | null {
    // The task id reaches us from a workflow ctx and is used as a FILE NAME —
    // anything that could escape the directory (`..`, a separator) is refused
    // outright rather than sanitised into a colliding name.
    if (!taskId || taskId.includes('/') || taskId.includes('\\') || taskId === '.' || taskId === '..') {
      return null;
    }
    return path.join(this.homeDir, CODEX_SESSIONS_DIR, taskId);
  }

  /**
   * Parse a marker, tolerating anything a past (or future) build may have left there.
   *
   * A PIN is self-sufficient: whatever shape the rest of the file is in — a field
   * since renamed, an older single-launch layout, a bare session id — the session id
   * IS the answer, and discarding it would silently abandon the task's conversation
   * and restart its work. Anything we cannot make sense of returns null (start fresh),
   * never a throw: this runs on the launch path of every coder job.
   */
  private readAt(markerPath: string): Marker | null {
    let raw: string;
    try { raw = fs.readFileSync(markerPath, 'utf8').trim(); } catch { return null; }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Not JSON — the very first marker format was a bare session id.
      return UUID_RE.test(raw) ? { launches: [], sessionId: raw } : null;
    }
    // `null`, `7`, `"x"`, `[…]` all parse as valid JSON. Only an object can be a marker.
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

    const m = parsed as Record<string, unknown>;
    const pinned = typeof m.sessionId === 'string' && UUID_RE.test(m.sessionId) ? m.sessionId : undefined;

    const launches: Launch[] = [];
    if (Array.isArray(m.launches)) {
      for (const raw of m.launches) {
        const l = raw as Record<string, unknown> | null;
        if (!l || typeof l !== 'object') continue;
        if (typeof l.at !== 'number' || typeof l.len !== 'number' || typeof l.hash !== 'string') continue;
        launches.push({
          at: l.at, len: l.len, hash: l.hash, whole: l.whole === true,
          ...(typeof l.cwd === 'string' ? { cwd: l.cwd } : {}),
        });
      }
    } else if (
      // The single-launch layout this replaced.
      typeof m.launchedAt === 'number' && typeof m.promptLen === 'number' && typeof m.promptHash === 'string'
    ) {
      launches.push({ at: m.launchedAt, len: m.promptLen, hash: m.promptHash, whole: m.promptWhole === true });
    }

    if (!pinned && launches.length === 0) return null;
    return pinned ? { launches, sessionId: pinned } : { launches };
  }

  private read(taskId: string): Marker | null {
    const marker = this.markerPath(taskId);
    return marker ? this.readAt(marker) : null;
  }

  /**
   * What every OTHER task has claimed: the sessions they own, and the prompts they
   * launched with. Both are needed to answer "is this session mine?" honestly — a
   * session already pinned to someone else is never ours, and a session whose first
   * user message matches a prompt at least as long as ours may well be theirs.
   */
  private rivals(exceptTaskId: string, cwd: string): { sessionIds: Set<string>; prompts: PromptKey[] } {
    const dir = path.join(this.homeDir, CODEX_SESSIONS_DIR);
    const sessionIds = new Set<string>();
    const prompts: PromptKey[] = [];
    let entries: string[];
    try { entries = fs.readdirSync(dir); } catch { return { sessionIds, prompts }; }
    for (const name of entries) {
      if (name === exceptTaskId) continue;
      const m = this.readAt(path.join(dir, name));
      if (!m) continue;
      // A session pinned to another task is never ours, wherever it ran.
      if (m.sessionId) sessionIds.add(m.sessionId);
      for (const l of m.launches) {
        if (l.len === 0) continue;
        // ...but a task only COMPETES with us for a session if it launched into the same
        // directory. Codex stamps the cwd into every session it records, so a task in
        // another worktree cannot own one of ours — and treating it as a rival would make
        // us refuse a match that was never in doubt.
        //
        // We drop a rival ONLY when it is PROVABLY elsewhere: its recorded path resolves,
        // and resolves to a different directory. A path we cannot resolve (no cwd recorded
        // by an older build; a worktree since deleted; a symlink that has gone) proves
        // nothing, so it keeps competing. Refusing a resume is the safe way to be wrong;
        // pinning a stranger's conversation is not. (In practice such a rival is harmless:
        // it only suppresses a match if its PROMPT also matches, i.e. it is the same
        // ticket text.)
        if (l.cwd !== undefined) {
          const rivalCwd = tryCanonicalCwd(l.cwd);
          if (rivalCwd !== null && rivalCwd !== cwd) continue;
        }
        prompts.push({ len: l.len, hash: l.hash, whole: l.whole });
      }
    }
    return { sessionIds, prompts };
  }

  /**
   * Record that codex is being launched FRESH for `taskId` with `prompt`, so the
   * session it is about to create can be recognised as this task's.
   *
   * MUST be called before the launch command reaches the PTY: the stamp has to precede
   * the timestamp codex writes into its session.
   *
   * APPENDS. A pinned marker is untouched (the task's session is known; a relaunch must
   * not disown it), but an unpinned one accumulates: every launch whose session we have
   * not identified stays a candidate. Replacing instead of appending would orphan a
   * session — the kickoff and live-chat paths launch with different prompts, either can
   * fire first, and either can die before codex writes its rollout, so whichever launch
   * we dropped would be the real one under some ordering.
   */
  noteLaunch(taskId: string, prompt: string, promptIsWholeMessage = false, cwd?: string): void {
    const marker = this.markerPath(taskId);
    if (!marker) return;
    const existing = this.readAt(marker);
    if (existing?.sessionId) return;

    const { len, hash } = promptKey(prompt, promptIsWholeMessage);
    const launch: Launch = {
      at: this.now(), len, hash, whole: promptIsWholeMessage,
      ...(cwd ? { cwd: canonicalCwd(cwd) } : {}),
    };
    // An identical prompt relaunched keeps its ORIGINAL stamp: the session we are
    // hunting for may have been created by the earlier one, and moving the window
    // forward would exclude it.
    const prior = existing?.launches ?? [];
    // An identical prompt already recorded is a NO-OP: the entry we have already matches
    // exactly what this launch will produce, and its earlier stamp is the more permissive
    // window. Re-appending it would shuffle it to the end of the list — and out of slot 0,
    // which is the one the cap protects.
    const already = prior.some(l => l.len === len && l.hash === hash && l.whole === launch.whole);
    const all = already ? prior : [...prior, launch];
    const launches = capLaunches(all);

    try {
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, JSON.stringify({ launches } satisfies Marker));
    } catch (err) {
      console.warn(`[codexSession] failed to record the launch of task ${taskId}:`, err);
    }
  }

  /**
   * Pin a session id to a task outright — for a launch that LEARNED the id
   * from codex itself (`codex app-server` answers `thread/start` with it), so
   * there is nothing to hunt for in the rollout tree. A pin is final: every
   * later resolve, from the PTY kickoff or the chat, answers this id.
   */
  pin(taskId: string, sessionId: string): boolean {
    const marker = this.markerPath(taskId);
    if (!marker || !UUID_RE.test(sessionId)) return false;
    try {
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, JSON.stringify({ launches: [], sessionId } satisfies Marker));
      return true;
    } catch (err) {
      console.warn(`[codexSession] failed to pin session ${sessionId} for task ${taskId}:`, err);
      return false;
    }
  }

  /**
   * Forget `sessionId` as `taskId`'s conversation — only if it still IS the pin,
   * so a later pin (a fresh thread) is never erased by a late report about an
   * older one. For a thread that holds nothing worth resuming: one minted by a
   * turn codex then refused for want of a sign-in.
   */
  unpin(taskId: string, sessionId: string): boolean {
    const marker = this.markerPath(taskId);
    if (!marker || this.readAt(marker)?.sessionId !== sessionId) return false;
    try {
      fs.unlinkSync(marker);
      return true;
    } catch (err) {
      console.warn(`[codexSession] failed to unpin session ${sessionId} for task ${taskId}:`, err);
      return false;
    }
  }

  /**
   * The codex session id to resume for `taskId`, or null to start fresh.
   *
   * - Pinned    → that id, always. Cheap, exact, and immune to whatever else has since
   *               run in the same checkout.
   * - Launched  → the one session in `cwd` that matches ONE of this task's launches and
   *               is not better explained by another task. Pinned on first sight so it
   *               can never drift afterwards.
   * - Otherwise → null. No marker, no match, an ambiguous match, or nothing to match on:
   *               start fresh rather than guess.
   */
  resolve(taskId: string, cwd: string | undefined): string | null {
    const marker = this.read(taskId);
    if (!marker) return null;
    if (marker.sessionId) return marker.sessionId;
    if (!cwd || marker.launches.length === 0) return null;

    const canonical = canonicalCwd(cwd);
    const { sessionIds, prompts } = this.rivals(taskId, canonical);
    for (const launch of marker.launches) {
      // Launched with nothing we can recognise (a command that does not pass the task
      // through). There is no honest way to tell this task's session from anyone else's
      // in the same directory, so don't try.
      if (launch.len === 0) continue;

      const found = findCodexSession({
        rolloutRoots: this.rolloutRoots(),   // enumerated NOW — coder homes appear lazily
        cwd: canonical,
        sinceMs: launch.at - LAUNCH_SKEW_MS,
        prompt: { len: launch.len, hash: launch.hash, whole: launch.whole },
        excludeSessionIds: sessionIds,
        competingPrompts: prompts,
      });
      if (!found) continue;

      const markerPath = this.markerPath(taskId)!;
      try {
        fs.writeFileSync(markerPath, JSON.stringify({ launches: [], sessionId: found } satisfies Marker));
      } catch (err) {
        // A failed pin is not fatal — we still resume the right session THIS time, and
        // re-derive it next time.
        console.warn(`[codexSession] failed to pin session ${found} for task ${taskId}:`, err);
      }
      return found;
    }
    return null;
  }
}

/**
 * The account's real home for locating codex state — repairs a broken ambient
 * HOME. The workspace server process can inherit `HOME=/` (the image symlinks
 * /root → the persistent /app/data/home; whether the running process ends up
 * with HOME=/ or /root has been observed to vary across boots). Under HOME=/,
 * `os.homedir()` returns `/`, so the marker dir (`/.codex-sessions`) and the
 * rollout scan root (`/.codex/sessions`) point at directories codex never
 * wrote — the resolver finds nothing and codex restarts fresh on every graph
 * rerun. `os.userInfo().homedir` reads the passwd db (ignores the bad HOME env),
 * yielding the real `/root` where the interactive codex PTY actually wrote its
 * sessions. Mirrors headlessCoder.subscriptionEnv's HOME repair.
 */
export function accountHome(): string {
  const h = process.env.HOME;
  if (h && h !== '/') return h;
  try { return os.userInfo().homedir; } catch { return '/root'; }
}

/**
 * The owner's rollout tree. Honours `$CODEX_HOME` — codex writes wherever that points, so a
 * resolver that hardcodes `~/.codex` would scan a directory codex never touches and every
 * restart would start fresh. Uses the repaired account home (see `accountHome`).
 */
export function defaultRolloutRoot(): string {
  return path.join(process.env.CODEX_HOME || path.join(accountHome(), '.codex'), 'sessions');
}

export interface FindCodexSessionArgs {
  cwd: string;
  /** Every rollout tree to scan — the owner's home AND each confined agent's coder-home. */
  rolloutRoots?: string[];
  /** Ignore sessions that codex stamped before this instant. */
  sinceMs?: number;
  /** The launch-prompt fingerprint the session must carry. */
  prompt: PromptKey;
  /** Sessions already pinned to another task — never ours, whatever they look like. */
  excludeSessionIds?: ReadonlySet<string>;
  /**
   * The prompts OTHER tasks launched with.
   *
   * This is what finally kills the strict-prefix hazard. When our prompt is a prefix
   * of another task's ("Fix login" ⊂ "Fix login redirect loop"), that task's session
   * also begins with ours, and uniqueness alone does not save us — their session may
   * be the only one on disk yet, because ours has not booted.
   *
   * But we KNOW what they launched with: their markers say so. A session whose first
   * user message matches a LONGER prompt than ours is theirs, and we step aside.
   * Their claim is strictly stronger than ours on the same bytes.
   */
  competingPrompts?: readonly PromptKey[];
}

/**
 * The codex session in `cwd` launched with `prompt` at/after `sinceMs` — or null if
 * that cannot be answered with certainty.
 *
 * A session qualifies when its first user message BEGINS with exactly the prompt
 * (anchored, length-bounded, compared by hash). If more than one qualifies, the
 * prompt is a strict prefix of another task's and there is no honest way to pick:
 * we return null and the coder starts fresh. A wrong resume corrupts two tasks; a
 * missed one costs history.
 *
 * Sessions already pinned to another task are excluded outright.
 *
 * Bounded to the 300 most recent rollouts so a workspace with a huge history cannot
 * stall a launch, and matches the canonicalised cwd (worktree paths are symlinks,
 * e.g. /root/sessions/… → /app/data/home/sessions/…). Returns null on any error —
 * the caller then starts fresh, which is always the safe outcome.
 */
export function findCodexSession(args: FindCodexSessionArgs): string | null {
  const { cwd, sinceMs, prompt, excludeSessionIds } = args;
  const roots = args.rolloutRoots?.length ? args.rolloutRoots : [defaultRolloutRoot()];
  if (prompt.len === 0) return null;

  // A rival prompt at least as long as ours can explain the same session at least as
  // well: LONGER means their claim on those bytes is strictly stronger (ours is a
  // prefix of theirs), and EQUAL-and-matching means the two are indistinguishable —
  // two copies of one ticket. Either way the session is not demonstrably ours, and we
  // refuse. A SHORTER rival cannot out-claim us: our prompt contains theirs, so the
  // session that carries all of ours is ours.
  const rivals = (args.competingPrompts ?? []).filter(k => k.len >= prompt.len);

  const target = canonicalCwd(cwd);

  const rollouts: Array<{ path: string; mtime: number }> = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { rollouts.push({ path: full, mtime: fs.statSync(full).mtimeMs }); } catch { /* skip */ }
      }
    }
  };
  for (const root of roots) walk(root);
  rollouts.sort((a, b) => b.mtime - a.mtime);

  const matches = new Set<string>();
  for (const f of rollouts.slice(0, 300)) {
    const meta = readSessionMeta(f.path);
    if (!meta) continue;
    if (meta.cwd !== target && meta.cwd !== cwd) continue;
    if (excludeSessionIds?.has(meta.id)) continue;
    if (sinceMs !== undefined) {
      const started = meta.startedAt ?? f.mtime;
      if (!Number.isFinite(started) || started < sinceMs) continue;
    }
    const firstUserMessage = readFirstUserMessage(f.path);
    if (!firstUserMessage || !matchesPrompt(firstUserMessage, prompt)) continue;
    // Someone else launched with a longer prompt that this session ALSO begins with:
    // it is theirs. (Ours is a strict prefix of theirs — "Fix login" vs "Fix login
    // redirect loop" — so the bytes match us too, but they match more of them.)
    if (rivals.some(rival => matchesPrompt(firstUserMessage, rival))) continue;

    matches.add(meta.id);
    if (matches.size > 1) return null; // ambiguous — refuse
  }
  return matches.size === 1 ? [...matches][0]! : null;
}

interface SessionMeta { id: string; cwd: string; startedAt: number | null }

/** Parse the rollout's `session_meta` (line 0). Null if it isn't one we can trust. */
function readSessionMeta(file: string): SessionMeta | null {
  const head = readFirstLine(file);
  if (!head) return null;
  try {
    const raw = JSON.parse(head) as {
      id?: string; cwd?: string; timestamp?: string;
      payload?: { id?: string; cwd?: string; timestamp?: string };
    };
    const p = raw.payload ?? raw;
    if (!p?.id || !p?.cwd) return null;
    // The id is interpolated into a shell command by the caller; never return
    // anything that isn't a canonical UUID (it comes from an on-disk file, so
    // treat it as untrusted — a crafted `id` must not inject).
    if (!UUID_RE.test(p.id)) return null;
    const parsedAt = p.timestamp ? Date.parse(p.timestamp) : NaN;
    return { id: p.id, cwd: p.cwd, startedAt: Number.isFinite(parsedAt) ? parsedAt : null };
  } catch {
    return null;
  }
}

/**
 * The text of the first REAL user message in a rollout — i.e. the prompt codex
 * was launched with. Codex injects its own `<environment_context>` block as a
 * user message first, so that one is skipped. Bounded scan: the prompt is within
 * the first handful of lines, and a rollout grows without limit as the session runs.
 */
export function readFirstUserMessage(file: string): string | null {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split('\n', MAX_ROLLOUT_LINES);
  for (const line of lines) {
    if (!line) continue;
    let entry: {
      type?: string;
      payload?: { type?: string; role?: string; content?: Array<{ type?: string; text?: string }> };
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const p = entry.payload;
    if (entry.type !== 'response_item' || p?.type !== 'message' || p.role !== 'user') continue;
    const text = (p.content ?? [])
      .filter(c => c?.type === 'input_text' && typeof c.text === 'string')
      .map(c => c.text!)
      .join('\n');
    if (!text || text.startsWith(ENV_CONTEXT_PREFIX)) continue;
    return text;
  }
  return null;
}

/**
 * Read the first newline-delimited line of a file. The codex `session_meta`
 * line can exceed 8KB (it carries environment + instructions), so a fixed-size
 * read truncates the JSON. Reads in 64KB chunks until the first '\n' (capped at
 * 2MB so a pathological file can't stall), accumulating raw bytes so a
 * multi-byte char split across a chunk boundary survives.
 */
export function readFirstLine(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(65536);
    let total = 0;
    while (total < 2_000_000) {
      const n = fs.readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) { chunks.push(Buffer.from(slice.subarray(0, nl))); break; }
      chunks.push(Buffer.from(slice));
      total += n;
    }
    return chunks.length ? Buffer.concat(chunks).toString('utf8') : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}
