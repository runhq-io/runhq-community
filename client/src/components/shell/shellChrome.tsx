/**
 * Who may take the shell's top bar off screen.
 *
 * On a phone the top bar is two rows — the identity row (drawer toggle,
 * project switcher, Help, account) and the TOOLS strip — about 90px of
 * a ~750px viewport spent above whatever is open. Most views earn that: the
 * bar is how you leave them. A job does not need it — on a phone the job
 * covers the jobs list and its own header carries the way back (`<`), so the
 * bar is two rows of chrome above a header that already says where you are
 * and how to get out.
 *
 * A view therefore CLAIMS the bar's absence while it is the thing on screen,
 * and the claim is released the moment it is not — unmounted, hidden behind
 * another keep-alive pane, or the job closed with `<`. The shell (Layout)
 * hides the bar while any claim is held. A claim rather than a flag the view
 * sets and clears, because a flag's last writer wins: two claimants (one
 * mounting as another unmounts, across a project switch) must not let the
 * leaver's "show it" undo the arriver's "hide it".
 *
 * The shell owns the count, not a global store: the bar belongs to one Layout,
 * and a view rendered outside a Layout (a test, a page with no shell) claims
 * nothing and so breaks nothing.
 */
import { createContext, useCallback, useContext, useEffect, useState } from 'react';

type ClaimShellChrome = () => () => void;

const ShellChromeContext = createContext<ClaimShellChrome | null>(null);

/** Provided by the shell with the `claim` from {@link useShellChromeHost}. */
export const ShellChromeProvider = ShellChromeContext.Provider;

/** The shell's side: whether the bar is hidden, and the claim to provide. */
export function useShellChromeHost(): { barHidden: boolean; claim: ClaimShellChrome } {
  const [claims, setClaims] = useState(0);
  const claim = useCallback<ClaimShellChrome>(() => {
    setClaims((n) => n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setClaims((n) => n - 1);
    };
  }, []);
  return { barHidden: claims > 0, claim };
}

/** A view's side: hold the bar off screen for as long as `active` is true. */
export function useHideShellChrome(active: boolean): void {
  const claim = useContext(ShellChromeContext);
  useEffect(() => {
    if (!active || !claim) return;
    return claim();
  }, [active, claim]);
}
