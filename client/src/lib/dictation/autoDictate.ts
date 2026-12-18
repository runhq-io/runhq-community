import { useSyncExternalStore } from 'react';

/**
 * Whether the New job dialog starts dictating the moment it opens, so the
 * person can speak the brief without pressing the mic first. Off unless
 * turned on (Settings › Voice).
 *
 * Kept on this device (localStorage), like the chosen microphone
 * (./microphone): whether a device should open its microphone by itself is a
 * question about that device — a desk machine with a headset, not a phone in
 * a meeting — not about the account.
 */

const STORAGE_KEY = 'runhq.dictation.newJob';
/** Fired on `window` when the choice changes in this tab; `storage` covers other tabs. */
const CHANGED = 'runhq:dictation-new-job';

export function dictateOnNewJob(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setDictateOnNewJob(on: boolean): void {
  try {
    if (on) localStorage.setItem(STORAGE_KEY, '1');
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage refused (private mode): the choice holds for no one.
  }
  window.dispatchEvent(new Event(CHANGED));
}

function subscribe(listener: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY || e.key === null) listener();
  };
  window.addEventListener(CHANGED, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** The current choice, re-rendering when it changes here or in another tab. */
export function useDictateOnNewJob(): boolean {
  return useSyncExternalStore(subscribe, dictateOnNewJob, () => false);
}
