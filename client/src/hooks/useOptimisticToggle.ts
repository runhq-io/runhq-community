import { useState, useCallback, useRef, useEffect } from 'react';

/**
 * Drives an instant-save on/off control (toggle switch or checkbox) whose
 * backing state lives on the server. The control reflects the click immediately
 * (`on`) and rolls back to the server-confirmed value if the write fails, so it
 * never shows its old position while the API round-trip + reload is in flight.
 *
 * `enabled` is the last server-confirmed value; `onToggle(next)` performs the
 * write. Returns the value to render (`on`), whether a write is in flight
 * (`busy`), and a `toggle` handler.
 *
 * Robustness guarantees:
 * - **Stable identity.** `toggle` has an empty dependency list; all inputs
 *   (`enabled`, `onToggle`, `onError`, `fallbackMessage`) are read through refs
 *   at call time. It never re-creates across renders, so memoized children that
 *   receive it never see a stale closure, and callers need not wrap their
 *   callbacks in `useCallback`.
 * - **Re-entrancy guard.** A write already in flight makes `toggle` a no-op, so
 *   a rapid double-click — or a programmatic re-call that bypasses the control's
 *   `disabled` state — can't clobber `pending` or let one write's completion
 *   clear `busy` out from under another.
 * - **No stuck state.** The optimistic override is always cleared when `onToggle`
 *   resolves. Per the caller contract, a successful `onToggle` resolves only
 *   AFTER the authoritative value is refreshed (e.g. `setX(v).then(reload)`), so
 *   `on` falls through to the confirmed `enabled` (no flicker); a failed one
 *   rolls back to the unchanged `enabled`.
 *
 * `fallbackMessage` is surfaced via `onError` only when the thrown value is not
 * an `Error` (so it carries no `.message`); callers pass a context-specific
 * string here.
 */
export function useOptimisticToggle(
  enabled: boolean,
  onToggle: (next: boolean) => Promise<unknown>,
  onError?: (message: string) => void,
  fallbackMessage = 'Failed to update setting',
) {
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<boolean | null>(null);
  const on = pending ?? enabled;

  // Latest values via refs so `toggle` is a stable, dependency-free callback
  // that always reads current props at call time.
  const enabledRef = useRef(enabled);
  const onToggleRef = useRef(onToggle);
  const onErrorRef = useRef(onError);
  const fallbackRef = useRef(fallbackMessage);
  useEffect(() => {
    enabledRef.current = enabled;
    onToggleRef.current = onToggle;
    onErrorRef.current = onError;
    fallbackRef.current = fallbackMessage;
  });

  // A ref (not `busy` state) is the re-entrancy gate: it flips synchronously so
  // a second call in the same tick — before React re-renders with busy=true —
  // is still rejected.
  const inFlight = useRef(false);

  const toggle = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    // The guard guarantees no write is in flight, so `pending` is null here and
    // the next value is simply the negation of the confirmed one.
    const next = !enabledRef.current;
    setBusy(true);
    setPending(next);
    try {
      await onToggleRef.current(next);
    } catch (err) {
      onErrorRef.current?.(err instanceof Error ? err.message : fallbackRef.current);
    } finally {
      inFlight.current = false;
      setBusy(false);
      setPending(null);
    }
  }, []);

  return { on, busy, toggle };
}
