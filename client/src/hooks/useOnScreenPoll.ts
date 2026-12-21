import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useIsForegroundView } from '@/desktop/serverViews';

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}

/**
 * Whether this copy of the app is on screen: its tab is visible, and — in
 * RunHQ desktop, which keeps a loaded copy of the app per recently visited
 * server (apps/desktop src/main/serverViews.ts) — it is the copy the window
 * shows. A copy in the background keeps its page "visible" to the browser,
 * so the document's visibility alone cannot tell.
 */
export function useIsOnScreen(): boolean {
  const foreground = useIsForegroundView();
  const visible = useSyncExternalStore(subscribeVisibility, () => document.visibilityState === 'visible', () => true);
  return foreground && visible;
}

/**
 * Run `load` now and every `intervalMs` while this copy of the app is on
 * screen ({@link useIsOnScreen}) and `enabled`; nothing while it is not, and a
 * fresh `load` the moment it comes back (or its window is focused again). One load at a time: a tick that finds
 * the last one still running is skipped.
 *
 * Every open copy polling for a person who looks at one of them multiplied
 * the API's load by the copies: RunHQ desktop keeps up to six, and each polled
 * the server rail, the Dashboard and the Ship overview around the clock (prod,
 * 2026-12-20/21: ~1,000 server-list reads an hour for one person).
 */
export function useOnScreenPoll(load: () => Promise<void>, intervalMs: number, enabled = true): void {
  const onScreen = useIsOnScreen();
  const latest = useRef(load);
  latest.current = load;

  useEffect(() => {
    if (!enabled || !onScreen) return;
    let inFlight = false;
    const run = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        await latest.current();
      } catch (err) {
        // A caller that keeps its last answer on failure handles its own errors; this only keeps one from escaping.
        console.warn('[useOnScreenPoll] load failed:', err);
      } finally {
        inFlight = false;
      }
    };
    void run();
    const timer = window.setInterval(() => void run(), intervalMs);
    // Coming back to the window is coming back to what it shows.
    const onFocus = () => void run();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, onScreen, intervalMs]);
}
