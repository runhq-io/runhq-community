import { useEffect, useState } from 'react';
import { Loader2, WifiOff, RefreshCw } from 'lucide-react';
import { useAuthStore } from '@runhq/ui';
import { EntryPage, EntryStatus, ENTRY_SECONDARY } from '../pages/entryChrome';

/**
 * Shown when we hold a valid token but couldn't reach the server to verify it
 * (network error, timeout, or 5xx). This is a connection problem, not a logout
 * — so we tell the user "Can't connect" instead of bouncing them to a login
 * page that can't work while the network is down.
 *
 * Recovers automatically: re-checks auth when the OS reports the network is
 * back ('online'), when the window regains focus, and on a periodic backoff.
 * As soon as checkAuth succeeds, the store flips to authenticated and
 * ProtectedRoute renders the real app — this screen unmounts on its own.
 */
export function ConnectionErrorScreen() {
  const checkAuth = useAuthStore((s) => s.checkAuth);
  const [retrying, setRetrying] = useState(false);

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await checkAuth();
    } finally {
      setRetrying(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      // Don't pile up overlapping checks; checkAuth's own state guards the rest.
      if (!useAuthStore.getState().connectionError) return;
      void useAuthStore.getState().checkAuth();
    };

    const onOnline = () => tick();
    const onFocus = () => tick();
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);
    // Periodic retry so the app recovers on its own once connectivity returns,
    // even without an explicit 'online'/'focus' event (e.g. flaky Wi-Fi).
    const interval = window.setInterval(tick, 5000);

    return () => {
      cancelled = true;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
      window.clearInterval(interval);
    };
  }, []);

  return (
    <EntryPage>
      <EntryStatus
        icon={WifiOff}
        title={<>Can&apos;t connect to RunHQ</>}
        actions={
          <button onClick={retry} disabled={retrying} className={`${ENTRY_SECONDARY} min-w-[9rem]`}>
            {retrying ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Reconnecting…
              </>
            ) : (
              <>
                <RefreshCw className="h-4 w-4" />
                Try again
              </>
            )}
          </button>
        }
      >
        You&apos;re still signed in. We&apos;ll reconnect as soon as the network is back.
      </EntryStatus>
    </EntryPage>
  );
}
