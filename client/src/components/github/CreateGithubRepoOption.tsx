import React, { useEffect, useRef, useState } from 'react';
import { Github } from 'lucide-react';
import type { NewGithubRepoDraft } from '../../lib/createProjectWithRepo';
import { NewGithubRepoFields, useNewGithubRepoDraft } from './NewGithubRepoFields';
import type { GithubAccountsState } from './useGithubAccounts';

/**
 * What the option currently amounts to, for the form that hosts it:
 *  - `unavailable` — creating a repo isn't possible in this workspace (legacy
 *    install-based GitHub: no user token to create with). Nothing is rendered.
 *  - `off` — unchecked (by the user, or by default where no account can
 *    create a repo): create a plain project.
 *  - `pending` — its default not known yet (still detecting), or checked but
 *    not yet actionable (GitHub not
 *    connected, no account chosen, the App lacks the permission, or the name is
 *    empty). The host must not submit with a repo yet — and must not silently
 *    drop the repo either.
 *  - `ready` — checked and everything needed to create the repo is in hand.
 */
export type CreateGithubRepoState =
  | { status: 'unavailable' }
  | { status: 'off' }
  | { status: 'pending' }
  | { status: 'ready'; draft: NewGithubRepoDraft };

export interface CreateGithubRepoOptionProps {
  /** Disable all interactions (e.g. while the parent is creating). */
  disabled?: boolean;
  /** Seed for the repository name (the project's folder name); followed until edited. */
  defaultName: string;
  onChange: (state: CreateGithubRepoState) => void;
}

/**
 * Whether the option starts ticked, from what the user's GitHub can do:
 *  - `null` — not known yet (detecting the connection, or listing accounts):
 *    the option stays `pending` rather than deciding on a guess;
 *  - `true` — an account the user has can create repositories (its RunHQ App
 *    installation granted Administration: write);
 *  - `false` — none can (not connected, no account, the permission not granted
 *    anywhere, or the connection could not be detected). Ticking it by default
 *    there would hold Create until the user connected GitHub, granted a
 *    permission or unticked a box they never asked for.
 */
export function defaultCreateRepo(accounts: Pick<GithubAccountsState, 'perUser' | 'connected' | 'detectError' | 'accounts'>): boolean | null {
  if (accounts.perUser === null) return accounts.detectError ? false : null;
  if (!accounts.perUser || !accounts.connected) return false;
  if (accounts.accounts === null) return null;
  return accounts.accounts.some((a) => a.canCreateRepo === true);
}

/**
 * "Create a GitHub repository" option for the New Project form — on by
 * default when the user's GitHub can create one ({@link defaultCreateRepo}),
 * until the user ticks or unticks it themselves. When on, shows the GitHub
 * account to create it in (the shared connect / install / account-memory flow)
 * plus the repository's name and visibility. The repo itself is created by the host on submit, together
 * with the project, so nothing lands on GitHub until the user clicks Create.
 */
export const CreateGithubRepoOption: React.FC<CreateGithubRepoOptionProps> = ({ disabled, defaultName, onChange }) => {
  const repo = useNewGithubRepoDraft(defaultName);
  const { unavailable, draft } = repo;
  // `null` until the user ticks or unticks it: the default follows what GitHub reports as it loads.
  const [choice, setChoice] = useState<boolean | null>(null);
  const enabled = choice ?? defaultCreateRepo(repo.accounts);

  const status: CreateGithubRepoState['status'] = unavailable ? 'unavailable'
    : enabled === null ? 'pending'
    : !enabled ? 'off'
    : draft ? 'ready'
    : 'pending';
  // Notify the host only when what it would receive changes (primitives in
  // the deps), via the latest `onChange` rather than the one from the render
  // that scheduled the effect.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const { installationId, name, private: isPrivate } = draft ?? {};
  useEffect(() => {
    onChangeRef.current(status === 'ready'
      ? { status, draft: { installationId: installationId!, name: name!, private: isPrivate! } }
      : { status });
  }, [status, installationId, name, isPrivate]);

  if (unavailable) return null;

  return (
    <div className="rounded-lg border border-slate-700 bg-slate-800/40 p-3 space-y-3">
      <label className="flex items-start gap-2.5 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled === true}
          onChange={(e) => setChoice(e.target.checked)}
          disabled={disabled}
          className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-900 text-blue-600 focus:ring-blue-500 focus:ring-offset-0 disabled:opacity-60"
        />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-sm text-slate-200">
            <Github className="w-3.5 h-3.5" /> Create a GitHub repository
          </span>
          <span className="block text-xs text-slate-500 mt-0.5">
            A new repository, cloned into the project so it&apos;s ready to push.
          </span>
        </span>
      </label>

      {enabled === true && (
        <div className="pl-[26px]">
          <NewGithubRepoFields
            state={repo}
            disabled={disabled}
            withoutRepoHint="Or turn this option off to create the project without a repository."
          />
        </div>
      )}
    </div>
  );
};
