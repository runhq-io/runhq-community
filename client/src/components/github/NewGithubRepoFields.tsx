import React, { useEffect, useState } from 'react';
import { Github, Loader } from 'lucide-react';
import type { NewGithubRepoDraft } from '../../lib/createProjectWithRepo';
import { isValidRepoName, sanitizeRepoName } from '../../lib/githubRepoName';
import { useGithubAccounts, type GithubAccountsState } from './useGithubAccounts';
import { GithubAccountSection } from './GithubAccountSection';

/**
 * Everything needed to describe a new GitHub repository — the account to
 * create it in, its name and its visibility — and whether that is actionable
 * yet. Shared by the New Project form's "Create a GitHub repository" option and
 * the project Git settings' "New repository" choice; each host decides when
 * the repo is actually created (nothing lands on GitHub from here).
 */
export interface NewGithubRepoDraftState {
  accounts: GithubAccountsState;
  /** Creating a repo isn't possible in this workspace (legacy install-based GitHub: no user token to create with). */
  unavailable: boolean;
  /** The selected account's installation can create repos (has Administration: write). */
  canCreateHere: boolean;
  /** An account is selected, but its installation lacks the permission. */
  lacksPermission: boolean;
  name: string;
  setName: (name: string) => void;
  isPrivate: boolean;
  setIsPrivate: (isPrivate: boolean) => void;
  /** Present only when everything needed to create the repo is in hand. */
  draft: NewGithubRepoDraft | null;
}

/** `defaultName` seeds the repository name and is followed until the user edits it. */
export function useNewGithubRepoDraft(defaultName: string): NewGithubRepoDraftState {
  const accounts = useGithubAccounts({ perUserOnly: true });
  const { perUser, connected, installId, selectedAccount } = accounts;
  const [name, setNameState] = useState('');
  // Until the user edits the field it tracks `defaultName`; once edited it
  // stops moving under them.
  const [nameEdited, setNameEdited] = useState(false);
  // Private by default — a repo made public by an unnoticed default is not
  // something the user can take back.
  const [isPrivate, setIsPrivate] = useState(true);

  useEffect(() => {
    if (!nameEdited) setNameState(sanitizeRepoName(defaultName));
  }, [defaultName, nameEdited]);

  // Creating needs the user's own GitHub token (per-user mode), a connected
  // account to create it in, and that account's installation to actually grant
  // RunHQ the Administration permission GitHub requires to create repos.
  const canCreateHere = perUser === true && connected && installId != null && selectedAccount?.canCreateRepo === true;
  const lacksPermission = perUser === true && connected && installId != null && selectedAccount != null && !canCreateHere;

  return {
    accounts,
    unavailable: perUser === false,
    canCreateHere,
    lacksPermission,
    name,
    setName: (value) => { setNameState(sanitizeRepoName(value)); setNameEdited(true); },
    isPrivate,
    setIsPrivate,
    draft: canCreateHere && isValidRepoName(name) ? { installationId: installId!, name, private: isPrivate } : null,
  };
}

/**
 * The account picker (shared connect / install / account-memory flow), the
 * missing-permission grant, and the repository's name and visibility.
 */
export const NewGithubRepoFields: React.FC<{
  state: NewGithubRepoDraftState;
  disabled?: boolean;
  /** How to proceed without a repo, appended to the missing-permission notice (when the host offers one). */
  withoutRepoHint?: string;
}> = ({ state, disabled, withoutRepoHint }) => {
  const { accounts, canCreateHere, lacksPermission, name, setName, isPrivate, setIsPrivate } = state;
  const { selectedAccount, installId, granting, grantIncomplete, openGrant } = accounts;

  return (
    <div className="space-y-3">
      <GithubAccountSection
        state={accounts}
        disabled={disabled}
        connectHint="Connect your GitHub account to create the repository in it."
      />

      {/* Granting happens in a GitHub popup; the fields watch the
          installation's permissions and appear by themselves once it lands —
          no reopening anything. */}
      {lacksPermission && (
        <div className="space-y-2">
          <p className="text-xs text-amber-300/90">
            The RunHQ GitHub App on <span className="text-white">{selectedAccount!.accountLogin}</span> doesn&apos;t have
            the &ldquo;Administration: Read and write&rdquo; repository permission it needs to create repositories.
            {grantIncomplete && !granting && ' It still does not have it — grant it in the popup and it will appear here.'}
            {withoutRepoHint && ` ${withoutRepoHint}`}
          </p>
          {granting ? (
            <p className="text-xs text-slate-500 flex items-center gap-1.5">
              <Loader className="w-3.5 h-3.5 animate-spin" /> Waiting for GitHub… approve the permission in the popup.
            </p>
          ) : (
            <button
              type="button"
              onClick={() => openGrant(installId!, (a) => a.canCreateRepo === true)}
              disabled={disabled}
              className="flex items-center gap-2 px-3 py-1.5 text-xs text-slate-200 rounded-lg border border-slate-700 hover:border-slate-600 hover:bg-slate-800 disabled:opacity-60 transition-colors"
            >
              <Github className="w-3.5 h-3.5" /> Grant it on GitHub
            </button>
          )}
        </div>
      )}

      {canCreateHere && (
        <div>
          <label className="block text-xs text-slate-400 mb-1">
            New repository in <span className="text-slate-200">{selectedAccount!.accountLogin}</span>
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={disabled}
              placeholder="my-new-repo"
              aria-label="Repository name"
              className="flex-1 min-w-0 px-3 py-2 bg-slate-900 border border-slate-600 rounded-lg text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none disabled:opacity-60 font-mono"
            />
            <select
              value={isPrivate ? 'private' : 'public'}
              onChange={(e) => setIsPrivate(e.target.value === 'private')}
              disabled={disabled}
              aria-label="Repository visibility"
              className="px-2 py-2 bg-slate-900 border border-slate-600 rounded-lg text-sm text-white focus:border-blue-500 focus:outline-none disabled:opacity-60"
            >
              <option value="private" className="bg-slate-800 text-white">Private</option>
              <option value="public" className="bg-slate-800 text-white">Public</option>
            </select>
          </div>
          {!isValidRepoName(name) && (
            <p className="text-xs text-amber-300/90 mt-1">
              Enter a repository name (letters, numbers, hyphens, underscores and periods).
            </p>
          )}
        </div>
      )}
    </div>
  );
};
