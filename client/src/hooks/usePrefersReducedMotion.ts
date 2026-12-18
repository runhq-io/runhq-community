import { useEffect, useState } from 'react';

/**
 * Reactive subscription to `(prefers-reduced-motion: reduce)`. Used by node
 * components to swap pulse / scale animations for static state badges, and
 * by the edge component to skip the marching-ants animation. The hook is
 * cheap (one `matchMedia` listener per component, but React will dedupe
 * across the same window). Defaults to `false` during SSR / non-DOM
 * environments to match the spec's "static, no movement" fallback path.
 */
export function usePrefersReducedMotion(): boolean {
  const [prefers, setPrefers] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handler = (e: MediaQueryListEvent) => setPrefers(e.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);

  return prefers;
}
