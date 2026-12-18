import React, { useEffect, useState } from 'react';
import { Loader, RefreshCw, Search } from 'lucide-react';
import { associateInstallation, fetchRepos, fetchMyRepos, type GithubRepo } from '../../api/githubApi';
import { useGithubAccounts } from './useGithubAccounts';
import { GithubAccountSection } from './GithubAccountSection';

export interface GithubRepoPickerProps {
  /** Disable all interactions (e.g. while the parent is cloning). */
  disabled?: boolean;
  /** Right-side action for each repo row (e.g. Settings' "Clone & link"). */
  renderRepoAction?: (repo: GithubRepo, installationId: number) => React.ReactNode;
  /** Make rows themselves selectable; called when a repo row is clicked. */
  onSelectRepo?: (repo: GithubRepo, installationId: number) => void;
  /** `full_name` of the currently selected repo — highlights its row. */
  selectedRepoFullName?: string | null;
}

/**
 * GitHub account + repository picker, shared by Project Settings → GitHub
 * ("Clone & link" into the current project) and the New Project modal
 * ("From GitHub repo"). Account resolution (mode detection, account list and
 * memory, connect/install popups) lives in {@link useGithubAccounts}; this
 * adds listing the selected account's repos.
 */
export const GithubRepoPicker: React.FC<GithubRepoPickerProps> = ({
  disabled,
  renderRepoAction,
  onSelectRepo,
  selectedRepoFullName,
}) => {
  const accounts = useGithubAccounts();
  const { perUser, installId } = accounts;
  const [repos, setRepos] = useState<GithubRepo[] | null>(null);
  // Client-side repo filter — the server already returns the FULL repo list
  // (the BE paginates GitHub to exhaustion), so filtering here is instant and
  // needs no new endpoint. Accounts with 100+ repos are common.
  const [repoFilter, setRepoFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped by the Refresh button to refetch the current account's repos
  // (e.g. after sharing another repo with the App on GitHub).
  const [reloadKey, setReloadKey] = useState(0);

  // A different account starts from a clean slate; a refresh of the same
  // account keeps the current list and filter on screen while it refetches.
  useEffect(() => {
    setRepos(null);
    setRepoFilter('');
  }, [installId, perUser]);

  // List the selected account's repos. Per-user: the user's OWN accessible
  // repos (their token), no pre-association — the link flow associates with
  // token-proof at link time. Legacy: ensure the account is available in THIS
  // workspace, then list via the installation token (idempotent server-side).
  useEffect(() => {
    setError(null);
    if (installId == null || perUser === null) return;
    let cancelled = false;
    setBusy(true);
    (async () => {
      try {
        let list: GithubRepo[];
        if (perUser) {
          list = await fetchMyRepos(installId);
        } else {
          await associateInstallation(installId);
          list = await fetchRepos(installId);
        }
        if (!cancelled) setRepos(list);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load repositories');
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => { cancelled = true; };
  }, [installId, perUser, reloadKey]);

  const normalizedFilter = repoFilter.trim().toLowerCase();
  const visibleRepos = (repos ?? []).filter((r) => r.full_name.toLowerCase().includes(normalizedFilter));

  return (
    <div className="space-y-4">
      {error && <div className="px-3 py-2 rounded-lg border border-red-500/30 bg-red-500/10 text-xs text-red-300">{error}</div>}

      <GithubAccountSection state={accounts} disabled={disabled} />

      {busy && !repos && <p className="text-xs text-slate-500 flex items-center gap-1.5"><Loader className="w-3.5 h-3.5 animate-spin" /> Loading repositories…</p>}

      {repos && installId != null && (
        <div className="flex items-center gap-2">
          {repos.length > 0 && (
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={repoFilter}
                onChange={(e) => setRepoFilter(e.target.value)}
                disabled={disabled}
                placeholder="Search repositories…"
                aria-label="Search repositories"
                className="w-full pl-9 pr-3 py-2 bg-slate-800 border border-slate-700 rounded-lg text-sm text-white placeholder-slate-500 focus:border-blue-500 focus:outline-none disabled:opacity-60"
              />
            </div>
          )}
          <button
            type="button"
            onClick={() => setReloadKey((k) => k + 1)}
            disabled={disabled || busy}
            title="Refresh repositories"
            aria-label="Refresh repositories"
            className="shrink-0 p-2.5 rounded-lg border border-slate-700 bg-slate-800 text-slate-400 hover:text-white hover:border-slate-500 disabled:opacity-60 disabled:cursor-not-allowed transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
          </button>
        </div>
      )}

      {repos && installId != null && (
        // Capped + scrollable so long repo lists work inside modals too.
        <ul className="space-y-1 max-h-72 overflow-y-auto pr-0.5">
          {visibleRepos.map((r) => {
            const selected = !!selectedRepoFullName && selectedRepoFullName === r.full_name;
            // Read-only on GitHub → can't be linked (the agent needs push). Flag
            // it and block selection here so the failure isn't a surprise at link
            // time (review finding 7).
            const readOnly = r.canPush === false;
            const rowClass = `flex items-center gap-2 px-3 py-2 rounded-lg border ${
              selected ? 'border-blue-500 bg-blue-500/10' : 'border-slate-700 bg-slate-800'
            }`;
            const label = (
              <span className={`flex-1 min-w-0 text-sm truncate text-left ${selected ? 'text-blue-200' : 'text-slate-200'}`}>
                {r.full_name}
                {readOnly && <span className="ml-2 text-[10px] uppercase tracking-wide text-amber-300/80">read-only</span>}
              </span>
            );
            return onSelectRepo ? (
              <li key={r.full_name}>
                <button
                  type="button"
                  disabled={disabled || busy || readOnly}
                  title={readOnly ? 'You have read-only access to this repo on GitHub — the agent needs push access.' : undefined}
                  onClick={() => onSelectRepo(r, installId)}
                  className={`w-full ${rowClass} hover:border-slate-500 disabled:opacity-60 disabled:cursor-not-allowed transition-colors`}
                >
                  {label}
                </button>
              </li>
            ) : (
              <li key={r.full_name} className={rowClass}>
                {label}
                {readOnly ? <span className="text-[10px] text-amber-300/70">no push access</span> : renderRepoAction?.(r, installId)}
              </li>
            );
          })}
        </ul>
      )}

      {repos && installId != null && repos.length > 0 && visibleRepos.length === 0 && (
        <p className="text-xs text-slate-500">No repositories match &ldquo;{repoFilter.trim()}&rdquo;.</p>
      )}

      {/* Missing-repo path: a repo the user wants may simply not be shared with the
          App yet. Link straight to GitHub's installation-configuration page to
          add it (org repos require an org owner). Shown once an account is
          picked; the empty-list case gets an explicit nudge. */}
      {repos && installId != null && (
        <p className="text-xs text-slate-500">
          {repos.length === 0 && 'No repositories available in this account. '}
          Don&apos;t see a repository?{' '}
          <a
            href={`https://github.com/settings/installations/${installId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-400 hover:text-blue-300 transition-colors"
          >
            Manage which repositories are shared on GitHub
          </a>
          {' '}(org repos must be added by an org owner), then refresh.
        </p>
      )}
    </div>
  );
};
