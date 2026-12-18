import { useEffect, useState } from 'react';

/**
 * A minute resolution of `Date.now()`, for labels that count elapsed time.
 *
 * Both "Started 5m ago" and the queued chip's "Queued for 5m" have to stay
 * truthful while nothing else on the screen changes, and neither renders
 * anything finer than a minute — so a faster tick would repaint without ever
 * changing a character. Callers should keep the subscriber a leaf component, so
 * the tick repaints only the label.
 */
const TICK_MS = 60_000;

export function useMinuteTick(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(id);
  }, []);
  return now;
}
