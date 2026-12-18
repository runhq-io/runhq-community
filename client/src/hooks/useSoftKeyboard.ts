import { useState, useEffect } from 'react';

/**
 * A primary input that cannot hover is a touchscreen: text is typed on an
 * on-screen keyboard, whose Enter key means "new line" — there is no Shift to
 * hold, and the send button is right there. `(hover: none)` is the media
 * feature for exactly this; it stays false on a touch laptop driven by its
 * trackpad and on a desktop window narrowed to phone width, neither of which
 * types on a soft keyboard.
 */
const NO_HOVER = '(hover: none)';

function noHoverMatches(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(NO_HOVER).matches
  );
}

/**
 * True when text is typed on an on-screen keyboard — see `NO_HOVER`. Composers
 * use it to let Enter insert a newline instead of sending.
 */
export function useSoftKeyboard(): boolean {
  const [softKeyboard, setSoftKeyboard] = useState(noHoverMatches);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(NO_HOVER);
    const onChange = (e: MediaQueryListEvent) => setSoftKeyboard(e.matches);
    mql.addEventListener('change', onChange);
    setSoftKeyboard(mql.matches);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return softKeyboard;
}
