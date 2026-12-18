import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  GitCommit, GitBranch, GitMerge, GitPullRequest, Loader, AlertTriangle, Github,
  FolderGit2, CheckSquare, ChevronRight, ChevronUp, ChevronDown, ExternalLink, XCircle, Bot, User, Clock,
  Search, X, Trash2, ShieldCheck, PanelLeftClose, PanelLeftOpen,
} from 'lucide-react';
import { TOOLS, useAppStore, useTabStore, useConnectionStore, useJobStore, useTodoStore, useServerStatusStore, applyWorktreeMetrics } from '@runhq/ui';
import type {
  RepoCommit, RepoCommitDiff, RepoBlob, RepoBranches, RepoBranchSummary, RepoWorktree, RepoWorktreeTask, RepoWorktreeDeleteResult, PrAudit, RepoPullRequest, Project, Todo, Job,
  WorktreeMetricsUpdatedPayload,
} from '@runhq/server-protocol';
import { useProjectRepo, RepoRequestError } from '../../hooks/useProjectRepo';
import { useServerHomeNav } from '../../pages/useServerHomeNav';
import { useProjectGithub } from '../../hooks/useProjectGithub';
import { usePrDescription } from '../../hooks/usePrDescription';
import { useDefaultTaskUseWorktree } from '../../hooks/useDefaultTaskUseWorktree';
// Lazy: the diff surfaces reach CodeMirror's language grammars for syntax
// highlighting (~950 KB shared with the Files editor). See ../diff/LazyDiffDetail.
import { LazyDiffDetail as DiffDetail } from '../diff/LazyDiffDetail';
import { PrAuditBadge, PrAuditStatus } from '../github/PrAuditBadge';
import { useAuditFixActivity } from '../github/auditFixActivity';
import { isAutoAuditPending, branchJobStatus } from '../github/autoAuditPending';
import { MergeButton, DraftPrNotice, DRAFT_PR_MERGE_DISABLED_REASON, type MergeMethod } from '../github/MergeButton';
import { usePrMerge, usePrMergeStore, runPrMerge, useMergeBusyLabel } from '../../stores/prMergeStore';
import { BaseSyncChip } from '../github/BaseSyncFeedback';
import { useBaseBranchSyncStore } from '../../stores/baseBranchSyncStore';
import { togglePanelCollapsed, usePanelCollapsed } from '../../stores/collapsiblePanels';
import { PrDescription } from '../github/PrDescription';
import { runConflictResolution, serverSupportsGithubJobDispatch } from '../../hooks/resolveConflicts';
import { PrPreviewButton } from '../pr/PrPreviewButton';
// Lazy, like the diff surfaces — the code browser needs the same syntax
// grammars. See ../reviewEditor/LazyCodeBrowser.
import { LazyCodeBrowser } from '../reviewEditor/LazyCodeBrowser';
import { fetchProject, fetchRemoteBranches } from '../../api/githubApi';
import { seedCodeRef } from './codeBrowserBaseBranch';
import { formatBytes } from '../../utils/formatBytes';
import { WorktreeDeleteDialog } from '../git/WorktreeDeleteDialog';
import { PRIMARY_BUTTON, SECONDARY_BUTTON, SegmentedControl, StatusChip, SubTabs } from '../users/crmControls';

// How many commits we request per branch. Also drives the "N+ commits" header:
// a full page means there may be more history we didn't load, so we don't claim
// an exact total.
const COMMIT_LIMIT = 50;

// The three sub-tabs of the Git tab, in display order. PRs is the default — it's
// the surface most people open the Git tab for.
type SubTab = 'prs' | 'branches' | 'worktrees' | 'code';

function relativeTime(ms: number): string {
  if (!Number.isFinite(ms)) return ''; // tolerate missing/skewed timestamps
  const diff = Date.now() - ms;
  if (diff < 0) return 'just now';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  const mo = Math.floor(d / 30);
  return `${mo}mo ago`;
}


/** Human-readable byte size: "240 B", "24.0 KB", "1.2 MB". */

/** Author/committer attribution: "<author> · via <committer>" when they differ. */
function attribution(c: RepoCommit): string {
  if (c.committer && c.committer !== c.author) return `${c.author} · via ${c.committer}`;
  return c.author;
}

/** Map a failed commit load to a human-facing reason. */
function errorMessage(err: unknown): string {
  if (err instanceof RepoRequestError) {
    switch (err.kind) {
      case 'no-connection':
        return 'Not connected to your workspace server — it may still be starting up.';
      case 'network':
        return "Couldn't reach your workspace server.";
      case 'http':
        return `The workspace server returned an error${err.httpStatus ? ` (${err.httpStatus})` : ''}.`;
    }
  }
  return 'Something went wrong while loading commits.';
}

/** A destructive secondary action — Stop a deploy, Delete worktrees: outlined in the warning colour. */
const DANGER_BUTTON =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-rose-400/40 bg-slate-800/60 px-3.5 text-xs font-medium text-rose-300 transition-colors hover:border-rose-400/60 hover:bg-rose-900/30 disabled:cursor-not-allowed disabled:opacity-40';

/** A pull request's state colour — its list icon. */
const STATE_ICON: Record<RepoPullRequest['state'], string> = {
  open: 'text-emerald-300',
  merged: 'text-indigo-300',
  closed: 'text-rose-300',
};

/** The sub-tabs, in display order. */
const SUB_TABS: ReadonlyArray<{ id: SubTab; label: string }> = [
  { id: 'prs', label: 'PRs' },
  { id: 'branches', label: 'Branches' },
  { id: 'worktrees', label: 'Worktrees' },
  { id: 'code', label: 'Code' },
];

/** The query param holding the open sub-tab, so a refresh reopens it. */
const VIEW_PARAM = 'view';

/** `?view=` → sub-tab; anything unknown reads as absent. */
function parseSubTab(value: string | null): SubTab | null {
  return SUB_TABS.some((t) => t.id === value) ? (value as SubTab) : null;
}

/**
 * The sub-tab the URL implies without a `?view=`: a `?branch=` deep-link means
 * Branches, otherwise PRs (also what `?pr=` means).
 */
function impliedSubTab(prParam: string | null, branchParam: string | null): SubTab {
  return branchParam && !prParam ? 'branches' : 'prs';
}

/** A list row in the PR / branch sidebar — the selected one carries the accent edge. */
const listRow = (active: boolean) =>
  `w-full text-left px-4 py-2.5 flex items-start gap-2.5 border-l-2 transition-colors ${
    active ? 'border-blue-300 bg-slate-800/70' : 'border-transparent hover:bg-slate-800/40'
  }`;

/** A quiet, centred state in place of a pane's content: icon, one line, an optional note, an action. */
const EmptyState: React.FC<{
  icon?: React.ReactNode;
  title: string;
  note?: React.ReactNode;
  children?: React.ReactNode;
}> = ({ icon, title, note, children }) => (
  <div className="flex max-w-sm flex-col items-center gap-2 text-center">
    {icon}
    <p className="text-[15px] font-semibold text-slate-100">{title}</p>
    {note && <p className="text-sm text-slate-400 break-words">{note}</p>}
    {children && <div className="mt-2 flex items-center gap-2">{children}</div>}
  </div>
);

type PullRequestFilter = 'all' | RepoPullRequest['state'];
const DEFAULT_STATUS_FILTER: PullRequestFilter = 'open';
const STATUS_FILTERS: Array<{ value: PullRequestFilter; label: string; empty: string }> = [
  { value: 'all', label: 'All', empty: 'No pull requests.' },
  { value: 'open', label: 'Open', empty: 'No open pull requests.' },
  { value: 'merged', label: 'Merged', empty: 'No merged pull requests.' },
  { value: 'closed', label: 'Closed', empty: 'No closed pull requests.' },
];

/**
 * Case-insensitive substring search across a row's searchable fields. Returns
 * true for an empty/whitespace query so an unfiltered list shows everything.
 */
function matchesQuery(query: string, fields: Array<string | number | null | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((f) => f != null && String(f).toLowerCase().includes(needle));
}

type CommitsState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; commits: RepoCommit[] };

type WorktreesState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; worktrees: RepoWorktree[] };

// The branch summary is supplementary (the commit list stands on its own), so a
// failure degrades to 'unavailable' rather than an error screen. Crucially,
// 'loading' and 'unavailable' are DISTINCT states: collapsing a failed fetch
// into the same null the loading state uses is what left the header spinning
// "Loading branch details…" forever when the endpoint 404s (e.g. a workspace
// server image that predates the /repo/branch-summary route).
type BranchSummaryState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ready'; summary: RepoBranchSummary };

/**
 * GitView — the unified per-project "Git" navbar tab. One left sidebar with
 * three sub-tabs (PRs · Branches · Worktrees); the right pane shows the
 * selection's detail (a PR diff, a commit diff, or a worktree summary). All
 * three diff surfaces reuse the same DiffDetail viewer.
 */
/**
 * The PR list's Merge button, subscribed to just ITS OWN pull request's merge
 * state.
 *
 * This tab renders every open PR at once, so reading the store's whole `merges`
 * Map in `GitView` would re-render the entire tab — every row, every audit badge
 * — whenever ANY merge anywhere in the app changed state, including for pull
 * requests this list isn't even showing (the store is global, and the Map is
 * replaced on each update so Zustand's identity check fires). Selecting one
 * entry per row keeps a merge's re-render to the row that is actually merging.
 *
 * Reads `merging` specifically: the store also keeps an entry for a PR whose
 * last merge FAILED, so "has an entry" would pin the button busy forever and
 * take away the retry.
 */
const PrListMergeButton: React.FC<{
  serverId: string | null;
  projectId: string;
  pr: RepoPullRequest;
  /** True while this tab's own action map has the merge queued (pre-dispatch). */
  localBusy: boolean;
  onMerge: (method: MergeMethod) => void;
}> = ({ serverId, projectId, pr, localBusy, onMerge }) => {
  const mergeRef = useMemo(
    () => ({ serverId, projectId, prNumber: pr.number }),
    [serverId, projectId, pr.number],
  );
  const { merging, mergedBy } = usePrMerge(mergeRef);
  // Same PR, same words as the job header and task panel — see useMergeBusyLabel.
  const busyLabel = useMergeBusyLabel(mergedBy);
  return (
    <MergeButton
      busy={localBusy || merging}
      busyLabel={busyLabel}
      disabled={pr.isDraft}
      disabledReason={DRAFT_PR_MERGE_DISABLED_REASON}
      onMerge={onMerge}
      size="md"
    />
  );
};

