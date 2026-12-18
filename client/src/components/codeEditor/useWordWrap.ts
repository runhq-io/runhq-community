import { useCallback, useState } from 'react';

/** localStorage key holding the editor's word-wrap preference ('true' | 'false'). */
export const WORD_WRAP_STORAGE_KEY = 'runhq.editor.wordWrap';

function readStoredWrap(): boolean {
  try {
    return localStorage.getItem(WORD_WRAP_STORAGE_KEY) === 'true';
  } catch {
    // localStorage can be unavailable (privacy mode, SSR) — fall back to off.
    return false;
  }
}

function writeStoredWrap(value: boolean): void {
  try {
    localStorage.setItem(WORD_WRAP_STORAGE_KEY, value ? 'true' : 'false');
  } catch {
    // Persisting is best-effort; ignore storage failures.
  }
}

/**
 * Editor word-wrap preference, persisted across files and sessions.
 * Returns `[enabled, toggle]`.
 */
export function useWordWrap(): [boolean, () => void] {
  const [wrap, setWrap] = useState<boolean>(readStoredWrap);
  const toggle = useCallback(() => {
    setWrap((prev) => {
      const next = !prev;
      writeStoredWrap(next);
      return next;
    });
  }, []);
  return [wrap, toggle];
}
