/**
 * viewMode — which review surface `DiffDetail` shows: the GitHub-style unified
 * diff, or the VS Code-style review editor.
 *
 * Persisted, because it is a working-style preference rather than a per-diff
 * one: a reviewer who works in the editor wants the editor on the next pull
 * request too, without re-choosing every time.
 *
 * The default is `diff` on purpose. It keeps the existing surface for everyone
 * who hasn't asked for the other one, and — because the editor is a lazily
 * imported chunk — it means that chunk is never fetched until someone opts in.
 */

export type DiffViewMode = 'diff' | 'editor';

const STORAGE_KEY = 'runhq:diff-view-mode';

export function loadViewMode(): DiffViewMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'editor' ? 'editor' : 'diff';
  } catch {
    // Storage unavailable (private mode / disabled): fall back to the default.
    return 'diff';
  }
}

export function saveViewMode(mode: DiffViewMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // A remembered preference is nice to have; the current session still
    // honours the choice from component state.
  }
}
