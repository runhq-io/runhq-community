/**
 * CoderSignIn — shown in the composer only while the coder a chat runs on is not
 * signed in on this workspace (until then the chat answers through the API). It
 * opens the same panel a coder chat shows, at SERVER scope: the account every
 * coder, chat and terminal in the workspace shares.
 */
import { useCallback, useState } from 'react';
import type { AssistantAgentOption } from '@runhq/server-protocol';
import { useHasPermission } from '@runhq/ui';
import { CoderSignInDialog, coderSignInLabel } from '../../CoderSignInDialog';

export interface CoderSignInProps {
  /** The agent the chat runs on; null until the list has answered. */
  agent: AssistantAgentOption | null;
  onSignedIn: () => void | Promise<void>;
}

export function CoderSignIn({ agent, onSignedIn }: CoderSignInProps) {
  // Signing a CLI in changes the account every coder runs on (the server enforces it).
  const canSignIn = useHasPermission('manage_agent');
  const [open, setOpen] = useState(false);
  const close = useCallback(() => {
    setOpen(false);
    void onSignedIn();
  }, [onSignedIn]);

  const coder = agent && agent.engine !== 'api' && !agent.available ? agent.engine : null;
  if (!coder || !canSignIn) return null;

  return (
    <>
      <button
        type="button"
        data-testid="chat-dock-coder-sign-in"
        onClick={() => setOpen(true)}
        className="rounded-md px-1.5 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
      >
        {coderSignInLabel(coder)}
      </button>
      {open && <CoderSignInDialog coder={coder} onClose={close} />}
    </>
  );
}