export const GitView: React.FC<{ projectId: string }> = ({ projectId }) => {
  const { fetchCommits, fetchBranches, fetchBranchSummary, fetchDiff, fetchTree, fetchBlob, fetchPaths, fetchWorktrees, deleteWorktrees } = useProjectRepo(projectId);
  const {
    link, loading: githubLoading, fetchPullRequests, fetchPullRequest, fetchPullRequestDiff,
    mergePullRequest, closePullRequest, fetchPrAudits, runPrAudit, requestAuditFix,
  } = useProjectGithub(projectId);
  const navigate = useNavigate();
  const serverId = useConnectionStore((s) => s.serverId);
  // The connected server's self-reported capabilities (GET /info). We only offer
  // the one-click coder-dispatch GitHub actions ("Fix issues" on an audit,
  // "Sync in a job" on the base-sync modal) when the server actually advertises
  // it — see serverSupportsGithubJobDispatch. This is authoritative because it
  // comes from the same process that serves those routes, so it never contradicts
  // route availability the way a version-string guess or a bare 404 can.
  const canDispatchGithubJob = useServerStatusStore((s) => serverSupportsGithubJobDispatch(s.features));
  // A cold-start fix's branch needs the linked repository.
  const fixOnBranch = useDefaultTaskUseWorktree() && !!link;
  const createJob = useJobStore((s) => s.createJob);
  // All jobs, so a selected PR can be linked back to the job (and its task) that
  // produced its branch. Matching is by branch — the only PR↔job link that exists.
  const jobs = useJobStore((s) => s.jobs);
  // Canonical "open this job" navigation (selects the project's Jobs tab + job).
  const homeNav = useServerHomeNav(serverId ?? undefined);

  // Deep-link: `?pr=N` (e.g. from a job/task "PR #N" badge) opens that PR's
  // diff directly. Its mere presence also forces the PRs sub-tab.
  // Deep-link: `?branch=<name>` (e.g. from a job header's branch chip) forces the
  // Branches sub-tab and pre-selects that branch so its commits show.
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  // URL-addressed = the pathname is this project's Git tab. The keep-alive tab
  // shell leaves this pane mounted (hidden) while other tabs own the pathname;
  // `?view=` must only be read or written while the Git path itself is live.
  const urlAddressed = location.pathname.endsWith(`/project/${projectId}/${TOOLS.commits.segment}`);
  const prParam = searchParams.get('pr');
  const branchParam = searchParams.get('branch');
  const viewParam = urlAddressed ? parseSubTab(searchParams.get(VIEW_PARAM)) : null;
  // Read by the deep-link effects without re-running them when only the view changes.
  const viewParamRef = useRef(viewParam);
  viewParamRef.current = viewParam;

  // Which sub-tab is showing. The `?view=` a refresh left behind wins; else a
  // `?pr=` deep-link lands on PRs, a `?branch=` deep-link on Branches, and PRs
  // is the default.
  const [subTab, setSubTab] = useState<SubTab>(() => viewParam ?? impliedSubTab(prParam, branchParam));

  // Mirror the open sub-tab into `?view=` so a refresh reopens it. Left off the
  // URL when it is what the URL already implies (bare Git URL → PRs). Also
  // re-fires when this pane becomes URL-addressed again after a tab round-trip
  // (the restored Git pathname arrives without the param).
  useEffect(() => {
    if (!urlAddressed) return;
    const view = subTab === impliedSubTab(prParam, branchParam) ? null : subTab;
    if (searchParams.get(VIEW_PARAM) === view) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (view) next.set(VIEW_PARAM, view);
        else next.delete(VIEW_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [urlAddressed, subTab, prParam, branchParam, searchParams, setSearchParams]);

  // Bumped to force a fresh load of branches, commits and worktrees (Retry).
  const [reloadKey, setReloadKey] = useState(0);

  // ── Worktrees sub-tab state ───────────────────────────────────────────────
  const [worktreesState, setWorktreesState] = useState<WorktreesState>({ status: 'loading' });
  // Free-text search within the worktree table (task title + branch).
  const [worktreeQuery, setWorktreeQuery] = useState('');
  // The worktree row to flash + scroll to when arriving from a PR's "Worktree"
  // link. The nonce lets a repeat click re-trigger the flash even though the
  // branch is unchanged (a bare string prop wouldn't re-fire the effect).
  const [worktreeHighlight, setWorktreeHighlight] = useState<{ branch: string; nonce: number } | null>(null);

  // ── Branches sub-tab state (the former Commits view) ──────────────────────
  const [commitsState, setCommitsState] = useState<CommitsState>({ status: 'loading' });
  const [branchData, setBranchData] = useState<RepoBranches | null>(null);
  // Free-text search within the branch list (matched against the branch name).
  const [branchQuery, setBranchQuery] = useState('');
  // null = "default" (current HEAD); a string = a branch the user explicitly picked.
  // Seeded from a `?branch=` deep-link so the initial commit fetch targets that
  // branch directly rather than loading HEAD first and re-fetching.
  const [activeBranch, setActiveBranch] = useState<string | null>(branchParam);
  // The commit whose diff is open in the detail pane (null = showing the list).
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  // Aggregate summary of the selected branch (divergence + creator), shown as a
  // header above its commit list. Tracks loading/unavailable/ready distinctly so
  // a failed fetch can't be mistaken for "still loading".
  const [branchSummary, setBranchSummary] = useState<BranchSummaryState>({ status: 'loading' });

  // ── PRs sub-tab state ─────────────────────────────────────────────────────
  const [pulls, setPulls] = useState<RepoPullRequest[] | null>(null);
  const [prError, setPrError] = useState<string | null>(null);
  // The PR whose consolidated diff is open (null = showing the list).
  const [selectedPr, setSelectedPr] = useState<number | null>(null);
  // The `?pr=N` deep-link target, fetched individually so its detail renders
  // the moment it arrives — the full list (which pages through the repo's
  // entire PR history server-side) keeps loading in the background. Once the
  // list holds the same PR, the list entry wins (it's the one live updates
  // refresh); this object only bridges the gap.
  const [deepLinkedPull, setDeepLinkedPull] = useState<RepoPullRequest | null>(null);
  const [statusFilter, setStatusFilter] = useState<PullRequestFilter>(DEFAULT_STATUS_FILTER);
  // Free-text search within the PR list (title, #number, author, branches).
  const [prQuery, setPrQuery] = useState('');
  // Latest AI audit per PR number.
  const [audits, setAudits] = useState<Record<number, PrAudit>>({});
  const [auditsAvailable, setAuditsAvailable] = useState(true);
  // Per-PR in-flight action ('merge' | 'close' | 'audit') and last action error.
  const [busy, setBusy] = useState<Record<number, string | undefined>>({});
  const [actionError, setActionError] = useState<Record<number, string | undefined>>({});
  // Per-PR success confirmation for the "Fix issues" dispatch. We stay on the Git
  // tab and show this in place rather than navigating into the coder channel, so
  // the user keeps their context (and never lands on an unrelated job).
  const [fixNotice, setFixNotice] = useState<Record<number, string | undefined>>({});

  // Worktrees load on mount and on retry. Independent of the commit/branch
  // loads so a failure on either side never blocks the other.
  //
  // The list arrives fast because the server does NOT wait on each worktree's
  // disk-size walk or base-divergence computation: those rows come flagged
  // `sizePending` / `divergencePending` and their values are pushed as
  // `worktree-metrics:updated` when measured. We subscribe BEFORE fetching —
  // a measurement that finishes between the request and its response would
  // otherwise be lost (the response still says pending, and no later push
  // would come). Pushes that arrive while the fetch is in flight are buffered
  // and applied on top of the response; each carries the worktree's complete
  // metrics, so applying one that the response already reflects is a no-op.
  //
  // A push that fires while the WebSocket is down is gone for good, and its row
  // would spin forever — so on every (re)connect, if anything is still pending,
  // the list is quietly re-read (it's cheap now: the server answers from its
  // cache, and anything settled meanwhile comes back settled).
  const worktreesStateRef = useRef(worktreesState);
  worktreesStateRef.current = worktreesState;
  useEffect(() => {
    let cancelled = false;
    let loaded = false;
    const buffered: WorktreeMetricsUpdatedPayload[] = [];
    setWorktreesState({ status: 'loading' });
    const unsub = window.server?.github?.onWorktreeMetricsUpdated?.((push) => {
      if (cancelled || push.projectId !== projectId) return;
      if (!loaded) {
        buffered.push(push);
        return;
      }
      setWorktreesState((prev) => {
        if (prev.status !== 'ready') return prev;
        const worktrees = applyWorktreeMetrics(prev.worktrees, push);
        return worktrees === prev.worktrees ? prev : { status: 'ready', worktrees };
      });
    });
    const unsubConnected = window.server?.connection?.onConnected?.(() => {
      const current = worktreesStateRef.current;
      if (cancelled || current.status !== 'ready') return;
      if (!current.worktrees.some((w) => w.sizePending || w.divergencePending)) return;
      fetchWorktrees()
        .then((data) => { if (!cancelled) setWorktreesState({ status: 'ready', worktrees: data.worktrees }); })
        .catch(() => { /* the list on screen stays; the next push or reload recovers */ });
    });
    fetchWorktrees()
      .then((data) => {
        if (cancelled) return;
        loaded = true;
        setWorktreesState({ status: 'ready', worktrees: buffered.reduce(applyWorktreeMetrics, data.worktrees) });
      })
      .catch((err) => {
        if (!cancelled) setWorktreesState({ status: 'error', message: errorMessage(err) });
      });
    return () => { cancelled = true; unsub?.(); unsubConnected?.(); };
  }, [fetchWorktrees, reloadKey, projectId]);

  // Branches load independently of commits — a branch-list failure must not block
  // the commit list (and vice-versa). On any failure we fall back to an empty
  // sidebar rather than leaving it stuck. We deliberately do NOT seed activeBranch
  // from the current branch: the initial commit fetch (no branch arg) already
  // targets HEAD, so seeding would trigger a redundant second fetch.

  // --- Code sub-tab: which revision the file browser is reading -------------
  // "Review the final code in main" is the case this exists for, and the
  // workspace's own checkout is usually a feature branch — so the precedence
  // lives in `seedCodeRef`, which is where it is documented and tested.
  // The branch the reviewer explicitly picked, or null while they haven't.
  // `codeRef` below is DERIVED rather than seeded into state: seeding raced the
  // three async sources feeding `seedCodeRef`, so whichever answered first won
  // permanently — if the local-branch list beat the project fetch, a linked
  // project would open the code browser on the workspace's feature branch and
  // never correct itself when the real base branch arrived.
  const [pickedCodeRef, setPickedCodeRef] = useState<string | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [remoteBranches, setRemoteBranches] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetchProject(projectId)
      .then((p) => {
        if (!cancelled) setProject(p ?? null);
      })
      .catch(() => {
        // Not fatal — the link's default branch and the checkout both stand in.
        if (!cancelled) setProject(null);
      });
    return () => { cancelled = true; };
  }, [projectId]);

  // Remote branch names for the code browser's picker. A workspace usually has
  // only the branches it checked out locally, so without these the picker on a
  // feature-branch checkout would offer one or two names — and `main` itself is
  // frequently remote-only. The server resolves those through `origin/`.
  useEffect(() => {
    let cancelled = false;
    fetchRemoteBranches(projectId)
      .then((names) => {
        if (!cancelled) setRemoteBranches(names ?? []);
      })
      .catch(() => {
        // Best-effort: the picker still lists local branches and the base.
        if (!cancelled) setRemoteBranches([]);
      });
    return () => { cancelled = true; };
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    setBranchData(null);
    fetchBranches()
      .then((data) => {
        if (!cancelled) setBranchData(data ?? { current: null, branches: [] });
      })
      .catch(() => {
        if (!cancelled) setBranchData({ current: null, branches: [] });
      });
    return () => { cancelled = true; };
  }, [fetchBranches, reloadKey]);

  const resolvedBase = seedCodeRef(project, link, branchData?.current);
  // The reviewer's choice always wins; until they make one this tracks the best
  // answer available, so a late-arriving base branch corrects an early guess.
  const codeRef = pickedCodeRef ?? resolvedBase;

  // Branches offered in the browser's picker: everything the reviewer could
  // reasonably want to read — local branches, the remote's branches (which a
  // workspace on a feature branch mostly does NOT have locally), and the base
  // branch, with the base first because it is what this surface is for.
  const codeBranches = useMemo(() => {
    const names = new Set<string>();
    if (resolvedBase) names.add(resolvedBase);
    for (const b of branchData?.branches ?? []) names.add(b.name);
    for (const b of remoteBranches) names.add(b);
    return [...names];
  }, [branchData, remoteBranches, resolvedBase]);

  // Commits load whenever the user picks a branch, and on retry. Loaded in
  // parallel with branches (no gating) so the first paint isn't serialized
  // behind two round-trips to the workspace server.
  useEffect(() => {
    let cancelled = false;
    setCommitsState({ status: 'loading' });
    const opts = activeBranch
      ? { limit: COMMIT_LIMIT, branch: activeBranch }
      : { limit: COMMIT_LIMIT };
    fetchCommits(opts)
      .then((list) => {
        if (!cancelled) setCommitsState({ status: 'ready', commits: list });
      })
      .catch((err) => {
        if (!cancelled) setCommitsState({ status: 'error', message: errorMessage(err) });
      });
    return () => { cancelled = true; };
  }, [fetchCommits, activeBranch, reloadKey]);

  // Branch summary loads alongside the commit list whenever the highlighted
  // branch changes. Independent of the commit load so a summary failure leaves
  // the commit list intact (and vice-versa); degrades to 'unavailable' on error.
  const summaryBranch = activeBranch ?? branchData?.current ?? null;
  useEffect(() => {
    if (!summaryBranch) { setBranchSummary({ status: 'unavailable' }); return; }
    let cancelled = false;
    setBranchSummary({ status: 'loading' });
    fetchBranchSummary(summaryBranch)
      .then((s) => {
        if (cancelled) return;
        // A successful response with no body (legacy/empty) is still resolved —
        // treat it as unavailable so the header stops spinning either way.
        setBranchSummary(s ? { status: 'ready', summary: s } : { status: 'unavailable' });
      })
      .catch(() => { if (!cancelled) setBranchSummary({ status: 'unavailable' }); });
    return () => { cancelled = true; };
  }, [fetchBranchSummary, summaryBranch, reloadKey]);

  // Ordering for the fetches that write `pulls`. The list crawl is slow (the
  // cloud API pages the repo's whole PR history), so two fetches routinely
  // overlap — e.g. the initial load and a `pr:linked` refetch. The rule is
  // "newest COMPLETED result wins": a fetch may apply its result only if no
  // later-started fetch has already applied one. An older crawl landing late
  // can't overwrite fresher data (a just-merged PR flipping back to "open"
  // would re-offer a Merge GitHub refuses) — but a newer fetch that FAILS
  // never blocks an older in-flight result, because dropping the only usable
  // data would strand the sidebar on its spinner.
  const pullsFetchSeq = useRef(0);   // last STARTED fetch
  const pullsAppliedSeq = useRef(0); // last fetch whose result was applied

  // A link change switches the data source: results from fetches started
  // against the previous repo must never apply — they would render another
  // repository's PRs under this repo's merge/close callbacks. Invalidate at
  // RENDER time (the same render-time-ref idiom as TabContent's keep-alive),
  // not in an effect: passive effects flush after paint, and a crawl
  // resolving in that window would slip past an effect-only invalidation.
  const pullsLink = useRef(link);
  if (pullsLink.current !== link) {
    pullsLink.current = link;
    pullsAppliedSeq.current = pullsFetchSeq.current;
  }

  // Pull requests load once the project's GitHub link resolves, and on retry.
  /**
   * Publish who is merging each of these pull requests into the shared store.
   *
   * This tab fetches PRs into its OWN local state rather than through
   * `branchStatusStore`, so it doesn't get the seeding that store does. Without
   * this, reloading straight onto the Git tab while someone is mid-merge paints
   * a live Merge button for that PR — clicking it just earns a 409, which is
   * exactly the "button looks ready but isn't" bug this whole change exists to
   * remove. Pass `mergeInFlight` through untouched: `undefined` means the source
   * didn't report it and must not clear anything.
   */
  const seedMergeState = useCallback((list: RepoPullRequest[]) => {
    for (const pr of list) {
      usePrMergeStore.getState().applyServerState(
        { serverId, projectId, prNumber: pr.number },
        pr.mergeInFlight,
      );
    }
  }, [serverId, projectId]);

  const loadPulls = useCallback(async () => {
    const seq = ++pullsFetchSeq.current;
    setPrError(null);
    setPulls(null);
    try {
      // Audit fetch failures (e.g. version-skewed servers without the
      // endpoint) must not sink the whole tab. If the server does not expose
      // audit routes, hide the run button instead of showing a broken action.
      const [list, auditList] = await Promise.all([
        fetchPullRequests('all'),
        fetchPrAudits()
          .then((items) => {
            setAuditsAvailable(true);
            return items;
          })
          .catch(() => {
            setAuditsAvailable(false);
            return [] as PrAudit[];
          }),
      ]);
      if (seq <= pullsAppliedSeq.current) return; // a newer fetch already landed
      pullsAppliedSeq.current = seq;
      // Applying data proves the surface is healthy — clear any error a newer
      // (failed) fetch surfaced in the meantime, or it would sit on top of
      // this list forever (the sidebar renders the error over the data).
      setPrError(null);
      setPulls(list);
      seedMergeState(list);
      setAudits(Object.fromEntries(auditList.map((a) => [a.prNumber, a])));
    } catch (err) {
      if (seq <= pullsAppliedSeq.current) return; // newer data is on screen — no error flash
      setPrError(err instanceof Error ? err.message : 'Failed to load pull requests');
    }
  }, [fetchPullRequests, fetchPrAudits, seedMergeState]);

  useEffect(() => {
    // An explicit retry also refreshes the data source — invalidate whatever
    // is still in flight so a pre-retry crawl can't apply over the retry's
    // result. (Link changes are invalidated at render time above.)
    pullsAppliedSeq.current = pullsFetchSeq.current;
    if (link) void loadPulls();
  }, [link, loadPulls, reloadKey]);

  // Live audit updates (auto-audits triggered by job completion finish while
  // the tab is open; manual runs complete seconds later).
  useEffect(() => {
    const unsub = window.server?.github?.onPrAuditUpdated?.(({ audit }) => {
      if (audit.projectId !== projectId) return;
      setAudits((prev) => ({ ...prev, [audit.prNumber]: audit }));
    });
    return () => { unsub?.(); };
  }, [projectId]);

  // Live PR-linked updates. A `pr:linked` push fires when a PR is opened/linked
  // or promoted out of draft — e.g. the task goes Done and the server un-drafts
  // its PR. Unlike the job header (which has a per-branch live PR hook), GitView
  // reads its Merge button / "draft" badge from the `pulls` list, so without
  // this the button would stay locked and the badge stale until a manual tab
  // reload. Re-fetch the list quietly (no loading flash) — the pulls endpoint
  // reads isDraft live from GitHub, so a refetch is all that's needed.
  useEffect(() => {
    const unsub = window.server?.github?.onPrLinked?.((p) => {
      if (p.projectId && p.projectId !== projectId) return;
      const seq = ++pullsFetchSeq.current;
      void fetchPullRequests('all')
        .then((list) => {
          if (seq <= pullsAppliedSeq.current) return; // a newer fetch already landed
          pullsAppliedSeq.current = seq;
          // This refresh proves the pipeline works — clear any error a
          // concurrent full load may have surfaced in the meantime.
          setPrError(null);
          setPulls(list);
          seedMergeState(list);
        })
        .catch(() => { /* transient; an older in-flight load may still land, and retry recovers */ });
    });
    return () => { unsub?.(); };
  }, [projectId, fetchPullRequests, seedMergeState]);

  // A `?pr=N` deep-link forces the PRs sub-tab (unless `?view=` names another) and selects that PR immediately —
  // the detail pane must not wait for the full list. The PR object itself comes
  // from whichever source resolves first: the single-PR fast path below or the
  // background list load (we fetch all states, so a merged/closed PR is found).
  useEffect(() => {
    if (!prParam) return;
    // A `?view=` alongside is the sub-tab the person moved to before a refresh.
    if (!viewParamRef.current) setSubTab('prs');
    const n = Number(prParam);
    if (Number.isFinite(n)) setSelectedPr(n);
  }, [prParam]);

  // Deep-link fast path: fetch just the target PR (one GitHub round-trip
  // server-side) so its detail renders while the list is still paging. Failure
  // is silent — on a version-skewed server without the single-PR route the
  // list load covers it, exactly as before this fast path existed.
  useEffect(() => {
    // Any change to the deep-link target or the repo link invalidates the
    // bridge object: a PR fetched from a previously linked repo must never
    // keep rendering (with THIS repo's merge/close callbacks) after a relink.
    setDeepLinkedPull(null);
    if (!prParam || !link) return;
    const n = Number(prParam);
    if (!Number.isFinite(n)) return;
    let cancelled = false;
    fetchPullRequest(n)
      .then((pull) => { if (!cancelled && pull) { setDeepLinkedPull(pull); seedMergeState([pull]); } })
      .catch(() => { /* the background list load is the fallback */ });
    return () => { cancelled = true; };
  }, [prParam, link, fetchPullRequest, seedMergeState]);

  // A `?branch=<name>` deep-link forces the Branches sub-tab and selects that
  // branch. Re-runs if the param changes while the tab is already mounted (e.g.
  // clicking a different job's branch chip); a bare visit leaves the user's
  // current selection untouched.
  useEffect(() => {
    if (!branchParam) return;
    if (!viewParamRef.current) setSubTab('branches');
    setSelectedSha(null);
    setActiveBranch(branchParam);
  }, [branchParam]);

  const selectBranch = useCallback((name: string) => {
    setSelectedSha(null); // switching branch returns to the list
    setActiveBranch(name);
  }, []);
  const retry = useCallback(() => setReloadKey((k) => k + 1), []);
  // Bulk-delete the given worktrees. Returns the per-branch outcome so the table
  // can keep any failures selected and surface why.
  //
  // The result names exactly what was removed — each deleted branch's worktree
  // AND its local branch — and nothing else in the repo changes, so the removed
  // rows are dropped in place rather than reloading the tab: a reload would put
  // the whole table back behind its loading state (losing scroll and the
  // remaining rows' measured metrics) and refetch commits/PRs for no reason.
  const handleDeleteWorktrees = useCallback(
    async (branches: string[]): Promise<RepoWorktreeDeleteResult> => {
      const result = await deleteWorktrees(branches);
      if (result.deleted.length === 0) return result;
      const gone = new Set(result.deleted);
      setWorktreesState((prev) =>
        prev.status === 'ready'
          ? { status: 'ready', worktrees: prev.worktrees.filter((w) => !gone.has(w.branch)) }
          : prev,
      );
      setBranchData((prev) =>
        prev ? { ...prev, branches: prev.branches.filter((b) => !gone.has(b.name)) } : prev,
      );
      // A Branches view left open on a now-deleted branch falls back to HEAD.
      if (activeBranch !== null && gone.has(activeBranch)) {
        setSelectedSha(null);
        setActiveBranch(null);
      }
      return result;
    },
    [deleteWorktrees, activeBranch],
  );
  const integrateGithub = useCallback(() => {
    useAppStore.getState().setProjectSettingsSection('github');
    useTabStore.getState().selectTab(projectId, 'settings');
  }, [projectId]);

  // Branch link (from a worktree row or a PR header): jump to the Branches
  // sub-tab and select that branch so its commits show on the right.
  const openBranch = useCallback((branch: string) => {
    setSelectedSha(null);
    setActiveBranch(branch);
    setSubTab('branches');
  }, []);

  // PR → worktree link: jump to the Worktrees sub-tab and flash the row for the
  // PR branch's worktree so it's obvious which one you came for.
  const openWorktree = useCallback((branch: string) => {
    setSubTab('worktrees');
    setWorktreeHighlight((prev) => ({ branch, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  // Worktree → task link: open the task in the Todo tab. We route through the
  // legacy `channel?todo=` bridge (the same path "View Task" uses): the tab
  // shell's URL→store sync detects `?todo=`, forces the Todo tab and carries the
  // query through, so the task opens reliably from this other tab.
  const openTask = useCallback(
    (task: NonNullable<RepoWorktree['task']>) => {
      if (!serverId) return;
      navigate(`/server/${serverId}/channel/${task.channelId}?todo=${encodeURIComponent(task.id)}`);
    },
    [navigate, serverId],
  );

  // ── PR actions ────────────────────────────────────────────────────────────
  const setActionState = (n: number, action?: string, err?: string) => {
    setBusy((prev) => ({ ...prev, [n]: action }));
    setActionError((prev) => ({ ...prev, [n]: err }));
    // Starting/finishing an action clears the previous "Fix issues" confirmation.
    setFixNotice((prev) => ({ ...prev, [n]: undefined }));
  };

  // The merge itself runs through `prMergeStore`, so its in-flight state is
  // published against the PULL REQUEST rather than this tab: leaving the Git tab
  // mid-merge (or watching the same PR from the job header) no longer shows a
  // fresh, clickable Merge button for a merge that is still running, and a second
  // one can't be fired. This tab's own `busy` map still drives its other actions.
  const handleMerge = useCallback(async (n: number, method: MergeMethod, baseRef: string, headRef: string) => {
    setActionState(n, 'merge');
    const outcome = await runPrMerge({ serverId, projectId, prNumber: n }, async () => {
      const result = await mergePullRequest(n, method, { baseRef, headRef });
      if (!result?.merged) throw new Error(result?.message || 'GitHub refused the merge');
      return result;
    });
    if (outcome.status === 'busy') {
      setActionState(n, undefined);
      return;
    }
    if (outcome.status === 'failed') {
      setActionState(n, undefined, outcome.error.message || 'Merge failed');
      return;
    }
    await loadPulls();
    setActionState(n, undefined);
    // How the local base branch was reconciled goes to the project-keyed store
    // — the same place the workspace's broadcast of this merge lands — so it is
    // one failure, one modal, one chip, on every surface of the project.
    if (outcome.result.baseSync) {
      useBaseBranchSyncStore.getState().apply(
        { projectId, trigger: 'pr_merged', sync: outcome.result.baseSync, branch: headRef },
        { live: true },
      );
    }
  }, [mergePullRequest, loadPulls, serverId, projectId]);

  const handleClose = useCallback(async (n: number) => {
    setActionState(n, 'close');
    try {
      const result = await closePullRequest(n);
      if (!result?.closed) throw new Error(result?.message || 'GitHub refused to close the PR');
      setSelectedPr((cur) => (cur === n ? null : cur));
      await loadPulls();
      setActionState(n, undefined);
    } catch (err) {
      setActionState(n, undefined, err instanceof Error ? err.message : 'Close failed');
    }
  }, [closePullRequest, loadPulls]);

  const handleAudit = useCallback(async (n: number) => {
    setActionState(n, 'audit');
    try {
      const audit = await runPrAudit(n);
      if (audit) setAudits((prev) => ({ ...prev, [n]: audit }));
      setActionState(n, undefined);
    } catch (err) {
      const unsupported = err instanceof Error && err.message === 'Not found';
      if (unsupported) setAuditsAvailable(false);
      setActionState(
        n,
        undefined,
        unsupported
          ? 'PR audits are not available on this server.'
          : err instanceof Error ? err.message : 'Audit failed to start',
      );
    }
  }, [runPrAudit]);

  // Records the outcome of an audit-fix dispatch in place. The server reopens the
  // job and drives its coder; `dispatched` tells us whether the coder actually
  // started. We stay on the Git tab either way — a success confirmation when it
  // did, an honest error when the findings were delivered but the agent couldn't
  // be started (so the user knows to open the job and nudge it, rather than
  // being dropped on an unrelated coder channel with no idea what happened).
  const reportFixDispatch = useCallback((n: number, dispatched: boolean) => {
    if (dispatched) {
      setActionState(n, undefined);
      setFixNotice((prev) => ({ ...prev, [n]: 'Sent to the agent — the job was reopened and it’s now working on the fixes.' }));
    } else {
      setActionState(n, undefined, 'Delivered the findings, but the agent couldn’t be started automatically. Open the job to nudge it.');
    }
  }, []);

  // Cold-start completion: create a job on the audited task (it reuses the
  // PR's branch), then re-run the fix so the findings are
  // delivered to the new coder. Same as handleFix, we stay on the Git tab and
  // confirm the dispatch in place instead of navigating into the coder channel.
  const handleAssignFix = useCallback(async (todoId: string, prNumber: number, createBranch: boolean) => {
    setActionState(prNumber, 'fix');
    try {
      await createJob({ projectId, todoId, createBranch });
      const result = await requestAuditFix(prNumber);
      reportFixDispatch(prNumber, !!(result && 'dispatched' in result && result.dispatched));
    } catch (err) {
      setActionState(prNumber, undefined, err instanceof Error ? err.message : 'Could not start the fix');
    }
  }, [createJob, requestAuditFix, projectId, reportFixDispatch]);

  // "Fix issues" on a failing audit. If a job for the PR exists, the server
  // reopens it and dispatches its coder. We deliberately stay on the Git tab and
  // confirm the dispatch in place — we do NOT navigate into the coder channel,
  // because that bare-channel route resolved to an unrelated project/job when the
  // channel wasn't loaded client-side (the same pitfall the base-sync flow
  // already avoids). If no job exists but the audited task is known, a fresh job
  // goes on it (handleAssignFix above).
  const handleFix = useCallback(async (n: number) => {
    setActionState(n, 'fix');
    try {
      const result = await requestAuditFix(n);
      if (result && 'needsAgent' in result) {
        const todo = await window.server?.todos?.get(result.todoId);
        setActionState(n, undefined, todo ? undefined : 'Couldn’t find the task this pull request belongs to.');
        if (todo) void handleAssignFix(todo.id, n, fixOnBranch);
        return;
      }
      reportFixDispatch(n, !!result?.dispatched);
    } catch (err) {
      // The action is only offered when the server advertises githubJobDispatch
      // (see canDispatchGithubJob), so we never guess "out of date" from a bare
      // 404 the way this used to — a failure here is a genuine, honest error.
      setActionState(n, undefined, err instanceof Error ? err.message : 'Could not start the fix');
    }
  }, [requestAuditFix, reportFixDispatch, fixOnBranch, handleAssignFix]);

  // Action cluster shown in the PR diff-detail header. The header has no separate
  // state badge, so it gets a "Merged"/"Closed" pill once the PR is resolved.
  // `auditPanel` lets the audit badge be the single toggle for the full report
  // below (no always-on collapsed row) — pressing it expands or hides the panel.
  const renderPrActions = (pr: RepoPullRequest, auditPanel: { open: boolean; toggle: () => void }) => (
    <>
      <PrAuditBadge
        audit={audits[pr.number]}
        onOpen={auditPanel.toggle}
        expanded={auditPanel.open}
        onRun={auditsAvailable ? () => void handleAudit(pr.number) : undefined}
        unavailableReason={!auditsAvailable ? 'PR audits are not available on this server.' : undefined}
        starting={busy[pr.number] === 'audit'}
        autoAuditPending={isAutoAuditPending({
          prState: pr.state,
          autoAuditEnabled: !!link?.autoAuditEnabled,
          // `audits` is populated by the same load as `pulls`, so a non-null
          // `pulls` means both have landed.
          settled: !githubLoading && pulls !== null,
          audit: audits[pr.number],
          // Unlike the job/task views this tab has no job in hand, so find the
          // one that owns the PR's head branch — that job's completion is what
          // would trigger the audit. Scoped to THIS project: the job store spans
          // every project and branch names collide across them.
          branchJobStatus: branchJobStatus(jobs.values(), projectId, pr.headRef),
        })}
      />
      {pr.state === 'open' ? (
        <>
          {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
          <span onClick={(e) => e.stopPropagation()}>
            <PrPreviewButton projectId={projectId} branch={pr.headRef} />
          </span>
          <PrListMergeButton
            serverId={serverId}
            projectId={projectId}
            pr={pr}
            localBusy={busy[pr.number] === 'merge'}
            onMerge={(method) => void handleMerge(pr.number, method, pr.baseRef, pr.headRef)}
          />
          <CloseButton
            busy={busy[pr.number] === 'close'}
            onClose={() => void handleClose(pr.number)}
          />
        </>
      ) : (
        <StatePill state={pr.state} />
      )}
    </>
  );

  // ── Derived ───────────────────────────────────────────────────────────────
  // Normalize against version skew: a legacy server may send branches as bare
  // name strings instead of { name, updatedAt } records.
  const branches = (branchData?.branches ?? []).map((b: any) =>
    typeof b === 'string' ? { name: b, updatedAt: NaN } : b,
  );
  // Most-recently-updated first. The server already sorts by committerdate, but
  // sort here too so the ordering is guaranteed client-side and entries without
  // a valid timestamp (legacy/skew) sink to the bottom rather than floating up.
  const sortedBranches = [...branches].sort((a, b) => {
    const at = Number.isFinite(a.updatedAt) ? a.updatedAt : -Infinity;
    const bt = Number.isFinite(b.updatedAt) ? b.updatedAt : -Infinity;
    return bt - at;
  });
  // With no explicit pick, the "active" branch for highlighting is the current one.
  const effectiveActive = activeBranch ?? branchData?.current ?? null;
  // Branch list narrowed by the search box (matched against the branch name).
  const visibleBranches = sortedBranches.filter((b) => matchesQuery(branchQuery, [b.name]));

  // The commit open in the detail pane, if any (only meaningful once loaded).
  const selectedCommit =
    selectedSha && commitsState.status === 'ready'
      ? commitsState.commits.find((c) => c.sha === selectedSha) ?? null
      : null;

  const worktrees = worktreesState.status === 'ready' ? worktreesState.worktrees : [];

  const visiblePulls = useMemo(
    () => {
      if (!pulls) return [];
      const byStatus = statusFilter === 'all' ? pulls : pulls.filter((p) => p.state === statusFilter);
      return byStatus.filter((p) =>
        matchesQuery(prQuery, [p.title, p.number, `#${p.number}`, p.author, p.headRef, p.baseRef]),
      );
    },
    [pulls, statusFilter, prQuery],
  );
  // The list entry wins once loaded (live updates refresh it); the individually
  // fetched deep-link object bridges the gap while the list is still paging.
  const selectedPullRequest =
    selectedPr != null
      ? pulls?.find((p) => p.number === selectedPr)
        ?? (deepLinkedPull?.number === selectedPr ? deepLinkedPull : null)
      : null;

  // The job that produced the selected PR's branch, if one is still around. A PR
  // links to a job only by branch (`gitBranch === headRef`) — externally/bot
  // opened PRs and PRs whose job was deleted simply resolve to nothing.
  const prJob = useMemo<Job | null>(() => {
    if (!selectedPullRequest) return null;
    return (
      Array.from(jobs.values()).find(
        (j) => j.projectId === projectId && j.gitBranch === selectedPullRequest.headRef,
      ) ?? null
    );
  }, [jobs, projectId, selectedPullRequest]);

  // The task behind the selected PR, for a "back to the task" link. Prefer the
  // worktree's task (purpose-built for Todo-tab deep-linking); fall back to the
  // matching job's todo so the link survives after the worktree is cleaned up.
  const prTask = useMemo<RepoWorktreeTask | null>(() => {
    if (!selectedPullRequest) return null;
    const fromWorktree = worktrees.find((w) => w.branch === selectedPullRequest.headRef)?.task;
    if (fromWorktree) return fromWorktree;
    if (prJob?.todoId) {
      const todo = useTodoStore.getState().getTodo(prJob.todoId);
      if (todo) return { id: todo.id, title: todo.title, channelId: todo.channelId };
    }
    return null;
  }, [selectedPullRequest, worktrees, prJob]);

  // Only an *open* job gets a "View job" link — a completed/closed job has no
  // live session to return to (the task link still covers it).
  const prOpenJob = prJob && prJob.status !== 'completed' ? prJob : null;

  // The worktree backing this PR's branch, if it's still on disk — drives the
  // header's "Worktree" link. Same branch join used everywhere else; a merged &
  // cleaned-up (or externally-opened) PR simply has none.
  const prWorktree = useMemo<RepoWorktree | null>(() => {
    if (!selectedPullRequest) return null;
    return worktrees.find((w) => w.branch === selectedPullRequest.headRef) ?? null;
  }, [selectedPullRequest, worktrees]);

  // The PR / branch list beside the diff, folded away by its toggle in the
  // sub-tab bar — a persisted working-style preference (a reviewer reading a
  // wide diff wants the width back). Only PRs and Branches have the list;
  // Worktrees and Code lay themselves out.
  const listCollapsed = usePanelCollapsed('git-list');
  // With no repository linked there are no pull requests to list: the detail
  // pane says so (once) and offers the link, so the list column steps aside.
  const prListUnavailable = subTab === 'prs' && !githubLoading && !link;
  const hasList = (subTab === 'prs' && !prListUnavailable) || subTab === 'branches';

  return (
    <div className="h-full flex flex-col bg-slate-900">
      {/* Header: the tool's title and its views, full width directly under the
          main navbar; the linked repository (and any standing base-branch
          problem) on the right. */}
      <div className="flex shrink-0 items-center gap-3 border-b border-slate-700/70 px-3 sm:px-5">
        {hasList && (
          <ListToggleButton collapsed={listCollapsed} onToggle={() => togglePanelCollapsed('git-list')} />
        )}
        <h2 className="hidden sm:block mr-2 text-lg font-semibold tracking-tight text-slate-100">Git</h2>
        <SubTabs tabs={SUB_TABS} value={subTab} onChange={setSubTab} label="Git views" />
        <div className="ml-auto flex min-w-0 items-center gap-3 pl-2">
          {/* The project's standing "local base wasn't updated", whatever moved
              the base — a push straight to it or the boot catch-up stem from no
              job, so no job or PR header shows them; this is their home. */}
          <BaseSyncChip projectId={projectId} scope="project" />
          {link && (
            <a
              href={`https://github.com/${link.repoOwner}/${link.repoName}`}
              target="_blank"
              rel="noopener noreferrer"
              title="Open the repository on GitHub"
              className="hidden md:inline-flex min-w-0 items-center gap-1.5 text-sm text-slate-400 hover:text-slate-200"
            >
              <Github className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{link.repoOwner}/{link.repoName}</span>
            </a>
          )}
        </div>
      </div>

      {/* Content row: PRs and branches pair an optional list with the detail
          pane; Worktrees and Code own the full row. Selecting an item keeps its
          detail open if the list is then hidden. */}
      <div className="flex-1 min-h-0 flex">
        {subTab === 'code' ? (
          // The browser brings its own file tree, so it takes the whole row.
          // Held back until the base branch resolves: mounting it with no ref
          // would show an empty tree that never fills in.
          codeRef === null ? (
            <div className="flex-1 flex items-center justify-center">
              <div className="flex items-center gap-2 text-sm text-slate-400">
                <Loader className="w-4 h-4 animate-spin" /> Loading branches…
              </div>
            </div>
          ) : (
          <LazyCodeBrowser
            gitRef={codeRef}
            branches={codeBranches}
            onChangeRef={setPickedCodeRef}
            fetchTree={fetchTree}
            fetchBlob={fetchBlob}
            fetchPaths={fetchPaths}
          />
          )
        ) : subTab === 'worktrees' ? (
          <WorktreeTable
            state={worktreesState}
            query={worktreeQuery}
            onQuery={setWorktreeQuery}
            onRetry={retry}
            onDelete={handleDeleteWorktrees}
            onOpenBranch={openBranch}
            onOpenTask={openTask}
            highlight={worktreeHighlight}
          />
        ) : (
        <>
        {!listCollapsed && !prListUnavailable && (
        <aside className="w-80 shrink-0 border-r border-slate-700/70 flex flex-col overflow-hidden">
          {subTab === 'prs' ? (
            <PrSidebar
              githubLoading={githubLoading}
              pulls={pulls}
              error={prError}
              statusFilter={statusFilter}
              onStatusFilter={setStatusFilter}
              query={prQuery}
              onQuery={setPrQuery}
              visiblePulls={visiblePulls}
              selectedPr={selectedPr}
              audits={audits}
              onSelect={setSelectedPr}
              onRetry={() => void loadPulls()}
            />
          ) : (
            <>
              {sortedBranches.length > 0 && (
                <SidebarSearch value={branchQuery} onChange={setBranchQuery} placeholder="Search branches…" />
              )}
              <div className="flex-1 overflow-y-auto">
                {visibleBranches.length === 0 ? (
                  <div className="px-4 py-6 text-sm text-slate-400">
                    {sortedBranches.length === 0 ? 'No branches.' : 'No branches match your search.'}
                  </div>
                ) : (
                  <ul>
                    {visibleBranches.map((b) => {
                      const isActive = b.name === effectiveActive;
                      const isCurrent = b.name === branchData?.current;
                      const when = relativeTime(b.updatedAt);
                      return (
                        <li key={b.name}>
                          <button
                            type="button"
                            aria-current={isActive ? 'true' : undefined}
                            onClick={() => selectBranch(b.name)}
                            className={listRow(isActive)}
                          >
                            <GitBranch className={`w-4 h-4 mt-0.5 shrink-0 ${isActive ? 'text-blue-300' : 'text-slate-500'}`} />
                            <span className="flex-1 min-w-0">
                              <span className="block truncate font-mono text-[13px] text-slate-100">{b.name}</span>
                              {when && (
                                <span className="mt-0.5 block truncate text-xs text-slate-400">last commit {when}</span>
                              )}
                            </span>
                            {isCurrent && (
                              <span className="mt-0.5" title="The branch the workspace has checked out">
                                <StatusChip tone="neutral">HEAD</StatusChip>
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </>
          )}
        </aside>
        )}

      {/* Right panel — PR diff, worktree detail, or the commit list / diff. */}
      <div className="flex-1 min-w-0 flex flex-col">
        {subTab === 'prs' ? (
          <PrDetail
            link={!!link}
            githubLoading={githubLoading}
            error={prError}
            pull={selectedPullRequest}
            actionError={selectedPullRequest ? actionError[selectedPullRequest.number] : undefined}
            fixNotice={selectedPullRequest ? fixNotice[selectedPullRequest.number] : undefined}
            audit={selectedPullRequest ? audits[selectedPullRequest.number] ?? null : null}
            renderActions={renderPrActions}
            loadDiff={(n) => fetchPullRequestDiff(n)}
            fetchPullRequest={fetchPullRequest}
            onIntegrate={integrateGithub}
            onRetry={() => void loadPulls()}
            hasAnyPull={(pulls?.length ?? 0) > 0}
            onShowList={listCollapsed ? () => togglePanelCollapsed('git-list') : undefined}
            onFix={selectedPullRequest && canDispatchGithubJob ? () => void handleFix(selectedPullRequest.number) : undefined}
            fixing={selectedPullRequest ? busy[selectedPullRequest.number] === 'fix' : false}
            onReaudit={selectedPullRequest && auditsAvailable ? () => void handleAudit(selectedPullRequest.number) : undefined}
            reauditing={selectedPullRequest ? busy[selectedPullRequest.number] === 'audit' : false}
            task={prTask}
            onOpenTask={openTask}
            job={prOpenJob}
            onOpenJob={(job) => homeNav?.onOpenJob(job)}
            worktree={prWorktree}
            onOpenBranch={openBranch}
            onOpenWorktree={openWorktree}
            fetchBlob={fetchBlob}
          />
        ) : selectedCommit ? (
          <DiffDetail
            title={
              <>
                <span className="text-lg font-semibold tracking-tight">{selectedCommit.subject}</span>
                <div className="mt-1 text-xs text-slate-400 flex items-center gap-2 font-normal">
                  <code className="font-mono text-slate-300">{selectedCommit.shortSha}</code>
                  <span aria-hidden="true">·</span>
                  <span>{attribution(selectedCommit)}</span>
                  <span aria-hidden="true">·</span>
                  <span>{relativeTime(selectedCommit.timestamp)}</span>
                </div>
              </>
            }
            loadKey={`commit:${selectedCommit.sha}`}
            load={() => fetchDiff(selectedCommit.sha)}
            onBack={() => setSelectedSha(null)}
            contentRef={selectedCommit.sha}
            fetchBlob={fetchBlob}
          />
        ) : (
          <div className="flex-1 min-w-0 flex flex-col">
            {effectiveActive && (
              <BranchSummaryHeader branchName={effectiveActive} state={branchSummary} />
            )}
            <div className="flex-1 min-w-0 overflow-y-auto">
            {commitsState.status === 'loading' ? (
              <div className="h-full flex items-center justify-center">
                <div className="flex items-center gap-2 text-sm text-slate-400">
                  <Loader className="w-4 h-4 animate-spin" /> Loading commits…
                </div>
              </div>
            ) : commitsState.status === 'error' ? (
              <div className="h-full flex items-center justify-center p-6">
                <EmptyState
                  icon={<AlertTriangle className="w-6 h-6 text-amber-300" aria-hidden="true" />}
                  title="Couldn’t load commits"
                  note={commitsState.message}
                >
                  <button type="button" onClick={retry} className={PRIMARY_BUTTON}>
                    Retry
                  </button>
                  <button type="button" onClick={integrateGithub} className={SECONDARY_BUTTON}>
                    <Github className="w-3.5 h-3.5" /> GitHub settings
                  </button>
                </EmptyState>
              </div>
            ) : commitsState.commits.length === 0 ? (
              <div className="h-full flex items-center justify-center p-6">
                <EmptyState
                  icon={<GitCommit className="w-6 h-6 text-slate-500" aria-hidden="true" />}
                  title="No commits to show"
                  note="Link a GitHub repository to browse its history."
                >
                  <button type="button" onClick={integrateGithub} className={PRIMARY_BUTTON}>
                    <Github className="w-3.5 h-3.5" /> Integrate GitHub
                  </button>
                </EmptyState>
              </div>
            ) : (
              <>
                <div className="px-5 pb-1.5 pt-4 text-xs font-semibold text-slate-400">
                  {commitsState.commits.length}
                  {commitsState.commits.length >= COMMIT_LIMIT ? '+' : ''}{' '}
                  {commitsState.commits.length === 1 ? 'commit' : 'commits'}
                </div>
                <ul className="divide-y divide-slate-700/60 border-y border-slate-700/60">
                  {commitsState.commits.map((cmt) => (
                    <li key={cmt.sha}>
                      <button
                        type="button"
                        onClick={() => setSelectedSha(cmt.sha)}
                        className="w-full text-left block px-5 py-3 transition-colors hover:bg-slate-800/40"
                      >
                        <div className="flex items-center gap-2.5">
                          <GitCommit className="w-4 h-4 text-slate-500 shrink-0" />
                          <span className="text-sm font-medium text-slate-100 truncate flex-1 min-w-0">{cmt.subject}</span>
                          {/* Stats are absent on legacy servers and merge commits — render nothing then. */}
                          {cmt.stats && (
                            <span className="shrink-0 flex items-center gap-2 text-xs tabular-nums">
                              <span className="text-slate-400">
                                {cmt.stats.filesChanged} {cmt.stats.filesChanged === 1 ? 'file' : 'files'}
                              </span>
                              <span className="font-mono text-emerald-300">+{cmt.stats.additions}</span>
                              <span className="font-mono text-rose-300">−{cmt.stats.deletions}</span>
                            </span>
                          )}
                        </div>
                        <div className="mt-1 pl-[26px] text-xs text-slate-400 flex items-center gap-2">
                          <code className="font-mono text-slate-300">{cmt.shortSha}</code>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">{attribution(cmt)}</span>
                          <span aria-hidden="true">·</span>
                          <span className="shrink-0">{relativeTime(cmt.timestamp)}</span>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
            </div>
          </div>
        )}
        </div>
        </>
        )}
      </div>
    </div>
  );
};

/**
 * Folds the PR / branch list away and brings it back — at the head of the
 * sub-tab bar, on the list's side of the row. `aria-pressed` states the
 * hidden/shown fact for assistive tech; the label names the action.
 */
const ListToggleButton: React.FC<{ collapsed: boolean; onToggle: () => void }> = ({ collapsed, onToggle }) => {
  const label = collapsed ? 'Show list' : 'Hide list';
  const Icon = collapsed ? PanelLeftOpen : PanelLeftClose;
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={collapsed}
      title={label}
      onClick={onToggle}
      className="-ml-1 p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
    >
      <Icon className="w-4 h-4" aria-hidden="true" />
    </button>
  );
};

/**
 * A compact search box pinned above a sidebar list. Filtering is live (no submit)
 * and a clear button appears once there's a query. Used by all three Git sub-tabs
 * so PRs, branches and worktrees search identically.
 */
const SidebarSearch: React.FC<{
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}> = ({ value, onChange, placeholder }) => (
  <div className="shrink-0 px-3 pt-3 pb-2">
    <SearchInput value={value} onChange={onChange} placeholder={placeholder} />
  </div>
);

/** The search field every Git list uses; its accessible name is its placeholder. */
const SearchInput: React.FC<{ value: string; onChange: (v: string) => void; placeholder: string }> = ({ value, onChange, placeholder }) => (
  <div className="relative w-full">
    <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500" />
    <input
      type="text"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      aria-label={placeholder}
      className="h-8 w-full rounded-lg border border-slate-700 bg-slate-800/60 pl-8 pr-8 text-xs text-slate-200 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
    />
    {value && (
      <button
        type="button"
        onClick={() => onChange('')}
        aria-label="Clear search"
        className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-700"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    )}
  </div>
);

/**
 * Header above a selected branch's commit list: the branch name plus an
 * at-a-glance summary of how it diverges from the base branch (ahead/behind +
 * aggregate diff stats) and who started it. While the summary loads it shows a
 * spinner, and if it's unavailable a short note — never an indefinite spinner —
 * so the header never blocks the commit list below.
 */
const BranchSummaryHeader: React.FC<{ branchName: string; state: BranchSummaryState }> = ({
  branchName,
  state,
}) => {
  const summary = state.status === 'ready' ? state.summary : null;
  const stats = summary?.stats;
  return (
    <div className="shrink-0 border-b border-slate-700/70 px-5 py-4">
      <div className="flex items-center gap-2 min-w-0">
        <GitBranch className="w-4 h-4 shrink-0 text-blue-300" aria-hidden="true" />
        <span className="font-mono text-[15px] font-semibold text-slate-100 truncate" title={branchName}>
          {branchName}
        </span>
        {summary?.isCurrent && <StatusChip tone="accent" title="The branch the workspace has checked out">current</StatusChip>}
      </div>

      {summary ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
          {summary.createdBy && (
            <span className="inline-flex items-center gap-1" title="Who started this branch">
              <User className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
              <span className="text-slate-200">{summary.createdBy}</span>
              {summary.createdAt != null && <span>· created {relativeTime(summary.createdAt)}</span>}
            </span>
          )}
          {summary.updatedAt != null && (
            <span className="inline-flex items-center gap-1" title="Last commit on this branch">
              <Clock className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" /> updated {relativeTime(summary.updatedAt)}
            </span>
          )}
          {summary.authors.length > 1 && (
            <span className="inline-flex items-center gap-1" title="Contributors to this branch">
              <Bot className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" /> {summary.authors.length} contributors
            </span>
          )}
          {summary.baseBranch && (summary.ahead != null || summary.behind != null) && (
            <span className="inline-flex items-center gap-1.5 tabular-nums">
              <span className="text-emerald-300">{summary.ahead ?? 0} ahead</span>
              <span className="text-rose-300">{summary.behind ?? 0} behind</span>
              <span>of <span className="font-mono">{summary.baseBranch}</span></span>
            </span>
          )}
          {stats ? (
            <span className="inline-flex items-center gap-2 tabular-nums">
              <span>
                {stats.filesChanged} {stats.filesChanged === 1 ? 'file' : 'files'} changed
              </span>
              <span className="font-mono text-emerald-300">+{stats.additions}</span>
              <span className="font-mono text-rose-300">−{stats.deletions}</span>
            </span>
          ) : (
            <span>
              {summary.baseBranch
                ? 'Up to date with the base branch — no changes.'
                : 'Base branch of the repository.'}
            </span>
          )}
        </div>
      ) : state.status === 'loading' ? (
        <div className="mt-2 flex items-center gap-2 text-xs text-slate-400">
          <Loader className="w-3.5 h-3.5 animate-spin" /> Loading branch details…
        </div>
      ) : (
        // Unavailable (e.g. the workspace server predates /repo/branch-summary).
        // The commit list below is unaffected — just drop the spinner.
        <div className="mt-2 text-xs text-slate-400">Branch details unavailable.</div>
      )}
    </div>
  );
};

/** Two-step "Close" (reject) button — first click arms it, second confirms. */
const CloseButton: React.FC<{ busy: boolean; onClose: () => void }> = ({ busy, onClose }) => {
  const [armed, setArmed] = useState(false);

  // Disarm automatically so a stray click doesn't linger as a one-click hazard.
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);

  return (
    <button
      type="button"
      disabled={busy}
      title={armed ? 'Click again to close without merging' : 'Close (reject) this pull request'}
      onClick={() => {
        if (!armed) { setArmed(true); return; }
        setArmed(false);
        onClose();
      }}
      className={`flex items-center gap-1 text-xs px-2 py-1 rounded border transition-colors shrink-0 disabled:opacity-50 ${
        armed
          ? 'border-rose-400/50 bg-rose-900/50 text-rose-200'
          : 'border-slate-600 text-slate-300 hover:text-rose-300 hover:border-rose-400/40'
      }`}
    >
      {busy ? <Loader className="w-3 h-3 animate-spin" /> : <XCircle className="w-3 h-3" />}
      {armed ? 'Confirm close?' : 'Close'}
    </button>
  );
};

/** Outcome pill shown where the Merge/Close actions used to be once a PR is
 *  resolved — so a merged/closed PR reads as "Merged"/"Closed" instead of the
 *  action cluster silently vanishing. */
const StatePill: React.FC<{ state: 'merged' | 'closed' }> = ({ state }) => (
  <StatusChip tone={state === 'merged' ? 'accent' : 'bad'}>
    {state === 'merged' ? <GitMerge className="mr-1 w-3 h-3" aria-hidden="true" /> : <XCircle className="mr-1 w-3 h-3" aria-hidden="true" />}
    {state === 'merged' ? 'Merged' : 'Closed'}
  </StatusChip>
);

/** The PR list in the left sidebar: status filter + selectable rows. Per-PR
 *  actions (merge/close/audit/preview) live in the diff-detail header, so rows
 *  stay compact in the narrow sidebar. */
const PrSidebar: React.FC<{
  githubLoading: boolean;
  pulls: RepoPullRequest[] | null;
  error: string | null;
  statusFilter: PullRequestFilter;
  onStatusFilter: (f: PullRequestFilter) => void;
  query: string;
  onQuery: (q: string) => void;
  visiblePulls: RepoPullRequest[];
  selectedPr: number | null;
  audits: Record<number, PrAudit>;
  onSelect: (n: number) => void;
  onRetry: () => void;
}> = ({
  githubLoading, pulls, error, statusFilter, onStatusFilter, query, onQuery, visiblePulls,
  selectedPr, audits, onSelect, onRetry,
}) => {
  if (githubLoading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <div className="flex items-center gap-2 text-sm text-slate-400">
          <Loader className="w-4 h-4 animate-spin" /> Loading…
        </div>
      </div>
    );
  }
  // Failed: said here too, with its retry — an open pull request keeps the
  // detail pane, so this may be the only place the failure shows.
  if (error !== null) {
    return (
      <div className="flex-1 overflow-y-auto px-4 py-6 flex flex-col items-start gap-2 text-sm text-slate-400">
        <span className="inline-flex items-center gap-1.5 text-slate-200">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-300" aria-hidden="true" /> Couldn’t load pull requests
        </span>
        <span className="text-xs break-words">{error}</span>
        <button type="button" onClick={onRetry} className={`${SECONDARY_BUTTON} mt-1`}>
          Retry
        </button>
      </div>
    );
  }
  return (
    <>
      <SidebarSearch value={query} onChange={onQuery} placeholder="Search pull requests…" />
      <SegmentedControl
        options={STATUS_FILTERS.map((f) => ({ id: f.value, label: f.label }))}
        value={statusFilter}
        onChange={onStatusFilter}
        label="Pull request status"
        className="border-b border-slate-700/70 px-3 pb-3"
      />
      <div className="flex-1 overflow-y-auto">
        {pulls === null ? (
          <div className="px-4 py-6 flex items-center gap-2 text-sm text-slate-400">
            <Loader className="w-4 h-4 animate-spin" /> Loading pull requests…
          </div>
        ) : visiblePulls.length === 0 ? (
          <div className="px-4 py-6 text-sm text-slate-400">
            {query.trim()
              ? 'No pull requests match your search.'
              : STATUS_FILTERS.find((f) => f.value === statusFilter)?.empty}
          </div>
        ) : (
          <ul>
            {visiblePulls.map((pr) => {
              const isActive = pr.number === selectedPr;
              const audit = audits[pr.number];
              return (
                <li key={pr.number}>
                  <button
                    type="button"
                    onClick={() => onSelect(pr.number)}
                    aria-current={isActive ? 'true' : undefined}
                    className={listRow(isActive)}
                  >
                    <GitPullRequest className={`w-4 h-4 mt-0.5 shrink-0 ${STATE_ICON[pr.state]}`} aria-hidden="true" />
                    <span className="flex-1 min-w-0">
                      <span className="block truncate text-sm font-medium text-slate-100">{pr.title}</span>
                      <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-slate-400">
                        <span className="truncate">#{pr.number} · {pr.author}</span>
                        {pr.isDraft && (
                          <StatusChip tone="neutral" title={DRAFT_PR_MERGE_DISABLED_REASON}>Draft</StatusChip>
                        )}
                      </span>
                    </span>
                    {audit && (
                      <span className="mt-0.5">
                        <PrAuditStatus audit={audit} />
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
};

/** The PRs right pane: a placeholder when nothing is selected, otherwise the
 *  consolidated PR diff (the same DiffDetail the commits view uses). */
const PrDetail: React.FC<{
  link: boolean;
  githubLoading: boolean;
  error: string | null;
  pull: RepoPullRequest | null;
  actionError: string | undefined;
  /** Success confirmation for a "Fix issues" dispatch, shown in place. */
  fixNotice: string | undefined;
  audit: PrAudit | null;
  renderActions: (pr: RepoPullRequest, auditPanel: { open: boolean; toggle: () => void }) => React.ReactNode;
  loadDiff: (n: number) => Promise<RepoCommitDiff | null>;
  /** Single-PR fetch — the only source of a PR's description (see usePrDescription). */
  fetchPullRequest: (n: number) => Promise<RepoPullRequest | null>;
  onIntegrate: () => void;
  onRetry: () => void;
  hasAnyPull: boolean;
  /**
   * The PR list beside this pane is folded away (see `collapsiblePanels`):
   * with nothing selected there is no list "on the left" to pick from, so the
   * empty state offers the list back instead. Absent while the list shows.
   */
  onShowList?: () => void;
  onFix?: () => void;
  fixing?: boolean;
  /** Re-run the audit on this PR head (the "Re-audit" button). */
  onReaudit?: () => void;
  reauditing?: boolean;
  /** The task behind this PR's branch, when one resolves — drives "View task". */
  task: RepoWorktreeTask | null;
  onOpenTask: (task: RepoWorktreeTask) => void;
  /** The open job on this PR's branch, when one exists — drives "View job". */
  job: Job | null;
  onOpenJob: (job: Job) => void;
  /** The worktree backing this PR's branch, when it's still on disk — drives
   *  the "Worktree" link. */
  worktree: RepoWorktree | null;
  /** Open a branch in the Branches sub-tab (the head/base ref chips). */
  onOpenBranch: (branch: string) => void;
  /** Reveal this PR's worktree in the Worktrees sub-tab. */
  onOpenWorktree: (branch: string) => void;
  /** Reads a file at a revision — powers the editor's "Whole file" view. */
  fetchBlob?: (ref: string, path: string) => Promise<RepoBlob | null>;
}> = ({
  link, githubLoading, error, pull, actionError, fixNotice, audit, renderActions,
  loadDiff, fetchPullRequest, onIntegrate, onRetry, hasAnyPull, onShowList, onFix, fixing,
  onReaudit, reauditing, task, onOpenTask, job, onOpenJob,
  worktree, onOpenBranch, onOpenWorktree, fetchBlob,
}) => {
  // The audit report panel below the header is hidden until the audit badge is
  // pressed — its open/closed state lives here so that same badge (built in
  // `renderActions`) is the single toggle. Reset when switching PRs.
  const [auditOpen, setAuditOpen] = useState(false);
  useEffect(() => { setAuditOpen(false); }, [pull?.number]);
  // Read here, not in DiffDetail: that viewer is a lazy chunk kept free of
  // `@runhq/ui`, and this view already holds the stores.
  const fixActivity = useAuditFixActivity(audit ?? undefined);
  // The PR's GitHub description. Fetched here rather than carried on the PR
  // list, which never includes bodies.
  const { state: description, retry: retryDescription } = usePrDescription(fetchPullRequest, pull);
  if (pull) {
    return (
      <DiffDetail
        fixActivity={fixActivity}
        title={
          <>
            <span className="text-lg font-semibold tracking-tight">{pull.title}</span>
            <div className="mt-1 text-xs text-slate-400 flex items-center gap-x-2 gap-y-1 font-normal flex-wrap">
              <span>#{pull.number}</span>
              <span aria-hidden="true">·</span>
              <span>{pull.author}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono inline-flex items-center gap-1 text-slate-300">
                <button
                  type="button"
                  onClick={() => onOpenBranch(pull.baseRef)}
                  aria-label={`View branch ${pull.baseRef}`}
                  title={`View branch ${pull.baseRef}`}
                  className="hover:text-blue-300 hover:underline"
                >
                  {pull.baseRef}
                </button>
                <span className="text-slate-500" aria-hidden="true">←</span>
                <button
                  type="button"
                  onClick={() => onOpenBranch(pull.headRef)}
                  aria-label={`View branch ${pull.headRef}`}
                  title={`View branch ${pull.headRef}`}
                  className="hover:text-blue-300 hover:underline"
                >
                  {pull.headRef}
                </button>
              </span>
              <a
                href={pull.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Open on GitHub"
                className="ml-1 inline-flex items-center gap-1 text-slate-400 hover:text-slate-100"
              >
                <ExternalLink className="w-3.5 h-3.5" /> Open on GitHub
              </a>
              {worktree && (
                <button
                  type="button"
                  onClick={() => onOpenWorktree(worktree.branch)}
                  aria-label="View worktree"
                  title={`View worktree · ${worktree.worktreePath}`}
                  className="ml-1 inline-flex items-center gap-1 text-slate-400 hover:text-slate-100"
                >
                  <FolderGit2 className="w-3.5 h-3.5" /> Worktree
                </button>
              )}
              {task && (
                <button
                  type="button"
                  onClick={() => onOpenTask(task)}
                  aria-label={`View task ${task.title}`}
                  title={`View task: ${task.title}`}
                  className="ml-1 inline-flex items-center gap-1 text-slate-400 hover:text-slate-100"
                >
                  <CheckSquare className="w-3.5 h-3.5" /> View task
                </button>
              )}
              {job && (
                <button
                  type="button"
                  onClick={() => onOpenJob(job)}
                  aria-label="Open live session"
                  title="Open the live agent session running on this branch"
                  className="ml-1 inline-flex items-center gap-1.5 rounded-md bg-emerald-900/50 px-1.5 py-0.5 font-semibold text-emerald-300 hover:bg-emerald-900/70 transition-colors"
                >
                  <span className="relative flex h-1.5 w-1.5" aria-hidden="true">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-300 opacity-75" />
                    <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-300" />
                  </span>
                  <Bot className="w-3 h-3" /> Live session
                </button>
              )}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2 font-normal">
              {renderActions(pull, { open: auditOpen, toggle: () => setAuditOpen((o) => !o) })}
            </div>
            {pull.state === 'open' && pull.isDraft && (
              <div className="mt-2 max-w-xl font-normal">
                <DraftPrNotice />
              </div>
            )}
            {actionError && (
              <div className="mt-2 text-xs text-rose-300 font-normal break-words" role="alert">
                {actionError}
              </div>
            )}
            {!actionError && fixNotice && (
              <div className="mt-2 flex items-start gap-1.5 text-xs text-emerald-300 font-normal break-words">
                <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5 shrink-0 mt-px" />
                <span>{fixNotice}</span>
              </div>
            )}
          </>
        }
        // The author's description, as GitHub renders it — the context a
        // reviewer would otherwise have to leave the workspace for.
        details={
          <PrDescription
            state={description}
            onRetry={retryDescription}
            prUrl={pull.url}
            baseRef={pull.baseRef}
          />
        }
        loadKey={`pr:${pull.number}`}
        load={() => loadDiff(pull.number)}
        audit={audit}
        auditOpen={auditOpen}
        onFix={onFix}
        fixing={fixing}
        onReaudit={onReaudit}
        reauditing={reauditing}
        // The PR's head as GitHub sees it, else its branch name. The workspace
        // resolves a branch through `origin/` when it isn't checked out.
        contentRef={pull.headSha ?? pull.headRef}
        fetchBlob={fetchBlob}
      />
    );
  }

  // No PR selected — explain why, matching the state shown in the sidebar.
  let body: React.ReactNode;
  if (githubLoading) {
    body = (
      <div className="flex items-center gap-2 text-sm text-slate-400">
        <Loader className="w-4 h-4 animate-spin" /> Loading…
      </div>
    );
  } else if (!link) {
    body = (
      <EmptyState
        icon={<GitPullRequest className="w-6 h-6 text-slate-500" aria-hidden="true" />}
        title="No GitHub repository linked"
        note="Link one to review and merge its pull requests here."
      >
        <button type="button" onClick={onIntegrate} className={PRIMARY_BUTTON}>
          <Github className="w-3.5 h-3.5" /> Integrate GitHub
        </button>
      </EmptyState>
    );
  } else if (error !== null) {
    body = (
      <EmptyState
        icon={<AlertTriangle className="w-6 h-6 text-amber-300" aria-hidden="true" />}
        title="Couldn’t load pull requests"
        note={error}
      >
        <button type="button" onClick={onRetry} className={PRIMARY_BUTTON}>
          Retry
        </button>
      </EmptyState>
    );
  } else {
    body = (
      <EmptyState
        icon={<GitPullRequest className="w-6 h-6 text-slate-500" aria-hidden="true" />}
        title={hasAnyPull ? 'Select a pull request' : 'No pull requests'}
        note={
          !hasAnyPull
            ? 'Pull requests on the linked repository show up here.'
            : onShowList
              ? 'The pull request list is hidden.'
              : 'Pick one on the left to review and merge it.'
        }
      >
        {hasAnyPull && onShowList && (
          <button type="button" onClick={onShowList} className={SECONDARY_BUTTON}>
            <PanelLeftOpen className="w-3.5 h-3.5" aria-hidden="true" /> Show list
          </button>
        )}
      </EmptyState>
    );
  }
  return <div className="h-full flex items-center justify-center p-6">{body}</div>;
};

/**
 * Compact merge/divergence status for a worktree's branch: a green "Merged" pill
 * once every change is in base, otherwise the ahead-of-base commit count. While
 * the server is still computing it for the first time, a spinner — the answer
 * arrives by push; see the worktrees effect. Renders nothing when neither is
 * known and nothing is coming (no resolvable base).
 */
const WorktreeBranchStatus: React.FC<{ worktree: RepoWorktree }> = ({ worktree }) => {
  if (worktree.mergedIntoBase == null && worktree.aheadOfBase == null && worktree.divergencePending) {
    return <Loader className="w-3.5 h-3.5 animate-spin text-slate-500" aria-label="Checking against the base branch" />;
  }
  if (worktree.mergedIntoBase) {
    return <StatusChip tone="good" title="Every change on this branch is already in the base branch">Merged</StatusChip>;
  }
  if (worktree.aheadOfBase && worktree.aheadOfBase > 0) {
    return (
      <span className="tabular-nums text-slate-400" title={`${worktree.aheadOfBase} commit${worktree.aheadOfBase === 1 ? '' : 's'} ahead of the base branch`}>
        {worktree.aheadOfBase} ahead
      </span>
    );
  }
  return null;
};

/**
 * The dim metadata line under a worktree in the sidebar: "created Xago · size ·
 * merged/ahead". Each piece is dropped when its datum is unknown; the row
 * renders nothing at all when there's no metadata to show.
 */
type WorktreeSortKey = 'name' | 'branch' | 'size' | 'created' | 'updated' | 'ahead';

/** The numeric field a sort key reads (null = unknown, always sorted last). */
function worktreeSortValue(w: RepoWorktree, key: WorktreeSortKey): number | null {
  switch (key) {
    case 'size': return w.sizeBytes;
    case 'created': return w.createdAt;
    case 'updated': return w.updatedAt;
    case 'ahead': return w.aheadOfBase;
    default: return null;
  }
}

/**
 * The worktrees view: a full-width, sortable table (Name · Branch · Size ·
 * Created · Updated · Status) with multi-select bulk delete and a per-row single
 * delete. Replaces the old cramped sidebar list so long names have room and the
 * size/created/updated columns can be sorted.
 */
const WorktreeTable: React.FC<{
  state: WorktreesState;
  query: string;
  onQuery: (q: string) => void;
  onRetry: () => void;
  onDelete: (branches: string[]) => Promise<RepoWorktreeDeleteResult>;
  onOpenBranch: (branch: string) => void;
  onOpenTask: (task: NonNullable<RepoWorktree['task']>) => void;
  /** A worktree to flash + scroll into view (e.g. arriving from a PR's link). */
  highlight: { branch: string; nonce: number } | null;
}> = ({ state, query, onQuery, onRetry, onDelete, onOpenBranch, onOpenTask, highlight }) => {
  const worktrees = state.status === 'ready' ? state.worktrees : [];
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  // The branch currently flashing from a `highlight` request; cleared on a timer
  // so the emphasis fades after drawing the eye.
  const [flashBranch, setFlashBranch] = useState<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());
  useEffect(() => {
    if (!highlight) return;
    setFlashBranch(highlight.branch);
    rowRefs.current.get(highlight.branch)?.scrollIntoView({ block: 'nearest' });
    const timer = setTimeout(() => setFlashBranch(null), 2200);
    return () => clearTimeout(timer);
  }, [highlight]);
  // Default view: most-recently-updated first — the natural "what's fresh" order.
  const [sortKey, setSortKey] = useState<WorktreeSortKey>('updated');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  // The worktrees a confirm dialog is currently targeting (a single row's, or the
  // whole selection). null = no dialog open.
  const [confirmTargets, setConfirmTargets] = useState<RepoWorktree[] | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Drop any checked branch that no longer exists after a refetch (e.g. post-delete).
  const presentBranches = useMemo(() => new Set(worktrees.map((w) => w.branch)), [worktrees]);
  useEffect(() => {
    setSelected((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const b of prev) { if (presentBranches.has(b)) next.add(b); else changed = true; }
      return changed ? next : prev;
    });
  }, [presentBranches]);

  const nameOf = (w: RepoWorktree) => (w.task ? w.task.title : w.branch);

  const handleConfirmDelete = async (targets: RepoWorktree[]) => {
    const branches = targets.map((w) => w.branch);
    if (branches.length === 0) return;
    try {
      const result = await onDelete(branches);
      // Deleted branches leave the selection immediately; failures stay so the
      // user can see and retry them.
      setSelected((prev) => new Set([...prev].filter((b) => !result.deleted.includes(b))));
      if (result.failed.length > 0) {
        const failedSet = new Set(result.failed.map((f) => f.branch));
        setConfirmTargets(targets.filter((t) => failedSet.has(t.branch)));
        setDeleteError(
          result.failed.length === 1
            ? `Couldn’t delete this worktree: ${result.failed[0].error}`
            : `Couldn’t delete ${result.failed.length} of these worktrees.`,
        );
      } else {
        setConfirmTargets(null);
        setDeleteError(null);
      }
    } catch (err) {
      setDeleteError(err instanceof RepoRequestError ? err.message : 'Something went wrong while deleting.');
    }
  };

  if (state.status === 'loading') {
    return (
      <div className="flex-1 flex items-center justify-center gap-2 text-sm text-slate-400">
        <Loader className="w-4 h-4 animate-spin" /> Loading worktrees…
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <EmptyState
          icon={<AlertTriangle className="w-6 h-6 text-amber-300" aria-hidden="true" />}
          title="Couldn’t load worktrees"
          note={state.message}
        >
          <button type="button" onClick={onRetry} className={PRIMARY_BUTTON}>
            Retry
          </button>
        </EmptyState>
      </div>
    );
  }
  if (worktrees.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <EmptyState
          icon={<FolderGit2 className="w-6 h-6 text-slate-500" aria-hidden="true" />}
          title="No worktrees yet"
          note="Each job’s isolated checkout shows up here."
        />
      </div>
    );
  }

  const filtered = worktrees.filter((w) => matchesQuery(query, [w.task?.title, w.branch]));
  const sorted = [...filtered].sort((a, b) => {
    const dir = sortDir === 'asc' ? 1 : -1;
    if (sortKey === 'name') return dir * nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: 'base' });
    if (sortKey === 'branch') return dir * a.branch.localeCompare(b.branch, undefined, { sensitivity: 'base' });
    const av = worktreeSortValue(a, sortKey);
    const bv = worktreeSortValue(b, sortKey);
    // Unknown values sink to the bottom in BOTH directions.
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    return dir * (av - bv);
  });

  const selectedWorktrees = worktrees.filter((w) => selected.has(w.branch));
  let totalBytes = 0;
  let hasUnknownSize = false;
  for (const w of selectedWorktrees) {
    if (w.sizeBytes != null) totalBytes += w.sizeBytes;
    else hasUnknownSize = true;
  }

  const toggle = (branch: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(branch)) next.delete(branch);
    else next.add(branch);
    return next;
  });
  const someFilteredSelected = filtered.some((w) => selected.has(w.branch));
  const allFilteredSelected = filtered.length > 0 && filtered.every((w) => selected.has(w.branch));
  const toggleAll = () => setSelected((prev) => {
    const next = new Set(prev);
    if (allFilteredSelected) filtered.forEach((w) => next.delete(w.branch));
    else filtered.forEach((w) => next.add(w.branch));
    return next;
  });

  const applySort = (key: WorktreeSortKey, defaultDir: 'asc' | 'desc') => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir(defaultDir); }
  };
  const sortableTh = (label: string, key: WorktreeSortKey, defaultDir: 'asc' | 'desc', className: string, align: 'left' | 'right' = 'left') => {
    const active = sortKey === key;
    return (
      <th
        className={`font-semibold ${align === 'right' ? '!text-right' : ''} ${className}`}
        aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      >
        <button
          type="button"
          onClick={() => applySort(key, defaultDir)}
          className={`group/th inline-flex items-center gap-1 hover:text-slate-200 ${align === 'right' ? 'flex-row-reverse' : ''} ${active ? 'text-slate-300' : ''}`}
        >
          <span>{label}</span>
          {active ? (
            sortDir === 'asc' ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />
          ) : (
            <ChevronDown className="w-3 h-3 opacity-0 group-hover/th:opacity-40" />
          )}
        </button>
      </th>
    );
  };

  const confirmBytes = confirmTargets ? confirmTargets.reduce((s, w) => s + (w.sizeBytes ?? 0), 0) : 0;
  const confirmUnknown = confirmTargets ? confirmTargets.some((w) => w.sizeBytes == null) : false;

  return (
    <div className="flex-1 min-w-0 flex flex-col">
      {/* Toolbar: search + selection summary / bulk actions. */}
      <div className="shrink-0 flex items-center gap-3 px-5 py-3">
        <div className="w-full max-w-xs">
          <SearchInput value={query} onChange={onQuery} placeholder="Search worktrees…" />
        </div>
        <div className="ml-auto flex items-center gap-3">
          {selected.size > 0 ? (
            <>
              <span className="text-xs text-slate-400 tabular-nums">
                <span className="font-semibold text-slate-200">{selected.size}</span> selected · {formatBytes(totalBytes)}{hasUnknownSize ? '+' : ''}
              </span>
              <button type="button" onClick={() => setSelected(new Set())} className="text-xs text-slate-400 hover:text-slate-200">
                Clear
              </button>
              <button
                type="button"
                onClick={() => { setDeleteError(null); setConfirmTargets(selectedWorktrees); }}
                className={DANGER_BUTTON}
              >
                <Trash2 className="w-3.5 h-3.5" /> Delete
              </button>
            </>
          ) : (
            <span className="text-xs text-slate-400 tabular-nums">{filtered.length} worktree{filtered.length === 1 ? '' : 's'}</span>
          )}
        </div>
      </div>

      {/* Scrollable table. Fixed layout so the Name column can truncate and the
          rest keep predictable widths; horizontal scroll if the viewport is narrow. */}
      <div className="flex-1 overflow-auto">
        <table className="w-full table-fixed text-sm border-collapse">
          <thead className="sticky top-0 z-10 bg-slate-900 text-xs text-slate-400">
            <tr className="border-y border-slate-700/70 [&>th]:px-2 [&>th]:py-2.5 [&>th]:text-left [&>th:first-child]:pl-5">
              <th className="w-11">
                <input
                  type="checkbox"
                  checked={allFilteredSelected}
                  ref={(el) => { if (el) el.indeterminate = someFilteredSelected && !allFilteredSelected; }}
                  onChange={toggleAll}
                  aria-label="Select all worktrees"
                  className="h-3.5 w-3.5 align-middle rounded border-slate-600 bg-slate-800 accent-blue-300 cursor-pointer"
                />
              </th>
              {sortableTh('Name', 'name', 'asc', '')}
              {sortableTh('Branch', 'branch', 'asc', 'w-56 hidden lg:table-cell')}
              {sortableTh('Size', 'size', 'desc', 'w-24', 'right')}
              {sortableTh('Created', 'created', 'desc', 'w-28')}
              {sortableTh('Updated', 'updated', 'desc', 'w-28')}
              <th className="w-28 font-semibold">Status</th>
              <th className="w-12"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((w) => {
              const isChecked = selected.has(w.branch);
              const isFlashing = w.branch === flashBranch;
              return (
                <tr
                  key={w.branch}
                  ref={(el) => {
                    if (el) rowRefs.current.set(w.branch, el);
                    else rowRefs.current.delete(w.branch);
                  }}
                  className={`group border-b border-slate-700/60 [&>td]:px-2 [&>td]:py-3 [&>td]:align-middle [&>td:first-child]:pl-5 [&>td:last-child]:pr-4 transition-colors ${
                    isFlashing
                      ? 'bg-blue-900/50 ring-1 ring-inset ring-blue-300/50'
                      : isChecked
                        ? 'bg-blue-900/25'
                        : 'hover:bg-slate-800/40'
                  }`}
                >
                  <td>
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => toggle(w.branch)}
                      aria-label={`Select ${nameOf(w)}`}
                      className="h-3.5 w-3.5 align-middle rounded border-slate-600 bg-slate-800 accent-blue-300 cursor-pointer"
                    />
                  </td>
                  <td className="overflow-hidden">
                    {w.task ? (
                      <button
                        type="button"
                        onClick={() => onOpenTask(w.task!)}
                        aria-label={`Open task ${w.task.title}`}
                        title={`Open task · ${w.worktreePath}`}
                        className="group/name flex items-center gap-2 min-w-0 max-w-full text-left"
                      >
                        <FolderGit2 className="w-4 h-4 shrink-0 text-slate-500" />
                        <span className="truncate font-medium text-slate-100 group-hover/name:text-blue-200">{w.task.title}</span>
                      </button>
                    ) : (
                      <span className="flex items-center gap-2 min-w-0" title={w.worktreePath}>
                        <FolderGit2 className="w-4 h-4 shrink-0 text-slate-500" />
                        <span className="truncate font-mono text-[13px] text-slate-100">{w.branch}</span>
                      </span>
                    )}
                  </td>
                  <td className="overflow-hidden hidden lg:table-cell">
                    <button
                      type="button"
                      onClick={() => onOpenBranch(w.branch)}
                      aria-label={`View branch ${w.branch}`}
                      title={`View branch ${w.branch}`}
                      className="block max-w-full truncate text-left font-mono text-xs text-slate-400 hover:text-blue-300"
                    >
                      {w.branch}
                    </button>
                  </td>
                  <td className="text-right whitespace-nowrap tabular-nums text-slate-400">
                    {w.sizeBytes != null
                      ? formatBytes(w.sizeBytes)
                      : w.sizePending
                        ? <Loader className="inline-block w-3.5 h-3.5 animate-spin text-slate-500" aria-label="Measuring size" />
                        : <span className="text-slate-500">—</span>}
                  </td>
                  <td className="whitespace-nowrap tabular-nums text-slate-400" title={w.createdAt != null ? new Date(w.createdAt).toLocaleString() : undefined}>
                    {w.createdAt != null ? relativeTime(w.createdAt) : <span className="text-slate-500">—</span>}
                  </td>
                  <td className="whitespace-nowrap tabular-nums text-slate-400" title={w.updatedAt != null ? new Date(w.updatedAt).toLocaleString() : undefined}>
                    {w.updatedAt != null ? relativeTime(w.updatedAt) : <span className="text-slate-500">—</span>}
                  </td>
                  <td className="whitespace-nowrap text-xs">
                    <WorktreeBranchStatus worktree={w} />
                  </td>
                  <td className="text-right">
                    <button
                      type="button"
                      onClick={() => { setDeleteError(null); setConfirmTargets([w]); }}
                      aria-label={`Delete ${nameOf(w)}`}
                      className="p-1 rounded-md text-slate-500 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-rose-300 hover:bg-rose-900/40"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {sorted.length === 0 && (
          <div className="px-5 py-8 text-center text-sm text-slate-400">No worktrees match your search.</div>
        )}
      </div>

      {confirmTargets && (
        <WorktreeDeleteDialog
          worktrees={confirmTargets}
          totalBytes={confirmBytes}
          hasUnknownSize={confirmUnknown}
          error={deleteError}
          onConfirm={() => handleConfirmDelete(confirmTargets)}
          onCancel={() => { setConfirmTargets(null); setDeleteError(null); }}
        />
      )}
    </div>
  );
};

export default GitView;
