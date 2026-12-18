/**
 * reviewedFiles — per-file "I have read this" sign-off, persisted, and bound to
 * the content that was read.
 *
 * A sixty-file pull request is not reviewed in one sitting, so the reviewer has
 * to be able to leave and come back. The property that makes the checkmark worth
 * anything is that it cannot outlive the code it was given for: if a file
 * changes after you signed it off, it must come back unreviewed.
 *
 * We bind to a hash of the file's own diff content, NOT to the diff's `sha`.
 * Two reasons, one fatal:
 *
 *  - The cloud API returns `sha: String(pull_number)` for a pull-request diff
 *    (`GitHubAppService.getPullRequestDiff`) — a constant for the life of the
 *    PR. Keying on it would mean sign-off NEVER resets on a force-push, which
 *    is exactly the case this exists to catch.
 *  - Even a real head SHA is the wrong granularity: it moves when any file in
 *    the PR changes, throwing away sign-off on the fifty-nine files that
 *    didn't. Per-file content is the honest question — "is this still the code
 *    I read?" — and is what GitHub's own "viewed" checkbox tracks.
 *
 * Storage is best-effort. Private-mode / quota / disabled-storage failures
 * degrade to "no persistence" — never to a thrown error in a review surface.
 */
import type { DiffFile } from '../diff/parsePatch';
import { treePath } from '../diff/fileTreeModel';

const KEY_PREFIX = 'runhq:review-editor:v2:';

/** What we persist: path → the content revision it was signed off at. */
interface StoredRecord {
  files: Record<string, string>;
}

/**
 * The storage key for a review. `reviewKey` is the diff's stable identity
 * (`pr:312`, `commit:<sha>`) — the same key the diff itself is loaded under.
 */
export function storageKey(reviewKey: string): string {
  return `${KEY_PREFIX}${reviewKey}`;
}

/** FNV-1a, seeded twice and concatenated for a 64-bit result. */
function hash64(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x85ebca6b) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/**
 * A stable fingerprint of everything a reviewer actually reads in one file:
 * where it lives, what happened to it, git's blob ids for it, and every line of
 * every hunk.
 *
 * Returns **null** when the file's content cannot be fingerprinted at all — a
 * binary whose patch carries no `index` line, which is what GitHub's
 * pull-request `files` API produces. Such a file has no content signal
 * whatsoever: two completely different versions of `rates.bin` would otherwise
 * hash identically, so a checkmark given before a force-push would survive it,
 * claiming a review of bytes nobody ever saw. Sign-off on those is deliberately
 * not persisted (see {@link setReviewed}) rather than persisted wrongly.
 *
 * A mode-only change (100644 → 100755) is fingerprinted from `modeChange`: git
 * emits it as two header lines with NO index line and NO hunks, so nothing else
 * in the file would distinguish it from no change at all.
 */
export function fileRevision(file: DiffFile): string | null {
  const hasContentSignal =
    file.index !== null || file.modeChange !== null || file.hunks.length > 0;
  if (!hasContentSignal) return null;
  const parts: string[] = [
    file.status,
    file.oldPath,
    file.newPath,
    file.isBinary ? 'bin' : 'txt',
    file.index ?? '',
    file.modeChange ?? '',
  ];
  for (const hunk of file.hunks) {
    parts.push(hunk.header);
    for (const line of hunk.lines) parts.push(`${line.type}${line.content}`);
  }
  return hash64(parts.join(' '));
}

/**
 * path -> content revision, for every file in a diff whose content CAN be
 * fingerprinted. Files that can't are simply absent, so nothing downstream has
 * to carry a null through.
 */
export function fileRevisions(files: DiffFile[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of files) {
    const revision = fileRevision(file);
    if (revision !== null) out.set(treePath(file), revision);
  }
  return out;
}

