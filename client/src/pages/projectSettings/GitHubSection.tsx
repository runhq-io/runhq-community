import React, { useEffect, useState } from 'react';
import { AlertTriangle, Github, Link2, Loader, Plus } from 'lucide-react';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { FormRow, LinkButton, Said, Select } from '../../components/settings/settingsForm';
import { EditorButton, SegmentedControl, StatusChip } from '../../components/users/crmControls';
import { useProjectGithub, type GithubRepo } from '../../hooks/useProjectGithub';
import { useProjectGithubHealth } from '../../hooks/useProjectGithubHealth';
import { useProjectBaseBranch } from '../../hooks/useProjectBaseBranch';
import { useProjectRepo } from '../../hooks/useProjectRepo';
import { GithubRepoPicker } from '../../components/github/GithubRepoPicker';
import { NewGithubRepoFields, useNewGithubRepoDraft } from '../../components/github/NewGithubRepoFields';
import { createLinkableGithubRepo } from '../../lib/createGithubRepo';
import type { NewGithubRepoDraft, NewProjectGithubRepo } from '../../lib/createProjectWithRepo';
import { anchorProps } from '../../components/chat/assistant/anchors';
import {
  GithubApiError, associateInstallation, fetchInstallations, fetchRepos, fetchUserInstallations,
  fetchGithubConnection, fetchMyInstallations, fetchMyRepos, createMyRepo,
  type GithubInstallation,
} from '../../api/githubApi';

/**
 * Result of resolving the folder's existing checkout to a connectable repo.
 * Drives the fast-path confirm card: when the folder is already a GitHub
 * checkout we want a single "Link this repo" confirmation instead of making the
 * user hunt the account/repo picker — and it's always a `connect` (no clone),
 * so existing files and uncommitted work can never be lost.
 */
type FolderDetection =
  | { state: 'idle' }            // no folder origin (empty/non-GitHub folder), or status still loading
  | { state: 'resolving' }
  | { state: 'ready'; repo: GithubRepo; installationId: number }
  | { state: 'account_missing'; owner: string; repo: string }
  | { state: 'no_access'; owner: string; repo: string; accountLogin: string };

/** A card-wide callout: a refusal, a warning, or a found checkout to act on. */
const Callout: React.FC<{ tone: 'bad' | 'warn' | 'accent' | 'neutral'; children: React.ReactNode; role?: string }> = ({ tone, children, role }) => (
  <div
    role={role}
    className={`rounded-lg border px-3 py-2.5 text-xs ${
      tone === 'bad' ? 'border-rose-800/60 bg-rose-950/40 text-rose-200'
        : tone === 'warn' ? 'border-amber-800/60 bg-amber-950/30 text-amber-200'
          : tone === 'accent' ? 'border-blue-800/60 bg-blue-950/40 text-slate-200'
            : 'border-slate-700/70 bg-slate-900/60 text-slate-300'
    }`}
  >
    {children}
  </div>
);

type RepoSource = 'new' | 'existing';

/** What a repository linked here has to work with, which decides how it's linked. */
type FolderContents = 'empty' | 'files' | 'commits';

const NEW_REPO_EFFECT: Record<FolderContents, string> = {
  empty: 'Creates the repository on GitHub and clones it into this project, ready to push.',
  files: 'Creates the repository on GitHub and links it here. Your files stay as they are — they show as uncommitted changes, ready to commit and push.',
  commits: 'Creates the repository on GitHub and pushes this folder’s commits to it. Uncommitted changes stay here.',
};

/**
 * "New repository | Existing repository" for a folder a new repository can be
 * linked into — any folder that isn't already a GitHub checkout: empty (cloned),
 * holding files (adopted: they stay, as uncommitted changes) or holding commits
 * (pushed: they become the repo's history). Owns the new-repo draft so
 * GitHub is only consulted while this choice is on screen. Creating needs the
 * user's own GitHub token, so in the legacy install-based flow there is no
 * choice to make: only the existing-repo picker shows.
 */
