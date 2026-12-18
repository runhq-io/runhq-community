/**
 * The "what would you like to build?" prompt, carried across the gap between
 * where it is typed and where it can actually run.
 *
 * A first-time user types their idea before they own a machine. Between that
 * moment and the first line of code there is a Stripe round trip (a full
 * page navigation away from the app and back) and then a Fly machine boot the
 * user watches for a minute or more. The prompt has to survive both, or the
 * onboarding asks the same question twice.
 *
 * Two slots, deliberately different storage:
 *
 *  - the DRAFT (`sessionStorage`) is what the user typed before any workspace
 *    existed. Tab-scoped for the same reason `pendingFreeSpawn` is: a second
 *    tab on the same machine must not inherit an idea typed in the first.
 *  - the PENDING BUILD (`localStorage`, keyed by workspace id) is a committed
 *    instruction for one specific workspace, and has to outlive the reloads a
 *    booting workspace goes through. It is cleared the moment the job exists.
 *
 * Both are self-describing records with an explicit version so a shape change
 * discards old entries instead of half-reading them, and both are stamped with
 * the id of the user who typed them. That stamp is load-bearing: neither store
 * is cleared by logout, so without it an idea abandoned at the checkout step by
 * one account would be silently promoted into the next workspace created in that
 * browser — including one belonging to somebody else who signed in afterwards.
 */
import type { CoderLaunchMode } from '@runhq/server-protocol';
import { isBuildCoderId, type BuildCoderId } from './coders';

const DRAFT_KEY = 'runhq:buildDraft';
const PENDING_PREFIX = 'runhq:pendingBuild:';
const VERSION = 1;

/**
 * How long a pending build stays actionable. A workspace that never came up,
 * or a person who closed the tab and came back next week, must not have a
 * coding agent start running on an idea they've forgotten about.
 */
export const PENDING_BUILD_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Upper bounds on the two free-text fields. The composer already caps what a
 * person can type; these bound what a HAND-EDITED or corrupt storage record can
 * carry into project creation — an over-long name would be truncated by the
 * folder slugifier back onto an existing project's directory.
 */
const MAX_PROMPT_CHARS = 8_000;
const MAX_PROJECT_NAME_CHARS = 60;

export interface BuildIntent {
  /** Verbatim, as the user typed it — this is what the coding agent is given. */
  prompt: string;
  /** Project name, derived from the prompt unless the user overrode it. */
  projectName: string;
  coder: BuildCoderId;
  /**
   * Where the coder runs — the person's creation-time choice for a Claude
   * Code build. Absent for Codex (no chat backend) and for intents stored
   * before the choice existed; the server then falls back to the person's
   * stored preference.
   */
}

interface StoredIntent extends BuildIntent {
  v: number;
  createdAt: number;
  /** Who typed it. A record belongs to exactly one account. */
  userId: string;
}

function parse(raw: string | null, userId: string, maxAgeMs: number | null): BuildIntent | null {
  if (!raw) return null;
  let parsed: StoredIntent;
  try {
    parsed = JSON.parse(raw) as StoredIntent;
  } catch {
    return null;
  }
  if (!parsed || parsed.v !== VERSION) return null;
  // A record with no owner, or another account's owner, is not ours to run.
  if (typeof parsed.userId !== 'string' || !parsed.userId || parsed.userId !== userId) return null;
  if (typeof parsed.prompt !== 'string' || !parsed.prompt.trim()) return null;
  if (parsed.prompt.length > MAX_PROMPT_CHARS) return null;
  if (typeof parsed.projectName !== 'string' || !parsed.projectName.trim()) return null;
  if (parsed.projectName.length > MAX_PROJECT_NAME_CHARS) return null;
  if (!isBuildCoderId(parsed.coder)) return null;
  if (maxAgeMs !== null) {
    if (typeof parsed.createdAt !== 'number' || !Number.isFinite(parsed.createdAt)) return null;
    if (Date.now() - parsed.createdAt > maxAgeMs) return null;
  }
  // A launch mode that is not one we know is dropped, not the whole record:
  // the prompt is the thing worth keeping, and the server has a fallback.
  return {
    prompt: parsed.prompt,
    projectName: parsed.projectName,
    coder: parsed.coder,
  };
}

function serialize(intent: BuildIntent, userId: string): string {
  const record: StoredIntent = { ...intent, v: VERSION, createdAt: Date.now(), userId };
  return JSON.stringify(record);
}

// --- Draft: typed before a workspace exists ---------------------------------

export function stashBuildDraft(intent: BuildIntent, userId: string): void {
  try {
    sessionStorage.setItem(DRAFT_KEY, serialize(intent, userId));
  } catch {
    // Storage unavailable. The caller's in-memory state still drives this
    // navigation; only a Stripe round trip would lose the prompt.
  }
}

/** The draft, if this user left one. Drafts have no TTL — the tab is the scope. */
export function readBuildDraft(userId: string): BuildIntent | null {
  try {
    return parse(sessionStorage.getItem(DRAFT_KEY), userId, null);
  } catch {
    return null;
  }
}

export function clearBuildDraft(): void {
  try {
    sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}

// --- Pending build: committed to one workspace ------------------------------

/**
 * Returns whether the record is actually READABLE afterwards. `setItem` throws
 * on a full or disabled store, but a caller that is about to discard its only
 * other copy needs more than "did not throw" — so the write is confirmed by
 * reading it back.
 */
export function stashPendingBuild(serverId: string, intent: BuildIntent, userId: string): boolean {
  try {
    localStorage.setItem(PENDING_PREFIX + serverId, serialize(intent, userId));
    return readPendingBuild(serverId, userId) !== null;
  } catch {
    return false;
  }
}

export function readPendingBuild(serverId: string, userId: string): BuildIntent | null {
  try {
    const intent = parse(localStorage.getItem(PENDING_PREFIX + serverId), userId, PENDING_BUILD_TTL_MS);
    // An expired or malformed entry is dropped on read so it can't keep
    // failing validation on every future visit to this workspace. A record
    // belonging to ANOTHER account is left alone — it is not ours to delete,
    // and that account may still be coming back for it in its own session.
    if (!intent && ownsStoredRecord(PENDING_PREFIX + serverId, userId)) {
      localStorage.removeItem(PENDING_PREFIX + serverId);
    }
    return intent;
  } catch {
    return null;
  }
}

/** True when a stored record exists AND names `userId` as its owner. */
function ownsStoredRecord(key: string, userId: string): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { userId?: unknown };
    // An unowned (pre-stamp or corrupt) record is safe to drop: nothing can
    // ever read it again.
    return typeof parsed?.userId !== 'string' || parsed.userId === userId;
  } catch {
    return true; // Unparseable — dropping it is the only useful action.
  }
}

export function clearPendingBuild(serverId: string): void {
  try {
    localStorage.removeItem(PENDING_PREFIX + serverId);
  } catch {
    // Nothing to clear if storage is unavailable.
  }
}

/**
 * Hand the draft over to a workspace that now exists. Moving (rather than
 * copying) is what makes the handoff single-shot: whichever tab claims the
 * draft is the one that runs the build.
 *
 * The draft is cleared only once the durable write is CONFIRMED. Clearing first
 * meant a full or disabled localStorage destroyed the prompt outright at the
 * exact moment the workspace it belonged to came into existence.
 */
export function promoteDraftToPendingBuild(serverId: string, userId: string): BuildIntent | null {
  const draft = readBuildDraft(userId);
  if (!draft) return null;
  if (!stashPendingBuild(serverId, draft, userId)) return null;
  clearBuildDraft();
  return draft;
}
