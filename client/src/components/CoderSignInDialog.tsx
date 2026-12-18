/**
 * CoderSignInDialog — the workspace's coder sign-in (Claude Code or Codex) as a
 * dialog over the page, at SERVER scope: the account every coder, chat, job,
 * terminal and deploy audit in the workspace shares. Opened wherever something
 * stopped for want of that sign-in (the chat composer, a deploy audit).
 */
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { ClaudeLoginPanel } from './ClaudeLoginPanel';
import { CodexLoginPanel } from './CodexLoginPanel';

export type SignInCoder = 'claude' | 'codex';

export const coderSignInLabel = (coder: SignInCoder): string =>
  coder === 'codex' ? 'Sign in to Codex' : 'Sign in to Claude';

export function CoderSignInDialog({ coder, onClose }: { coder: SignInCoder; onClose: () => void }) {
  const label = coderSignInLabel(coder);
  // Portalled: an opener may sit in a transformed container (the chat dock
  // slides), which would make `fixed` relative to it instead of the viewport.
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 px-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="relative w-full max-w-md h-[30rem] max-h-[90vh] overflow-y-auto rounded-xl bg-slate-900 border border-slate-700 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <button type="button" aria-label="Close" onClick={onClose} className="absolute top-2 right-2 z-10 rounded-lg p-1 text-slate-400 hover:bg-slate-700/60 hover:text-slate-100">
          <X className="w-4 h-4" />
        </button>
        {coder === 'codex'
          ? <CodexLoginPanel scope="server" onSignedIn={onClose} onCancel={onClose} />
          : <ClaudeLoginPanel scope="server" onSignedIn={onClose} onCancel={onClose} />}
      </div>
    </div>,
    document.body,
  );
}
