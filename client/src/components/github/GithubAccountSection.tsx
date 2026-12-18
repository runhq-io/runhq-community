import React from 'react';
import { Github, Loader, Plus } from 'lucide-react';
import type { GithubAccountsState } from './useGithubAccounts';

export interface GithubAccountSectionProps {
  state: GithubAccountsState;
  /** Disable all interactions (e.g. while the parent is cloning). */
  disabled?: boolean;
  /** Why the user is being asked to connect — what connecting unlocks here. */
  connectHint?: string;
}

/**
 * The "which GitHub account" part of the repo picker and the new-repo option:
 * detection failure → retry (never silently browse legacy); still detecting →
 * loading; per-user + not connected → connect prompt; otherwise the account
 * picker (or the install prompt when empty), plus the install-flow notices.
 */
export const GithubAccountSection: React.FC<GithubAccountSectionProps> = ({
  state,
  disabled,
  connectHint = 'Connect your GitHub account to browse and link repositories. You\'ll only see repos you can access on GitHub.',
}) => {
  const {
    perUser, connected, detectError, accounts, installId, installing, installIncomplete, installPending,
    disconnecting, detectConnection, selectAccount, openConnect, openInstall, openDisconnect,
  } = state;
  const hasAccounts = !!accounts && accounts.length > 0;

  return (
    <>
      {detectError ? (
        <div className="px-3 py-2 rounded-lg border border-red-500/30 bg-red-500/10 text-xs text-red-300">
          Couldn&apos;t check your GitHub connection.{' '}
          <button type="button" onClick={() => void detectConnection()} className="underline hover:text-red-200">Retry</button>
        </div>
      ) : perUser === null ? (
        <p className="text-xs text-slate-500 flex items-center gap-1.5"><Loader className="w-3.5 h-3.5 animate-spin" /> Loading…</p>
      ) : perUser && !connected ? (
        <div className="space-y-2">
          <p className="text-xs text-slate-400">{connectHint}</p>
          <button type="button" onClick={openConnect} disabled={disabled || installing} className="flex items-center gap-2 px-3 py-1.5 text-xs text-slate-200 rounded-lg border border-slate-700 hover:border-slate-600 hover:bg-slate-800 disabled:opacity-60 transition-colors">
            <Github className="w-3.5 h-3.5" /> Connect GitHub
          </button>
        </div>
      ) : hasAccounts ? (
        <>
          <div>
            <label className="block text-xs text-slate-400 mb-1">GitHub account</label>
            {/* Readable options: the global `color-scheme: dark` (src/index.css)
                makes the browser render this native popup dark — the real fix for
                the white-on-white "invisible option" bug. The per-option colors
                below are a belt-and-suspenders for engines that respect them. */}
            <select
              value={installId ?? ''}
              onChange={(e) => selectAccount(e.target.value ? Number(e.target.value) : null)}
              disabled={disabled}
              className="px-3 py-2 bg-slate-800 border border-slate-700 rounded-lg text-sm text-white focus:border-blue-500 focus:outline-none disabled:opacity-60"
            >
              <option value="" className="bg-slate-800 text-white">Select an account…</option>
              {accounts!.map((i) => <option key={i.installationId} value={i.installationId} className="bg-slate-800 text-white">{i.accountLogin}</option>)}
            </select>
          </div>
          {/* Add another account by installing the App on it (an org you admin or
              your personal account). In per-user mode it then appears above only
              if your GitHub identity can access it. */}
          <button type="button" onClick={openInstall} disabled={disabled} className="flex items-center gap-1.5 text-xs text-blue-400 hover:text-blue-300 disabled:opacity-60 transition-colors">
            <Plus className="w-3.5 h-3.5" /> {perUser ? 'Add another account' : 'Connect a different account'}
          </button>
          {/* Per-user: let the user forget their GitHub connection (e.g. to
              reconnect a different account, or after revoking on GitHub). */}
          {perUser && (
            <button type="button" onClick={openDisconnect} disabled={disabled || disconnecting} className="block text-xs text-slate-500 hover:text-slate-300 disabled:opacity-60 transition-colors">
              {disconnecting ? 'Disconnecting…' : 'Disconnect GitHub'}
            </button>
          )}
        </>
      ) : (
        <button type="button" onClick={openInstall} disabled={disabled || installing} className="flex items-center gap-2 px-3 py-1.5 text-xs text-slate-200 rounded-lg border border-slate-700 hover:border-slate-600 hover:bg-slate-800 disabled:opacity-60 transition-colors">
          <Github className="w-3.5 h-3.5" /> Install / configure the RunHQ GitHub App
        </button>
      )}

      {installing && (
        <p className="text-xs text-slate-500 flex items-center gap-1.5">
          <Loader className="w-3.5 h-3.5 animate-spin" /> Waiting for GitHub… finish in the popup and your account will appear here.
        </p>
      )}

      {/* Awaiting an org owner's approval — a success, not a failure. Say so, and
          say what happens next, instead of pointing the user at a retry that will
          only file the same request again.

          What "next" is depends on the access model: per-user lists installations
          straight from GitHub (`GET /user/installations`), so an approved org
          simply appears in the account list with nothing to redo. The legacy
          install-based flow only knows installations RunHQ itself recorded via the
          Setup URL, and the `installation.created` webhook only UPDATES rows it
          already has — so there the user does have to run the install once more. */}
      {installPending && !installing && (
        <p className="text-xs text-sky-300/90">
          Your request to install the RunHQ GitHub App on that organization has been sent to its owners for approval, and
          GitHub has emailed them.{' '}
          {perUser
            ? 'Once an owner approves it, reopen this tab and the organization will be waiting in the account list above.'
            : 'Once an owner approves it, install it here again. It will go through straight away, with no second approval.'}
        </p>
      )}

      {installIncomplete && !installing && (
        <p className="text-xs text-amber-300/90">
          GitHub connection didn&apos;t complete. No new account was connected. Try again and finish the steps in the popup.
        </p>
      )}
    </>
  );
};