const RepoSourceChoice: React.FC<{
  source: RepoSource;
  onSourceChange: (source: RepoSource) => void;
  /** Seed for the repository name (the project's name). */
  defaultName: string;
  folderContents: FolderContents;
  busy: boolean;
  onCreate: (draft: NewGithubRepoDraft) => void;
  /** The existing-repo picker (and whatever explains it). */
  existing: React.ReactNode;
}> = ({ source, onSourceChange, defaultName, folderContents, busy, onCreate, existing }) => {
  const repo = useNewGithubRepoDraft(defaultName);
  if (repo.unavailable) return <>{existing}</>;
  return (
    <>
      <SegmentedControl<RepoSource>
        label="Repository"
        value={source}
        onChange={onSourceChange}
        options={[{ id: 'new', label: 'New repository' }, { id: 'existing', label: 'Existing repository' }]}
      />
      {source === 'existing' ? existing : (
        <div className="space-y-3">
          <p className="text-xs text-slate-400">{NEW_REPO_EFFECT[folderContents]}</p>
          <NewGithubRepoFields state={repo} disabled={busy} />
          <EditorButton
            primary
            disabled={busy || !repo.draft}
            onClick={() => repo.draft && onCreate(repo.draft)}
          >
            {busy ? <Loader className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />} Create &amp; link
          </EditorButton>
        </div>
      )}
    </>
  );
};

