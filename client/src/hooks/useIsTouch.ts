import { useState, useEffect } from 'react';
import { useIsMobile } from './useIsMobile';

const COARSE_POINTER = '(pointer: coarse)';

function coarseMatches(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(COARSE_POINTER).matches
  );
}

/**
 * True when the device is touch-capable: a coarse pointer (phones, tablets,
 * touch laptops) OR a mobile-width viewport. Desktop with a mouse returns
 * false, so the accessory bar never shows there.
 */
export function useIsTouch(): boolean {
  const isMobile = useIsMobile();
  const [coarse, setCoarse] = useState(coarseMatches);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(COARSE_POINTER);
    const onChange = (e: MediaQueryListEvent) => setCoarse(e.matches);
    mql.addEventListener('change', onChange);
    setCoarse(mql.matches);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return isMobile || coarse;
}