function storage(): Storage | null {
  try {
    // Accessing localStorage itself throws in some locked-down browsers.
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is StoredRecord {
  if (typeof value !== 'object' || value === null) return false;
  const files = (value as Partial<StoredRecord>).files;
  if (typeof files !== 'object' || files === null || Array.isArray(files)) return false;
  return Object.values(files).every((v) => typeof v === 'string');
}

function readRecord(reviewKey: string): StoredRecord | null {
  const store = storage();
  if (!store) return null;
  try {
    const raw = store.getItem(storageKey(reviewKey));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    // Unreadable or corrupt — treat as nothing stored.
    return null;
  }
}

/**
 * Subscribe to sign-off changes made by OTHER tabs on the same review.
 *
 * The per-path merge in {@link setReviewed} stops one tab's write from
 * discarding another's, but a tab that never re-reads still shows a stale set
 * for as long as it stays open — and would keep writing from it. The browser's
 * `storage` event fires in every OTHER tab on a change, so this keeps them
 * converged. Returns an unsubscribe function.
 *
 * This does not make the read-modify-write atomic: two tabs writing in the same
 * instant can still interleave and lose one add. localStorage offers no
 * compare-and-swap, and the surviving window is a few microseconds inside one
 * synchronous function.
 */
export function subscribeReviewed(reviewKey: string, onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const key = storageKey(reviewKey);
  const handler = (e: StorageEvent) => {
    // `key === null` is a clear(); otherwise only our own record matters.
    if (e.key === null || e.key === key) onChange();
  };
  window.addEventListener('storage', handler);
  return () => window.removeEventListener('storage', handler);
}

/**
 * The files signed off for `reviewKey` that STILL hold the content they were
 * signed off at. A file whose content moved is simply absent from the result —
 * it is unreviewed again, because what the reviewer approved is not what is on
 * screen.
 */
export function loadReviewed(reviewKey: string, revisions: Map<string, string>): Set<string> {
  const record = readRecord(reviewKey);
  if (!record) return new Set();
  const live = new Set<string>();
  for (const [path, revision] of revisions) {
    if (record.files[path] === revision) live.add(path);
  }
  return live;
}

/**
 * Record ONE file as signed off (or not), merging into whatever is stored.
 *
 * A per-path delta rather than "write the whole set" on purpose. Writing the
 * set meant two tabs open on the same pull request clobbered each other: tab B,
 * holding React state from before tab A ticked `a.ts`, would write its own set
 * and drop A's tick — or, worse, write back a tick that another tab had
 * deliberately REMOVED, leaving a checkmark the reviewer had taken off. Reading
 * storage at write time makes concurrent tabs merge instead.
 *
 * `revision` is the content fingerprint being signed off at; pass null for a
 * file whose content can't be fingerprinted (see {@link fileRevision}) and the
 * sign-off is kept in memory only, never persisted, so it can never outlive
 * content nobody could verify.
 *
 * Returns whether the sign-off was actually persisted. False means "this tick
 * will not survive a reload" — because storage is unavailable, OR because the
 * content could not be fingerprinted — and the caller is expected to say so.
 */
export function setReviewed(
  reviewKey: string,
  path: string,
  revision: string | null,
  reviewed: boolean,
): boolean {
  const store = storage();
  if (!store) return false;
  // Unfingerprintable content is never persisted — and we say so, by reporting
  // this as NOT saved. Returning true here would have told the reviewer their
  // sign-off was durable while the tick silently vanished on the next reload.
  if (reviewed && revision === null) return false;
  // Re-read at write time: this is what makes concurrent tabs merge.
  const files = { ...(readRecord(reviewKey)?.files ?? {}) };
  if (reviewed) {
    files[path] = revision!;
  } else {
    delete files[path];
  }
  try {
    if (Object.keys(files).length === 0) {
      store.removeItem(storageKey(reviewKey));
      return true;
    }
    store.setItem(storageKey(reviewKey), JSON.stringify({ files } satisfies StoredRecord));
    return true;
  } catch {
    return false;
  }
}
