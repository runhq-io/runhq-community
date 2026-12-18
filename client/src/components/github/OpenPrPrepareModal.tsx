import React, { useEffect, useMemo, useState } from 'react';
import { GitPullRequest } from 'lucide-react';
import type { BranchWorkState } from '@runhq/server-protocol';
import type { OpenPrResult } from '@runhq/ui';
import { ButtonSpinner, Dialog, DialogError, Field, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../dialog/Dialog';
import { inputClass } from '../settings/settingsForm';

/**
 * Prefill for the commit message — the task's title, tagged WIP because this
 * commits work-in-progress the agent hadn't finalized. Trimmed/bounded so a long
 * title stays a sensible one-line subject.
 */
function defaultCommitMessage(taskTitle: string | null | undefined): string {
  const title = (taskTitle ?? '').trim().replace(/\s+/g, ' ').slice(0, 100);
  return title ? `WIP: ${title}` : 'WIP: work in progress';
}

/**
 * Dialog that turns the "Open PR" failure — a task branch whose work isn't on the
 * remote yet — into a one-click resolution. It reads the branch's real git state
 * and either:
 *  - commits (with an editable message) + pushes + opens the PR  (`uncommitted`),
 *  - pushes the existing commits + opens the PR                   (`unpushed`), or
 *  - explains there's nothing to open a PR for and disables Proceed (`empty`).
 *
 * The actual commit+push+open happens server-side in one call
 * (`jobs.openPr(jobId, confirm)`); this component only gathers intent — and the
 * two halves of that intent travel separately: `confirm` alone means "push, then
 * open the PR", and `confirm.commitMessage` (sent ONLY when the message field
 * was rendered) additionally authorizes committing the working tree.
 */
export const OpenPrPrepareModal: React.FC<{
  jobId: string;
  taskTitle?: string | null;
  /** Branch state from the failed open-pr response (or a fresh fetch). */
  workState: BranchWorkState | null;
  onClose: () => void;
  /** Called with the successful result so the header can reflect the new PR. */
  onOpened: (result: OpenPrResult) => void;
}> = ({ jobId, taskTitle, workState, onClose, onOpened }) => {
  const [message, setMessage] = useState(() => defaultCommitMessage(taskTitle));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The state can be refreshed by a failed attempt that returns a newer snapshot.
  const [state, setState] = useState<BranchWorkState | null>(workState);

  useEffect(() => { setState(workState); }, [workState]);

  const classification = state?.classification ?? 'empty';
  const needsCommit = classification === 'uncommitted';
  const canProceed = classification === 'uncommitted' || classification === 'unpushed';

  const summary = useMemo(() => {
    if (!state) return 'This branch has work that isn’t on GitHub yet.';
    switch (state.classification) {
      case 'uncommitted': {
        const n = state.uncommittedFiles;
        return `${n} uncommitted ${n === 1 ? 'change' : 'changes'} will be committed and pushed, then the pull request opened.`;
      }
      case 'unpushed': {
        const n = state.aheadOfBase;
        return `${n} ${n === 1 ? 'commit is' : 'commits are'} not on GitHub yet. ${n === 1 ? 'It' : 'They'}’ll be pushed, then the pull request opened.`;
      }
      case 'empty':
        return 'There’s no committed work on this branch yet. Let the agent finish (or commit from the Terminal), then try again.';
      case 'pushed':
        return 'This branch is already pushed.';
    }
  }, [state]);

  const proceed = async () => {
    if (!canProceed || busy) return;
    if (needsCommit && !message.trim()) { setError('Enter a commit message.'); return; }
    setBusy(true);
    setError(null);
    try {
      // Send the commit message ONLY when this dialog actually asked for one.
      // Its presence is what authorizes the server to commit the working tree,
      // so a push-only confirmation must travel without it — otherwise files the
      // user never agreed to commit get swept in when the tree goes dirty
      // between this click and the server reading it (the agent may still be
      // running). `confirmed` alone carries "push, then open the PR".
      const res = await window.server?.jobs?.openPr?.(
        jobId,
        needsCommit ? { commitMessage: message.trim() } : {},
      );
      if (res?.success) {
        onOpened(res);
        return;
      }
      // A newer snapshot (e.g. the tree went clean between clicks) refines the UI.
      if (res?.workState) setState(res.workState);
      // `needs_push` is the answer to a FIRST click. Getting it back for a
      // confirmed one means the workspace server predates the `confirmed` flag
      // and only recognises a commit message as confirmation — so a push-only
      // confirmation reads to it as another preflight and it replies with the
      // same "not pushed yet". Echoing that would read as the button doing
      // nothing, so name the real cause instead of looping the user.
      if (res?.code === 'needs_push') {
        setError('This workspace server is running an older version that can’t complete a push-only confirmation. Update the server from Settings → Machine, or push from the Terminal.');
        return;
      }
      setError(res?.error || 'Couldn’t open the pull request.');
    } catch {
      setError('Couldn’t open the pull request.');
    } finally {
      setBusy(false);
    }
  };

  const proceedLabel = needsCommit ? 'Commit, push & open PR' : 'Push & open PR';

  return (
    <Dialog
      title={canProceed ? 'Push this branch first' : 'Nothing to open a pull request for yet'}
      onClose={onClose}
      busy={busy}
      layer="top"
      onSubmit={() => void proceed()}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className={canProceed ? SECONDARY_BUTTON : PRIMARY_BUTTON}>
            {canProceed ? 'Cancel' : 'Got it'}
          </button>
          {canProceed && (
            <button type="submit" disabled={busy} className={PRIMARY_BUTTON}>
              {busy ? <ButtonSpinner /> : <GitPullRequest className="h-3.5 w-3.5" aria-hidden />}
              {busy ? 'Working…' : proceedLabel}
            </button>
          )}
        </>
      }
    >
      <div className="space-y-5">
        <p className="text-sm leading-relaxed text-slate-300">{summary}</p>
        {needsCommit && (
          <Field label="Commit message" htmlFor="open-pr-commit-message">
            <input
              id="open-pr-commit-message"
              type="text"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              disabled={busy}
              autoFocus
              className={inputClass()}
              placeholder="Describe the work being committed"
            />
          </Field>
        )}
        {error && <DialogError className="break-words">{error}</DialogError>}
      </div>
    </Dialog>
  );
};