export const GitHubSection: React.FC<{
  projectId: string;
  /** The project's name — seeds a new repository's name. */
  projectName?: string;
  /** Open Jobs settings, where the pull-request automations live. */
  onOpenJobs?: () => void;
}> = ({ projectId, projectName, onOpenJobs }) => {
  const { link, loading, loadError, reload, linkRepo, unlink } = useProjectGithub(projectId);
  // Live health of the link — only checked once a link exists. Lets us warn the
  // user that a "Connected" repo is actually broken (so jobs can't open PRs)
  // instead of leaving them to guess and relink.
  const { health } = useProjectGithubHealth(projectId, !!link);
  // Explicit base-branch override + remote-branch options for the picker
  // below — a separate lens on the Project record (see the hook's own doc),
  // only fetched once a link exists.
  const { baseBranchOverride, remoteBranches, setBaseBranchOverride } = useProjectBaseBranch(projectId, !!link);
  // The folder's existing git origin (when any) lets us pick the right action
  // per repo row up front — "Link existing repo" for the one already checked
  // out here — instead of attempting a clone that the server would reject.
  const { status } = useProjectRepo(projectId);
  const folderOrigin = status?.githubOrigin ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [existingCheckout, setExistingCheckout] = useState<{ repo: GithubRepo; installationId: number } | null>(null);
  // `full_name` of the repo whose destructive "Replace" is awaiting confirmation
  // (folder-has-files case). Two-step so a clone-over-your-files is never a
  // single misclick.
  const [replaceConfirm, setReplaceConfirm] = useState<string | null>(null);
  const [detection, setDetection] = useState<FolderDetection>({ state: 'idle' });
  // The fast path hides the full picker; this reveals it on demand ("Link a
  // different repo instead") without paying its account/repo fetches up front.
  const [showManualPicker, setShowManualPicker] = useState(false);
  // A folder with nothing linked is most often a project just started, so a new
  // repository is the first thing offered (where one can be linked at all).
  const [repoSource, setRepoSource] = useState<RepoSource>('new');
  const [baseBranchSaving, setBaseBranchSaving] = useState(false);
  const [baseBranchError, setBaseBranchError] = useState<string | null>(null);

  const handleBaseBranchChange = async (e: React.ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value === '' ? null : e.target.value;
    setBaseBranchError(null);
    setBaseBranchSaving(true);
    try {
      await setBaseBranchOverride(value);
    } catch (err) {
      // Leave `baseBranchOverride` untouched (the hook only updates it on a
      // successful reload) so the select reverts to the previous selection.
      setBaseBranchError(err instanceof Error ? err.message : 'Failed to update base branch');
    } finally {
      setBaseBranchSaving(false);
    }
  };

  const repoMatchesFolder = (repo: GithubRepo): boolean =>
    !!folderOrigin &&
    folderOrigin.owner.toLowerCase() === repo.owner.toLowerCase() &&
    folderOrigin.repo.toLowerCase() === repo.name.toLowerCase();

  // The folder holds work but no GitHub checkout, so neither "Clone & link" (needs
  // an empty folder) nor "Link existing repo" (needs a GitHub checkout) applies:
  // either never `git init`'d, or a repo with no origin / a non-GitHub one. Strict
  // comparisons so the array-shaped default and legacy servers (no `isEmpty`, no
  // `githubOrigin`) never trip this — only a server that explicitly reports it does.
  const folderHasFilesNoGit = status?.isGitRepo === false && status?.isEmpty === false;
  const folderHasLocalRepo = status?.isGitRepo === true && status?.isEmpty === false && status?.githubOrigin === null;
  const folderHasCommits = folderHasLocalRepo && (status?.hasCommits ?? status?.head != null);
  const folderHoldsWork = folderHasFilesNoGit || folderHasLocalRepo;
  const folderContents: FolderContents = folderHasCommits ? 'commits' : folderHoldsWork ? 'files' : 'empty';
  // A brand-new repository can go into any of those. Not into an existing checkout:
  // that folder already has its repo.
  const canLinkNewRepo = !folderOrigin && (status?.isEmpty === true || folderHoldsWork);

  // Resolve the folder's existing checkout to a one-click "Link this repo"
  // confirmation: find the connected account that owns it, then confirm the
  // GitHub App can actually see the repo. Best-effort — any failure falls back
  // to the manual picker. Only runs for an unlinked project once status loads.
  const originOwner = folderOrigin?.owner ?? null;
  const originRepo = folderOrigin?.repo ?? null;
  useEffect(() => {
    if (link || loading) return;
    if (!originOwner || !originRepo) { setDetection({ state: 'idle' }); return; }
    let cancelled = false;
    setDetection({ state: 'resolving' });
    (async () => {
      try {
        // Resolve against the acting user's OWN GitHub access when per-user OAuth
        // is on (finding 3) — not workspace installation access. If per-user is on
        // but they haven't connected, drop to the manual picker (it drives connect).
        const conn = await fetchGithubConnection();
        if (conn.enabled && !conn.connected) { if (!cancelled) setDetection({ state: 'idle' }); return; }
        const perUser = conn.enabled;

        let installs: GithubInstallation[];
        if (perUser) {
          installs = await fetchMyInstallations();
        } else {
          const [here, mine] = await Promise.all([fetchInstallations(), fetchUserInstallations()]);
          const byId = new Map<number, GithubInstallation>();
          for (const a of [...here, ...mine]) byId.set(a.installationId, a);
          installs = [...byId.values()];
        }
        const match = installs.find((a) => a.accountLogin.toLowerCase() === originOwner.toLowerCase());
        if (!match) {
          if (!cancelled) setDetection({ state: 'account_missing', owner: originOwner, repo: originRepo });
          return;
        }
        // Legacy associates here; per-user associates at link time (token-proofed).
        if (!perUser) await associateInstallation(match.installationId);
        const repos = perUser ? await fetchMyRepos(match.installationId) : await fetchRepos(match.installationId);
        const repo = repos.find(
          (r) => r.owner.toLowerCase() === originOwner.toLowerCase() && r.name.toLowerCase() === originRepo.toLowerCase(),
        );
        if (cancelled) return;
        setDetection(repo
          ? { state: 'ready', repo, installationId: match.installationId }
          : { state: 'no_access', owner: originOwner, repo: originRepo, accountLogin: match.accountLogin });
      } catch {
        if (!cancelled) setDetection({ state: 'idle' });
      }
    })();
    return () => { cancelled = true; };
  }, [link, loading, originOwner, originRepo]);

  const doClone = async (repo: GithubRepo, installationId: number) => {
    setBusy(true); setError(null);
    setExistingCheckout(null);
    try {
      await linkRepo({ mode: 'clone', installationId, owner: repo.owner, repo: repo.name, cloneUrl: repo.clone_url, defaultBranch: repo.default_branch });
    } catch (err) {
      if (err instanceof GithubApiError && err.code === 'same_repo_exists') {
        setExistingCheckout({ repo, installationId });
        return;
      }
      setError(err instanceof Error ? err.message : 'Link failed');
    } finally { setBusy(false); }
  };

  // Folder holds work but no GitHub checkout → keep it: push its commits, or else
  // keep its files as uncommitted changes against the repo. Non-destructive.
  const doKeep = async (repo: GithubRepo, installationId: number) => {
    setBusy(true); setError(null);
    try {
      await linkRepo({ mode: folderHasCommits ? 'publish' : 'adopt', installationId, owner: repo.owner, repo: repo.name, cloneUrl: repo.clone_url, defaultBranch: repo.default_branch });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Link failed');
    } finally { setBusy(false); }
  };

  // Folder holds work but no GitHub checkout → discard it and clone the repo fresh.
  // DESTRUCTIVE — only reached via the explicit two-step confirm.
  const doReplace = async (repo: GithubRepo, installationId: number) => {
    setBusy(true); setError(null); setReplaceConfirm(null);
    try {
      await linkRepo({ mode: 'replace', installationId, owner: repo.owner, repo: repo.name, cloneUrl: repo.clone_url, defaultBranch: repo.default_branch });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Link failed');
    } finally { setBusy(false); }
  };

  // Create a repository on GitHub, then link it the way this folder needs: push
  // its commits (onto a repo with no first commit of its own, or the histories
  // would be unrelated), adopt its files (they stay, as uncommitted changes), or
  // clone into it when empty.
  const doCreate = async (draft: NewGithubRepoDraft) => {
    setBusy(true); setError(null);
    let repo: NewProjectGithubRepo;
    try {
      repo = await createLinkableGithubRepo(
        { createMyRepo, fetchMyRepos },
        folderContents === 'commits' ? { ...draft, autoInit: false } : draft,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the repository');
      setBusy(false);
      return;
    }
    try {
      await linkRepo({
        mode: ({ empty: 'clone', files: 'adopt', commits: 'publish' } as const)[folderContents],
        installationId: repo.installationId, owner: repo.owner, repo: repo.repo,
        cloneUrl: repo.cloneUrl, defaultBranch: repo.defaultBranch,
      });
    } catch (err) {
      // The repo exists now and can't be undone from here — creating it again
      // would only be refused as taken. Send the user to it in the picker.
      setRepoSource('existing');
      const reason = err instanceof Error ? err.message : 'Link failed';
      setError(`${repo.owner}/${repo.repo} was created on GitHub, but linking it failed: ${reason}. Link it from the list below.`);
    } finally { setBusy(false); }
  };

  // Link a repo already checked out in the folder — no clone. Used both by the
  // up-front matching row and the same_repo_exists fallback banner (which still
  // catches version-skewed servers that don't report githubOrigin in status).
  const doConnect = async (repo: GithubRepo, installationId: number) => {
    setBusy(true); setError(null);
    try {
      await linkRepo({ mode: 'connect', installationId, owner: repo.owner, repo: repo.name });
      setExistingCheckout(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Link failed');
    } finally { setBusy(false); }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-xs text-slate-400">
        <Loader className="h-4 w-4 animate-spin" /> Loading…
      </div>
    );
  }

  // The link could not be read, so whether this project is linked is unknown.
  // Say so — offering the link picker here would tell a linked project it is
  // not, and invite linking it a second time.
  if (!link && loadError) {
    return (
      <p className="rounded-xl border border-rose-800/60 bg-rose-950/40 px-5 py-3.5 text-sm text-rose-300" role="alert">
        Couldn&apos;t load this project&apos;s GitHub link: {loadError}{' '}
        <button type="button" onClick={() => void reload()} className="font-semibold underline underline-offset-2 hover:text-rose-200">Retry</button>
      </p>
    );
  }

  // Already linked — a project links exactly one repo.
  if (link) {
    const broken = !!health && !health.healthy;
    return (
      <div className={SECTIONS}>
        {error && <Said error={error} />}
        <SettingsSection
          title={<span className="flex items-center gap-2"><Github className="h-4 w-4 text-slate-400" aria-hidden />{link.repoOwner}/{link.repoName}</span>}
          // Positive status only when a repo-scoped token actually mints (code
          // 'ok'), i.e. a push would work. Indeterminate/transient states stay
          // silent rather than claim "Connected" without verifying.
          badge={broken
            ? <StatusChip tone="bad">Not working</StatusChip>
            : health?.code === 'ok' && <StatusChip tone="good">Connected</StatusChip>}
          action={
            <LinkButton danger onClick={() => unlink()} title="The project folder and its git history stay as they are.">
              Unlink
            </LinkButton>
          }
        >
          {broken && (
            <Callout tone="bad">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-300" aria-hidden />
                <div className="space-y-0.5">
                  <p>{health.reason ?? 'RunHQ can’t push to this repository, so finished jobs won’t open pull requests.'}</p>
                  {/* The reconnect hint only applies to auth/push breaks — a
                      missing base branch is fixed by picking a different one
                      below, not by unlinking and reconnecting the repo. */}
                  {health.code !== 'base_branch_missing' && (
                    <p className="text-rose-200/80">Unlink and link it again to fix it.</p>
                  )}
                </div>
              </div>
            </Callout>
          )}
          <FormRow
            label="Base branch"
            htmlFor="github-base-branch"
            // The override now drives everything RunHQ does: new work starts from
            // it AND RunHQ-opened pull requests target it. What it can't change
            // is GitHub's own UI — a PR opened from GitHub's "compare" page still
            // proposes the repo's actual default branch as its base. Only worth
            // calling out when the override actually diverges from that default.
            note={baseBranchOverride && baseBranchOverride !== link.defaultBranch ? (
              <>
                RunHQ starts new work from {baseBranchOverride} and targets it when opening pull requests.
                Pull requests you open on GitHub yourself still default to {link.defaultBranch}.
              </>
            ) : undefined}
          >
            <Select
              id="github-base-branch"
              value={baseBranchOverride ?? ''}
              disabled={baseBranchSaving}
              onChange={handleBaseBranchChange}
              className="w-full sm:max-w-sm"
            >
              <option value="">{`Auto — follow GitHub default (currently: ${link.defaultBranch})`}</option>
              {/* The stored override can fall off the fetched branch list (the
                  exact base_branch_missing health case: the branch was deleted
                  or renamed on GitHub). Without an explicit option for it, a
                  <select> with no matching <option> silently renders as if
                  nothing were selected — the browser falls back to showing the
                  FIRST option ("Auto"), which is a lie: the broken override is
                  still active server-side and still driving PR-preview/merge
                  logic. Surface it as its own option, clearly marked, so the
                  select never misrepresents what's actually set.

                  `remoteBranches === null` means the list itself is UNKNOWN
                  (GitHub unreachable), not that it's empty — in that case we
                  still surface the override (so the select doesn't fall back
                  to "Auto"), but without the "(missing on GitHub)" claim: we
                  genuinely don't know whether it's missing or just couldn't be
                  verified right now. */}
              {baseBranchOverride && remoteBranches !== null && !remoteBranches.includes(baseBranchOverride) && (
                <option value={baseBranchOverride}>{`${baseBranchOverride} (missing on GitHub)`}</option>
              )}
              {baseBranchOverride && remoteBranches === null && (
                <option value={baseBranchOverride}>{baseBranchOverride}</option>
              )}
              {(remoteBranches ?? []).map((branch) => (
                <option key={branch} value={branch}>{branch}</option>
              ))}
            </Select>
            {baseBranchError && <span className="basis-full"><Said error={baseBranchError} /></span>}
          </FormRow>
          {/* Cloned-code exposure:
              per-user tokens gate who can LINK a repo, but once cloned, the working
              copy lives in the project. Make that residual access explicit. */}
          <p className="flex items-start gap-2 text-xs text-slate-400">
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden />
            Anyone with terminal or file access to this project can read this code, whatever their own GitHub access.
          </p>
          {onOpenJobs && (
            <p className="text-xs text-slate-400">
              Audits, merging and deploying after a merge are under{' '}
              <button type="button" onClick={onOpenJobs} className="text-blue-300 hover:text-blue-200">Jobs › Automation</button>.
            </p>
          )}
        </SettingsSection>

      </div>
    );
  }

  // Linking a repo that already exists on GitHub: the per-repo actions depend
  // on what the folder holds.
  const existingRepoPicker = (
    <>
      {/* Folder holds work but no GitHub checkout: say what the two per-repo
          choices below will do. */}
      {folderHoldsWork && (folderHasCommits ? (
        <Callout tone="neutral">
          This project folder has commits but no GitHub repo. Pick a repo, then
          {' '}<span className="font-semibold text-slate-100">push your commits</span> to it (it can’t have commits of its own) or
          {' '}<span className="font-semibold text-slate-100">replace</span> them with the repo.
        </Callout>
      ) : (
        <Callout tone="neutral">
          This project folder has files but isn’t linked to a repo yet. Pick a repo, then
          {' '}<span className="font-semibold text-slate-100">keep your files</span> (they show as uncommitted changes) or
          {' '}<span className="font-semibold text-slate-100">replace</span> them with the repo.
        </Callout>
      ))}
      <GithubRepoPicker
        disabled={busy}
        renderRepoAction={(repo, installationId) => {
          // Folder holds work but no GitHub checkout → offer the two intent-explicit
          // actions: keep it (push commits / adopt files) as primary, replace (clone
          // over it) behind a confirm. No plain clone/connect applies in this state.
          if (folderHoldsWork) {
            if (replaceConfirm === repo.full_name) {
              return (
                <span className="flex items-center gap-1.5">
                  <span className="text-xs text-amber-300">{folderHasCommits ? 'Delete this folder’s files and commits?' : 'Delete this folder’s files?'}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => doReplace(repo, installationId)}
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-rose-300 px-2.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-rose-200 disabled:opacity-50"
                  >
                    {busy ? <Loader className="h-3.5 w-3.5 animate-spin" /> : null} Replace
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setReplaceConfirm(null)}
                    className="h-7 rounded-md px-2 text-xs text-slate-300 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
                  >
                    Cancel
                  </button>
                </span>
              );
            }
            return (
              <span className="flex items-center gap-1.5">
                <EditorButton
                  primary
                  disabled={busy}
                  title={folderHasCommits ? 'Push this folder’s commits to this repo' : 'Keep your existing files, on this repo’s history'}
                  onClick={() => doKeep(repo, installationId)}
                >
                  {busy ? <Loader className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />} {folderHasCommits ? 'Push my commits' : 'Keep my files'}
                </EditorButton>
                <EditorButton
                  disabled={busy}
                  title="Discard this folder’s contents and clone the repo fresh"
                  onClick={() => setReplaceConfirm(repo.full_name)}
                >
                  Replace
                </EditorButton>
              </span>
            );
          }
          // This repo is the one already checked out in the folder → link it in
          // place, no clone.
          if (repoMatchesFolder(repo)) {
            return (
              <EditorButton primary disabled={busy} onClick={() => doConnect(repo, installationId)}>
                {busy ? <Loader className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />} Link existing repo
              </EditorButton>
            );
          }
          // The folder already holds a DIFFERENT repo — cloning another one into
          // it would only fail, so don't offer it.
          if (folderOrigin) {
            return (
              <span
                title={`This project folder already contains ${folderOrigin.owner}/${folderOrigin.repo}.`}
                className="inline-flex h-8 cursor-not-allowed select-none items-center gap-1.5 rounded-lg border border-slate-700 px-3 text-xs text-slate-500"
              >
                <Link2 className="h-3.5 w-3.5" /> Clone &amp; link
              </span>
            );
          }
          // Empty / non-GitHub folder — a clone is the right action.
          return (
            <EditorButton primary disabled={busy} onClick={() => doClone(repo, installationId)}>
              {busy ? <Loader className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />} Clone &amp; link
            </EditorButton>
          );
        }}
      />
    </>
  );

  return (
    <div className={SECTIONS}>
      <SettingsSection title="Link a repository" badge={<StatusChip tone="neutral">Not linked</StatusChip>}>
        {error && <Said error={error} />}

        {/* Fast path: this folder is already a GitHub checkout — offer a single
            confirm to link it as-is (always connect, never clone). */}
        {detection.state === 'resolving' && (
          <p className="flex items-center gap-2 text-xs text-slate-400">
            <Loader className="h-3.5 w-3.5 animate-spin" /> Checking this folder for a GitHub checkout…
          </p>
        )}
        {detection.state === 'ready' && (
          <Callout tone="accent">
            <div className="flex flex-wrap items-center gap-3">
              <Github className="h-4 w-4 shrink-0 text-slate-300" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-slate-100">This folder is checked out from {detection.repo.full_name}</div>
                <div className="mt-0.5 text-xs text-slate-400">Link it as-is — no clone; your files and history stay.</div>
              </div>
              <EditorButton
                {...anchorProps('github-link')}
                primary
                disabled={busy}
                onClick={() => doConnect(detection.repo, detection.installationId)}
              >
                {busy ? <Loader className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />} Link this repo
              </EditorButton>
            </div>
          </Callout>
        )}
        {detection.state === 'account_missing' && (
          <Callout tone="neutral">
            This folder is checked out from <span className="font-semibold text-slate-100">{detection.owner}/{detection.repo}</span>.
            Connect the <span className="font-semibold text-slate-100">{detection.owner}</span> GitHub account below to link it as-is.
          </Callout>
        )}
        {detection.state === 'no_access' && (
          <Callout tone="warn">
            <span className="font-semibold">{detection.accountLogin}</span> is connected, but the RunHQ GitHub App can’t see
            {' '}<span className="font-semibold">{detection.owner}/{detection.repo}</span>. Give the App access
            {' '}(Connect a different account → Configure), then come back.
          </Callout>
        )}

        {existingCheckout && (
          <Callout tone="accent">
            <div className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-slate-100">Folder already has {existingCheckout.repo.full_name}.</div>
                <div className="mt-0.5 text-xs text-slate-400">Link it here without cloning?</div>
              </div>
              <EditorButton
                primary
                disabled={busy}
                onClick={() => doConnect(existingCheckout.repo, existingCheckout.installationId)}
              >
                {busy ? <Loader className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5" />} Link existing repo
              </EditorButton>
            </div>
          </Callout>
        )}

        {detection.state === 'ready' && !showManualPicker ? (
          <LinkButton onClick={() => setShowManualPicker(true)} className="-ml-2">
            Link a different repo instead
          </LinkButton>
        ) : (
        // The assistant's `github-link` anchor, also on the fast-path button
        // above. focusAnchor takes the first match in document order, so a
        // detected checkout's one-click link wins whenever it is on the page;
        // the picker is the anchor only when there is no fast path to offer.
        <div {...anchorProps('github-link')} className="space-y-3">
        {canLinkNewRepo ? (
          <RepoSourceChoice
            source={repoSource}
            onSourceChange={setRepoSource}
            defaultName={projectName ?? projectId}
            folderContents={folderContents}
            busy={busy}
            onCreate={(draft) => void doCreate(draft)}
            existing={existingRepoPicker}
          />
        ) : existingRepoPicker}
        </div>
        )}
      </SettingsSection>
    </div>
  );
};
