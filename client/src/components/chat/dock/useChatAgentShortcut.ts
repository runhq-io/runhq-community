/**
 * useChatAgentShortcut — Ctrl+Shift+L talks to the chat agent.
 *
 * The keyboard equivalent of the "Help" button in the top bar, but it
 * goes further than the button does: it shows the chat panel AND puts the
 * cursor in its composer, so one press from anywhere in the app — a terminal, an
 * editor, a job pane — is enough to start typing to the agent. Global, like
 * every other Ctrl+Shift shortcut in the shell, and resolved from the store at
 * keypress time so a stale render can never act on an old dock state.
 *
 * It is an ENGAGE key, not a toggle. A toggle pressed while the panel happens
 * to be open would close the very chat the user just asked to type in, so a
 * press only closes the panel when the cursor is ALREADY inside it — which
 * also means a keyboard user is never trapped there: press to talk, press to
 * leave, and the cursor goes back to whatever held it.
 *
 * `hostRef` is the element the panel renders into (a `display: contents`
 * wrapper in `Layout`); it answers "is the cursor in the chat?" without this
 * hook knowing anything about the panel's markup. The launcher is deliberately
 * mounted OUTSIDE it: a focused launcher would make the next press a close.
 */
import { useEffect, useRef, type RefObject } from 'react';
import { useChatDockStore } from '@runhq/ui';
import { resolveChatDockShortcut } from '../../Layout.shortcut-helpers';

export function useChatAgentShortcut(hostRef: RefObject<HTMLElement | null>): void {
  /** Where the cursor was when a press took it into the sidebar. */
  const focusBefore = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const host = hostRef.current;
      const action = resolveChatDockShortcut({
        event: e,
        dockOpen: useChatDockStore.getState().open,
        focusInDock: !!host && !!document.activeElement && host.contains(document.activeElement),
      });
      if (!action) return;

      e.preventDefault();

      if (action === 'engage') {
        // Remember where to hand the cursor back. `document.body` is "nowhere
        // in particular" — there is nothing to return to.
        const from = document.activeElement;
        focusBefore.current = from instanceof HTMLElement && from !== document.body ? from : null;
        useChatDockStore.getState().engage();
        return;
      }

      const restore = focusBefore.current;
      focusBefore.current = null;
      useChatDockStore.getState().close();
      // After the sidebar has gone, or the focus lands on an element being
      // unmounted. An element that has since left the document is skipped
      // rather than focused blindly.
      requestAnimationFrame(() => {
        if (restore?.isConnected) restore.focus();
      });
    };

    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [hostRef]);
}
