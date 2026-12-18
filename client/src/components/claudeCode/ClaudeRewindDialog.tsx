/**
 * ClaudeRewindDialog — go back to before one of the person's messages: the
 * code and the conversation, the conversation only, or the code only.
 *
 * The code half is the CLI's file checkpoints (`rewind_files`); the dialog
 * reads its dry run first, so what is put back is listed before anything
 * changes. Edits made through the shell are not checkpointed, which the list
 * cannot show — the dialog says so.
 */
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';
import type { ClaudeRewindCodeOutcome, ClaudeRewindRestore } from '@runhq/ui';
import { EditorButton } from '../users/crmControls';

const CHOICES: Array<{ restore: ClaudeRewindRestore; label: string; code: boolean }> = [
  { restore: 'both', label: 'Code and conversation', code: true },
  { restore: 'conversation', label: 'Conversation only', code: false },
  { restore: 'code', label: 'Code only', code: true },
];

export const ClaudeRewindDialog: React.FC<{
  instanceId: string;
  userMessageId: string;
  /** The file checkpoints are there to put code back with. */
  canRewindCode: boolean;
  onClose: () => void;
  /** The rewind went through. */
  onRewound: (restore: ClaudeRewindRestore) => void;
}> = ({ instanceId, userMessageId, canRewindCode, onClose, onRewound }) => {
  const [restore, setRestore] = useState<ClaudeRewindRestore>(canRewindCode ? 'both' : 'conversation');
  const [preview, setPreview] = useState<ClaudeRewindCodeOutcome | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!canRewindCode) return;
    let live = true;
    void window.server?.claudeCode?.rewind(instanceId, { userMessageId, restore: 'code', dryRun: true }).then((res) => {
      if (!live) return;
      if (res?.success && res.code) setPreview(res.code);
      else setPreviewError(res?.error ?? 'Could not read what changed');
    });
    return () => { live = false; };
  }, [instanceId, userMessageId, canRewindCode]);

  const codeUnavailable = !canRewindCode ? 'Code checkpoints are off for this conversation' : previewError;
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await window.server?.claudeCode?.rewind(instanceId, { userMessageId, restore });
    setBusy(false);
    if (!res?.success) {
      setError(res?.error ?? 'Could not rewind');
      return;
    }
    onRewound(restore);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60"
      onClick={busy ? undefined : onClose}
      onKeyDown={(e) => { if (e.key === 'Escape' && !busy) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="claude-rewind-title"
        data-testid="claude-rewind-dialog"
        className="bg-slate-800 rounded-xl border border-slate-700 shadow-xl p-5 max-w-md w-full mx-4"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="claude-rewind-title" className="text-[15px] font-semibold text-slate-100 mb-3">Rewind to before this message</h3>
        <div role="radiogroup" className="space-y-1 mb-3">
          {CHOICES.map((choice) => {
            const disabled = choice.code && !!codeUnavailable;
            return (
              <label key={choice.restore} className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] ${disabled ? 'text-slate-500' : 'text-slate-200 hover:bg-slate-700/50 cursor-pointer'}`}>
                <input
                  type="radio"
                  name="claude-rewind-restore"
                  checked={restore === choice.restore}
                  disabled={disabled || busy}
                  onChange={() => setRestore(choice.restore)}
                />
                {choice.label}
              </label>
            );
          })}
        </div>

        <div className="mb-4 rounded-lg bg-slate-900/70 px-3 py-2 text-[12px] text-slate-300 min-h-[2.5rem]">
          {codeUnavailable ? (
            <span className="text-slate-400">{codeUnavailable}</span>
          ) : !preview ? (
            <span className="flex items-center gap-2 text-slate-400"><Loader2 className="w-3 h-3 animate-spin" /> Reading what changed…</span>
          ) : preview.filesChanged.length === 0 ? (
            <span className="text-slate-400">No file edits since this message</span>
          ) : (
            <>
              <div className="text-slate-400 mb-1">
                {preview.filesChanged.length} {preview.filesChanged.length === 1 ? 'file' : 'files'} · <span className="text-emerald-300">+{preview.insertions}</span> <span className="text-rose-300">−{preview.deletions}</span>
              </div>
              <ul className="max-h-40 overflow-auto space-y-0.5 font-mono text-[11px] text-slate-200">
                {preview.filesChanged.map((file) => <li key={file} className="break-all">{file}</li>)}
              </ul>
            </>
          )}
          {!codeUnavailable && <div className="mt-1 text-[11px] text-slate-500">Changes made by shell commands are not put back.</div>}
        </div>

        {error && <p role="alert" className="text-rose-300 text-xs mb-4 rounded-lg bg-rose-900/40 px-2.5 py-2">{error}</p>}
        <div className="flex gap-2 justify-end">
          <EditorButton onClick={onClose} disabled={busy}>Cancel</EditorButton>
          <EditorButton primary autoFocus busy={busy} disabled={busy} onClick={() => void confirm()}>
            {busy ? 'Rewinding…' : 'Rewind'}
          </EditorButton>
        </div>
      </div>
    </div>,
    document.body,
  );
};

export default ClaudeRewindDialog;
