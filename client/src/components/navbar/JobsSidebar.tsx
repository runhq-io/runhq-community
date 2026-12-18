/**
 * JobsSidebar — the standalone left pane shown when the "Jobs" tab is active.
 *
 * Renders the current project's jobs: the same list that historically lived
 * inside the desktop left sidebar, under a per-project row. Each row is a
 * memoized `JobsSidebarRow`; the leaf UI (`JobStatusIcon` from the shared
 * `../sidebar/jobListParts`, and the row's trailing status glyph
 * `JobRowBadges`) lives in that shared module rather than being redefined
 * here, so there is a SINGLE definition.
 *
 * Behaviour mirrors the source:
 *   - jobs grouped by owner; owner headers when the PROJECT's jobs have 2+
 *     owners — a narrowed list (search, or the waiting-to-be-merged strip)
 *     keeps them, so a row that survives a filter still says whose it is
 *   - per-group collapse, remembered per project in localStorage
 *   - drag-to-reorder within a group (admin-gated) and drag-to-reassign across
 *     groups (any member) via `reorderJobs` / `setJobOwner` — with a mouse
 *     through HTML5 drag-and-drop, with a finger by hold-then-move
 *     (`useTouchHoldDrag`); both land in the same drop
 *   - status icon, name, optional human AvatarStack, one trailing status glyph
 *     (pin + the most advanced of deployed / PR verdict / ticket stage)
 *   - selected styling `bg-blue-600/40 text-white`, click → `onSelectJob`
 *   - right-click (admin) → shared `JobContextMenu` (Rename / Update Status /
 *     Archive / End Session / Delete) + inline rename on the row (also via
 *     double-click)
 *   - Shift-click (range) / Ctrl- or ⌘-click (one more) selects several job
 *     rows (`jobSelection`); right-clicking one of them opens
 *     `JobBulkContextMenu` (Archive / Unarchive / Delete the lot). Esc, a
 *     plain click, or changing tab drops the selection
 *   - two tabs, so the list on screen is only ever one kind of work: Active
 *     (a live agent run) and Pending (waiting for one, most votes first); the filter
 *     beside them filters Active to Working (an agent running right now) or Not merged, Pending to one creator's jobs, or opens
 *     Archived (the jobs a sweep took away, fetched on demand, each able to say
 *     why it went and be brought back, plus finished work with no job left).
 *     A search is asked of all three and answers under their names.
 *
 * One thing it does that the source never did: it can answer the count pill.
 * "N jobs waiting to be merged" is a number the shell shows on the Jobs row,
 * and the strip under this list's header is the same number, worded by the
 * same catalog, over the same set — pressing it leaves exactly those rows on
 * screen.
 *
 * Render cost is part of the contract. The list runs to hundreds of rows on a
 * busy project, and it is redrawn for reasons that touch no row — the drag
 * indicator moving, the context menu opening, a store tick. Everything a row
 * receives is therefore a primitive, a store object, or a callback that keeps
 * its identity across renders, so those redraws stop at the row boundary
 * (`JobsSidebar.drag.test.tsx` pins this). During a drag, Chrome fires
 * `dragover` on every pointer move; the handler only touches state when the
 * drop slot actually changes, so a hand resting on one row costs nothing.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { createPortal } from 'react-dom';
import { isJobWorking, type Job, type Todo } from '@runhq/server-protocol';
import {
  archivedTabRows,
  isJobTab,
  notStartedTasks,
  taskJobTab,
  useArchivedJobsByProject,
  useChannelStore,
  useJobStartsByProject,
  useJobStore,
  useJobsByProject,
  useTodoCommentCountStore,
  useTodoStore,
  type JobTab,
} from '@runhq/ui';
import { useJobsWaitingToMerge } from '@/hooks/useToolCounts';
import { useAuthStore } from '@runhq/ui';
import { useConnectionStore, useIsAdmin } from '@runhq/ui';
import { useAgentEntityList } from '@runhq/ui';
import { filterJobs } from '@runhq/ui';
import { ChevronRight, ChevronDown, Plus, Search, X } from 'lucide-react';
import { Avatar } from '../Avatar';
import { useUserDirectory } from '../../stores/userDirectoryStore';
import { countJobOwnerGroups, groupJobsByOwner } from '../../utils/groupJobsByOwner';
import { useJobHumanUsers } from '../../hooks/useJobHumanUsers';
import { JobContextMenu, type JobContextMenuTarget } from '../sidebar/JobContextMenu';
import { JobBulkContextMenu, type JobBulkContextMenuTarget } from '../sidebar/JobBulkContextMenu';
import { EMPTY_JOB_SELECTION, clickJob, selectedOnScreen, type JobClickModifiers, type JobSelection } from './jobSelection';
import { mayInstructJob } from '../remoteBrowser/jobAccess';
import { JobsSidebarRow } from './JobsSidebarRow';
import { JobStartRow } from './JobStartRow';
import { useTouchHoldDrag } from '../../hooks/useTouchHoldDrag';
import { jobGroupTarget, readJobGroupTarget, readJobRowTarget, type JobRowTarget } from './jobDropTargets';
import { JobsTabs } from './JobsTabs';
import { ACTIVE_JOBS_VIEW_LABEL, JobsFilterMenu, type ActiveJobsView } from './JobsFilterMenu';
import { taskCreatorKey, taskCreators } from './taskCreators';
import { TaskRow } from './TaskRow';
import { TaskContextMenu, taskRowActions, useTaskRowRights, type TaskContextMenuTarget } from './TaskContextMenu';
import { buildTabPath } from '../../pages/serverPath';
import { todoViewQuery } from '../../stores/todoTabMemory';

export interface JobsSidebarProps {
  projectId: string;
  onSelectJob: (jobId: string) => void;
  /** The job with no agent run open beside the list. */
  selectedTaskId?: string | null;
  /** Open a job with no agent run. Without a host for it, it opens over the page. */
  onSelectTask?: (todoId: string) => void;
}

const jobTabKey = (projectId: string) => `runhq:jobs-tab:${projectId}`;
function readJobTab(projectId: string): JobTab {
  try {
    const stored = localStorage.getItem(jobTabKey(projectId));
    return isJobTab(stored) ? stored : 'started';
  } catch {
    return 'started';
  }
}

/** Every task of the project, whether it names the project or only its channel. */
function useProjectTasks(projectId: string): Todo[] {
  const channelIds = useChannelStore(useShallow((s) => {
    const ids: string[] = [];
    for (const ch of s.channels.values()) if (ch.projectId === projectId) ids.push(ch.id);
    return ids;
  }));
  return useTodoStore(useShallow((s) => {
    const inProject = new Set(channelIds);
    const out: Todo[] = [];
    for (const t of s.todos.values()) {
      if (!t.isDeleted && (t.projectId === projectId || inProject.has(t.channelId))) out.push(t);
    }
    return out;
  }));
}

/**
 * Moves the list to the tab of what was just selected — once per selection (and
 * per project visit), as soon as that tab is known. Later changes to the selected
 * item's own state never move the list again.
 */
function useFollowSelection(
  projectId: string,
  selectionKey: string | null | undefined,
  selectionTab: JobTab | null,
  setTab: (tab: JobTab) => void,
): void {
  const followed = useRef<string | null>(null);
  useEffect(() => {
    if (!selectionKey) { followed.current = null; return; }
    if (!selectionTab) return;
    const key = `${projectId}|${selectionKey}`;
    if (followed.current === key) return;
    followed.current = key;
    setTab(selectionTab);
  }, [projectId, selectionKey, selectionTab, setTab]);
}

/** The group key archived rows carry — they belong to no owner group. */
const ARCHIVED_GROUP_KEY = 'archived';

// Stable no-op drag handlers for the archived rows. Identity-stable so the
// memoized row stays memoized (see JobsSidebarRow's contract).
const noopDragStart = (e: React.DragEvent) => { e.preventDefault(); };
const noopDragOver = () => {};
const noopDragEnd = () => {};

/**
 * A drag in flight. `draggedOwner` is the dragged job's owner at pick-up, used
 * to tell "reorder within my group" from "reassign to another group"; `overKey`
 * / `overIndex` is the drop slot the indicator is drawn at.
 */
interface JobDragState {
  draggedId: string;
  draggedOwner: string | null;
  overKey: string | null;
  overIndex: number | null;
}

/** The slot a point at `clientY` over `row` (a box at position `index`) selects: above or below it. */
function slotAt(row: DOMRect, index: number, clientY: number): number {
  return clientY > row.top + row.height / 2 ? index + 1 : index;
}

export const JobsSidebar: React.FC<JobsSidebarProps> = ({
  projectId,
  onSelectJob,
  selectedTaskId = null,
  onSelectTask,
}) => {
  const jobs = useJobsByProject(projectId);
  // Jobs this client is starting (New job closes at once; the start finishes
  // here). Shown above the list, under any narrowing: they are what was just
  // asked for.
  const jobStarts = useJobStartsByProject(projectId);
  const startRows = jobStarts.length > 0 && (
    <ul className="pt-1" data-testid="job-starts">
      {jobStarts.map((start) => <JobStartRow key={start.key} start={start} />)}
    </ul>
  );
  // Archived jobs live in the same store but never in the list proper. They
  // arrive only when this sidebar asks for them (below), so this is empty until
  // the Archived tab has been opened — or a search has been typed — at least once.
  const archivedJobs = useArchivedJobsByProject(projectId);
  const agents = useAgentEntityList();
  const selectedJobId = useJobStore((s) => s.selectedJobId);
  const reorderJobs = useJobStore((s) => s.reorderJobs);
  const setJobOwner = useJobStore((s) => s.setJobOwner);
  const wsId = useConnectionStore((s) => s.serverId);
  // The signed-in user, from the auth store. Drives "my jobs first" grouping
  // in groupJobsByOwner.
  const currentUserId = useAuthStore((s) => s.user?.id) ?? null;
  // Admin gate for within-group reorder (matches the source; server enforces
  // manage_jobs too). Reassign across groups is allowed for any member.
  const isAdmin = useIsAdmin();
  const userDirectory = useUserDirectory();
  // Who is viewing each job (presence focus) — avatar stack on the row.
  const jobHumanUsers = useJobHumanUsers();

  // Rows fall back to the agent's name when the job has none. Keyed once here
  // rather than searched per row.
  const agentNameById = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);

  // The parent recreates `onSelectJob` on its own renders; rows get one stable
  // function that always calls the latest.
  const onSelectJobRef = useRef(onSelectJob);
  onSelectJobRef.current = onSelectJob;
  const onSelectTaskRef = useRef(onSelectTask);
  onSelectTaskRef.current = onSelectTask;
  const handleSelectTask = useCallback((todoId: string) => {
    if (onSelectTaskRef.current) onSelectTaskRef.current(todoId);
    else useTodoStore.getState().requestViewTask(todoId);
  }, []);
  const taskHref = (todoId: string) => (wsId ? buildTabPath(wsId, projectId, 'jobs') + todoViewQuery(todoId) : null);

  // --- Header: search + New Job ---
  // Search matches job name/objective LOCALLY (via shared `filterJobs`) AND, for
  // queries of 2+ chars, job CHAT CONTENT via a debounced server call
  // (`jobs.searchChat`) — parity with the legacy sidebar. A request-id guard
  // drops stale responses; failures fall back to "no chat matches".
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [chatMatchIds, setChatMatchIds] = useState<Set<string>>(new Set());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchReqId = useRef(0);
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  // Debounced chat-content search. Name/objective matching is local (filterJobs);
  // this only fetches jobs matching by chat content.
  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) { setChatMatchIds(new Set()); return; }
    const reqId = ++searchReqId.current;
    const handle = setTimeout(async () => {
      try {
        const ids = await window.server.jobs.searchChat(projectId, q);
        if (searchReqId.current === reqId) setChatMatchIds(new Set(ids));
      } catch {
        if (searchReqId.current === reqId) setChatMatchIds(new Set());
      }
    }, 200);
    return () => clearTimeout(handle);
  }, [searchQuery, projectId]);

  const isSearching = searchQuery.trim().length > 0;

  // Older finished work is not held on the client, so the server is asked too.
  const [taskHits, setTaskHits] = useState<{ q: string; ids: ReadonlySet<string> } | null>(null);
  const taskQuery = searchQuery.trim();
  const taskHitIds = useMemo<ReadonlySet<string>>(() => taskHits?.ids ?? new Set(), [taskHits]);
  // Whether the server has answered THIS query. A query too short to ask about
  // has nothing to wait for.
  const taskSearchAnswered = taskQuery.length < 2 || taskHits?.q === taskQuery;
  useEffect(() => {
    if (taskQuery.length < 2) { setTaskHits(null); return; }
    let cancelled = false;
    const handle = setTimeout(() => {
      useTodoStore.getState().searchTodos({ projectId }, taskQuery)
        .then((ids) => { if (!cancelled) setTaskHits({ q: taskQuery, ids }); })
        .catch(() => { if (!cancelled) setTaskHits({ q: taskQuery, ids: new Set() }); });
    }, 200);
    return () => { cancelled = true; clearTimeout(handle); };
  }, [taskQuery, projectId]);

  // --- The tabs ---
  //
  // Remembered per project. A tab you are sent to (a link, a job starting) is not
  // a choice you made, so it moves the list without rewriting the memory.
  const [tab, setTab] = useState<JobTab>(() => readJobTab(projectId));
  useEffect(() => { setTab(readJobTab(projectId)); }, [projectId]);
  const chooseTab = (next: JobTab) => {
    setTab(next);
    try { localStorage.setItem(jobTabKey(projectId), next); } catch { /* ignore */ }
  };

  // --- The Archived tab's rows ---
  //
  // Archiving mostly happens TO a job: a deploy ships its task and closes it, or
  // the deployed-jobs reaper sweeps it days later. The fetch is deliberately tied
  // to asking for them: archived rows are excluded from the hydration every other
  // list runs on, and a busy project has hundreds. Once fetched they stay in the
  // store for the session.
  //
  // Projects whose archived rows this mount has already asked for — one fetch
  // per project, however often the section is collapsed and reopened.
  //
  // A SEARCH asks for them too, and for the same reason the section does:
  // nothing can be searched that was never loaded. Reported as a search that
  // answered "No matching jobs" with the matching job sitting in the archive
  // directly below it. So the trigger is "someone is looking for a job",
  // whichever of the two ways they are looking.
  const archivedFetched = useRef<Set<string>>(new Set());
  // …and which projects the answer has actually ARRIVED for, as state rather
  // than a ref: "nothing archived" before the fetch lands is about rows nobody
  // has looked at yet, and a finished task cannot be told from its own archived
  // job's row until that job is here.
  const [archivedLoaded, setArchivedLoaded] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (tab !== 'archived' && !isSearching) return;
    if (archivedFetched.current.has(projectId)) return;
    archivedFetched.current.add(projectId);
    const todos = useTodoStore.getState();
    void Promise.allSettled([
      useJobStore.getState().loadArchivedJobs(projectId),
      todos.fetchSettledPage({ projectId }, 0, 'settled'),
      todos.fetchSettledPage({ projectId }, 0, 'archived'),
    ]).then(() => {
      setArchivedLoaded((loaded) => new Set(loaded).add(projectId));
    });
  }, [tab, isSearching, projectId]);
  // Finished work runs to thousands of rows, so it comes a page at a time.
  const settledPage = useTodoStore((s) => s.settledLoaded.get(`settled:${projectId}`));
  const archivedPage = useTodoStore((s) => s.settledLoaded.get(`archived:${projectId}`));
  const hasMoreArchived = (settledPage != null && settledPage.loaded < settledPage.total)
    || (archivedPage != null && archivedPage.loaded < archivedPage.total);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadMoreArchived = async () => {
    setLoadingMore(true);
    try {
      const todos = useTodoStore.getState();
      await Promise.allSettled([
        settledPage && settledPage.loaded < settledPage.total
          ? todos.fetchSettledPage({ projectId }, settledPage.loaded, 'settled') : null,
        archivedPage && archivedPage.loaded < archivedPage.total
          ? todos.fetchSettledPage({ projectId }, archivedPage.loaded, 'archived') : null,
      ]);
    } finally {
      setLoadingMore(false);
    }
  };
  // --- Where each task belongs ---
  const tasks = useProjectTasks(projectId);
  const liveJobIds = useMemo(() => new Set(jobs.map((j) => j.id)), [jobs]);
  const notStarted = useMemo(() => notStartedTasks(tasks, liveJobIds), [tasks, liveJobIds]);
  const taskMatches = useCallback((task: Todo) => {
    const q = searchQuery.trim().toLowerCase();
    return !q || task.title.toLowerCase().includes(q) || taskHitIds.has(task.id);
  }, [searchQuery, taskHitIds]);
  // --- "Created by" ---
  //
  // Pending narrowed to one creator's jobs, chosen in the filter. It belongs to
  // the project and to Pending, like "Not merged" to Active; a search is asked
  // of every job, so it steps aside for one.
  const pendingCreators = useMemo(
    () => taskCreators(notStarted, { currentUserId, members: userDirectory }),
    [notStarted, currentUserId, userDirectory],
  );
  const [creatorKey, setCreatorKey] = useState<string | null>(null);
  useEffect(() => { setCreatorKey(null); }, [projectId]);
  useEffect(() => { if (tab !== 'not_started') setCreatorKey(null); }, [tab]);
  // The creator's last pending job started: nothing is left to narrow to.
  const creator = creatorKey ? pendingCreators.find((c) => c.key === creatorKey) ?? null : null;
  useEffect(() => { if (creatorKey && !creator) setCreatorKey(null); }, [creatorKey, creator]);
  const notStartedListed = useMemo(() => {
    if (isSearching) return notStarted.filter(taskMatches);
    if (creatorKey) return notStarted.filter((t) => taskCreatorKey(t, (id) => userDirectory.has(id)) === creatorKey);
    return notStarted;
  }, [isSearching, notStarted, taskMatches, creatorKey, userDirectory]);
  const archivedListed = useMemo(() => {
    const projectLoaded = archivedLoaded.has(projectId);
    return archivedTabRows(
      filterJobs(archivedJobs, searchQuery, chatMatchIds),
      projectLoaded ? tasks.filter(taskMatches) : [],
      liveJobIds,
    );
  }, [archivedJobs, searchQuery, chatMatchIds, archivedLoaded, projectId, tasks, taskMatches, liveJobIds]);

  // The tab follows what you are sent to. A job or task opened from anywhere —
  // a link, a notification, an agent starting — is shown with its own list beside
  // it, so a selection is never orphaned. It follows ONCE per selection: the job
  // you are on changing state under you (ending it archives it) is not you going
  // anywhere, so the list stays where you were.
  const selectedJobTab = useJobStore((s) => {
    const job = s.selectedJobId ? s.jobs.get(s.selectedJobId) : undefined;
    if (!job || job.projectId !== projectId) return null;
    return job.archivedAt != null ? 'archived' : 'started';
  });
  const selectedTaskTab = useTodoStore((s) => {
    const task = selectedTaskId ? s.todos.get(selectedTaskId) : undefined;
    return task ? taskJobTab(task, liveJobIds) : null;
  });
  useFollowSelection(projectId, selectedJobId && `job:${selectedJobId}`, selectedJobTab, setTab);
  useFollowSelection(projectId, selectedTaskId && `task:${selectedTaskId}`, selectedTaskTab, setTab);

  // Comment counts for the rows on screen, each read once (see the store).
  const countable = useMemo(() => {
    if (isSearching) return [];
    if (tab === 'started') return jobs.flatMap((j) => (j.todoId ? [j.todoId] : []));
    if (tab === 'not_started') return notStarted.map((t) => t.id);
    return archivedListed.flatMap((r) => (r.kind === 'task' ? [r.id] : r.job.todoId ? [r.job.todoId] : []));
  }, [isSearching, tab, jobs, notStarted, archivedListed]);
  useEffect(() => { void useTodoCommentCountStore.getState().ensureCounts(countable); }, [countable]);
  useEffect(() => useTodoCommentCountStore.getState().listen(), []);

  const filteredJobs = useMemo(
    () => filterJobs(jobs, searchQuery, chatMatchIds),
    [jobs, searchQuery, chatMatchIds],
  );

  // --- "Not merged" ---
  //
  // A filter you ask for beside the tabs, not a count shouting from the header: the
  // jobs whose task finished and whose branch still waits on a merge decision.
  // `useJobsWaitingToMerge` asks the job's BRANCH too, not just its ticket — a
  // closed pull request settles the question while leaving the ticket at
  // `done` for good. See `useSettledMergeJobs`.
  const waitingIds = useJobsWaitingToMerge(projectId);
  // --- "Working" ---
  //
  // The jobs an agent is running right now — the same rule (`isJobWorking`)
  // the Jobs tab's "(3 working)" counts, so choosing it leaves exactly those
  // rows on screen.
  const workingIds = useMemo(
    () => new Set(jobs.filter((job) => isJobWorking(job.status)).map((job) => job.id)),
    [jobs],
  );
  const [activeView, setActiveView] = useState<ActiveJobsView | null>(null);
  // The narrowing belongs to the project you turned it on for, and to Active.
  useEffect(() => { setActiveView(null); }, [projectId]);
  useEffect(() => { if (tab !== 'started') setActiveView(null); }, [tab]);

  const listedJobs = useMemo(() => {
    // A search is asked of every job, so the filter steps aside for it.
    if (!activeView || isSearching) return filteredJobs;
    const ids = activeView === 'working' ? workingIds : waitingIds;
    return filteredJobs.filter((job) => ids.has(job.id));
  }, [filteredJobs, activeView, isSearching, workingIds, waitingIds]);
  /** The list on screen is a subset of the project's jobs (search, or the filter). */
  const listNarrowed = isSearching || activeView !== null;

  const jobGroups = useMemo(
    () => groupJobsByOwner(listedJobs, {
      currentUserId,
      resolveName: (id) => userDirectory.get(id)?.name ?? null,
    }),
    [listedJobs, currentUserId, userDirectory],
  );
  // Whether a row needs to say whose job it is is a fact about the PROJECT —
  // do its jobs come from more than one person? — so it is counted over every
  // job the project has, never over the slice a filter left behind. Counting
  // the groups on screen instead was the reported bug: narrow to the one job
  // waiting to be merged and the owner header it sat under vanished with the
  // rows around it, taking the row's only attribution with it.
  const ownerBuckets = useMemo(
    () => countJobOwnerGroups(jobs, (id) => userDirectory.get(id)?.name ?? null),
    [jobs, userDirectory],
  );
  const showGroupHeaders = ownerBuckets > 1;

  // Local drag state. Dropping onto another group's zone reassigns the owner;
  // dragging within a group reorders it. The ref mirrors the state for the
  // row handlers, which must stay identity-stable (they are props of memoized
  // rows) and so cannot close over it.
  const [jobDrag, setJobDrag] = useState<JobDragState | null>(null);
  const jobDragRef = useRef(jobDrag);
  jobDragRef.current = jobDrag;

  const handleRowDragStart = useCallback((e: React.DragEvent, job: Job, groupKey: string, index: number) => {
    e.stopPropagation();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', job.id);
    setJobDrag({ draggedId: job.id, draggedOwner: job.ownerUserId ?? null, overKey: groupKey, overIndex: index });
  }, []);

  const handleRowDragOver = useCallback((e: React.DragEvent, groupKey: string, index: number) => {
    // Only a job drag is droppable here — a file dragged across the list must
    // keep the browser's "not allowed" cursor.
    if (!jobDragRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const overIndex = slotAt(e.currentTarget.getBoundingClientRect(), index, e.clientY);
    // The browser repeats this event for every pointer move; the slot the
    // indicator sits in changes far less often. Keep the state object when it
    // hasn't, so nothing downstream re-renders.
    setJobDrag((d) => (d && (d.overKey !== groupKey || d.overIndex !== overIndex) ? { ...d, overKey: groupKey, overIndex } : d));
  }, []);

  const handleRowDragEnd = useCallback((e: React.DragEvent) => {
    e.stopPropagation();
    setJobDrag(null);
  }, []);

  // The same drag with a finger. A phone's browser opens the row's menu on a
  // hold and never starts an HTML5 drag from a touch, so the hold lifts the
  // row (its menu shows, as on desktop right-click) and moving the finger
  // puts the menu away and drags. The slot is found by hit-testing under the
  // finger — a touch has no `dragover` — and kept in `jobDragRef` as it moves,
  // so the drop reads the slot the finger was last over, not the last render's.
  const listRef = useRef<HTMLDivElement>(null);
  const [liftedJobId, setLiftedJobId] = useState<string | null>(null);
  // The name riding under the finger while a touch drag is in flight; the row
  // itself stays in place, dimmed, as it does under a mouse drag.
  const [touchGhost, setTouchGhost] = useState<string | null>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const ghostY = useRef(0);
  const touchDropRef = useRef<(d: JobDragState) => void>(() => {});
  useTouchHoldDrag<JobRowTarget>({
    scrollRef: listRef,
    pick: (target) => {
      if (target.closest('input, textarea')) return null; // an inline rename
      const row = readJobRowTarget(target);
      // Archived rows take no part in ordering or ownership (see below).
      if (!row || row.groupKey === ARCHIVED_GROUP_KEY) return null;
      return { jobId: row.jobId, groupKey: row.groupKey, index: row.index };
    },
    onLift: (item) => setLiftedJobId(item.jobId),
    onRelease: () => setLiftedJobId(null),
    onStart: (item, _x, y) => {
      const job = useJobStore.getState().jobs.get(item.jobId);
      setContextMenu(null);
      setLiftedJobId(null);
      ghostY.current = y;
      setTouchGhost(job?.name || (job?.agentId && agentNameById.get(job.agentId)) || 'Session');
      const d: JobDragState = { draggedId: item.jobId, draggedOwner: job?.ownerUserId ?? null, overKey: item.groupKey, overIndex: item.index };
      jobDragRef.current = d;
      setJobDrag(d);
    },
    onMove: (x, y) => {
      ghostY.current = y;
      if (ghostRef.current) ghostRef.current.style.transform = `translateY(${y}px)`;
      const d = jobDragRef.current;
      if (!d) return;
      // The ghost is pointer-events-none, so this finds what is under it.
      const hit = document.elementFromPoint(x, y);
      const row = readJobRowTarget(hit);
      let next = d;
      if (row && row.groupKey !== ARCHIVED_GROUP_KEY) {
        const overIndex = slotAt(row.element.getBoundingClientRect(), row.index, y);
        if (d.overKey !== row.groupKey || d.overIndex !== overIndex) next = { ...d, overKey: row.groupKey, overIndex };
      } else {
        // Over a group's header or padding: as the group's own dragover, park
        // the slot at its end on entering it.
        const group = readJobGroupTarget(hit);
        if (group && d.overKey !== group.groupKey) next = { ...d, overKey: group.groupKey, overIndex: group.count };
      }
      if (next !== d) {
        jobDragRef.current = next;
        setJobDrag(next);
      }
    },
    onEnd: (dropped) => {
      const d = jobDragRef.current;
      setTouchGhost(null);
      if (dropped && d) touchDropRef.current(d);
      else setJobDrag(null);
    },
  });

  // Right-click context menu (admin-only, matching the legacy sidebar) and the
  // inline rename it can trigger. Rename also opens via double-click on a row.
  const [contextMenu, setContextMenu] = useState<JobContextMenuTarget | null>(null);
  const [renaming, setRenaming] = useState<{ jobId: string; name: string } | null>(null);
  const handleContextMenu = useCallback((e: React.MouseEvent, job: Job, displayName: string, mayManage: boolean) => {
    const selected = selectionRef.current.selectedIds;
    // Right-clicking one of several selected rows is about all of them.
    if (selected.length > 1 && selected.includes(job.id)) {
      e.preventDefault();
      e.stopPropagation();
      setBulkMenu({ x: e.clientX, y: e.clientY, jobIds: selected });
      return;
    }
    if (!mayManage) return;
    e.preventDefault();
    e.stopPropagation();
    // A right-click outside the selection is about that row alone.
    if (selected.length > 0) setSelection({ ids: new Set(), anchor: job.id });
    setContextMenu({ x: e.clientX, y: e.clientY, jobId: job.id, name: displayName, status: job.status, todoId: job.todoId });
  }, []);
  // The same for a job with no agent run (Pending, and task rows in Archived).
  // Opened only when the viewer may do something to the task; otherwise the
  // right-click is left alone.
  const [taskMenu, setTaskMenu] = useState<TaskContextMenuTarget | null>(null);
  const taskRights = useTaskRowRights();
  const taskRightsRef = useRef(taskRights);
  taskRightsRef.current = taskRights;
  const handleTaskContextMenu = useCallback((e: React.MouseEvent, task: Todo) => {
    const may = taskRowActions(taskRightsRef.current, task.createdBy);
    if (!may.archive && !may.remove) return;
    e.preventDefault();
    e.stopPropagation();
    setTaskMenu({ x: e.clientX, y: e.clientY, todoId: task.id });
  }, []);
  const closeTaskMenu = useCallback(() => setTaskMenu(null), []);
  const handleRenameStart = useCallback((job: Job, displayName: string) => {
    // Another member's browser job is theirs to rename.
    if (!mayInstructJob(job, currentUserId)) return;
    setRenaming({ jobId: job.id, name: displayName });
  }, [currentUserId]);
  const handleRenameChange = useCallback((jobId: string, name: string) => {
    setRenaming({ jobId, name });
  }, []);
  const handleRenameCancel = useCallback(() => setRenaming(null), []);
  const handleRenameSubmit = useCallback(async (jobId: string, name: string) => {
    setRenaming(null);
    const trimmed = name.trim();
    if (!trimmed) return;
    const current = useJobStore.getState().jobs.get(jobId);
    if (current && trimmed !== current.name) {
      await useJobStore.getState().renameJob(jobId, trimmed);
    }
  }, []);

  // Per-owner-group collapse, remembered per project.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem(`runhq:jobs-groups-collapsed:${projectId}`);
      return new Set(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set();
    }
  });
  const toggleGroupCollapsed = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      try { localStorage.setItem(`runhq:jobs-groups-collapsed:${projectId}`, JSON.stringify([...next])); } catch { /* ignore */ }
      return next;
    });
  };

  // --- Multi-selection (Shift / Ctrl-click) ---
  //
  // The job rows on screen, top to bottom: what a Shift-click range runs over
  // and what a selection may still act on. Rows folded into a collapsed group
  // are not on screen. In a search a job can show under Active (the selected
  // archived job stays in the list proper) and under Archived; it is one job.
  const visibleJobIds = useMemo(() => {
    const started = jobGroups.flatMap((g) => (
      showGroupHeaders && !listNarrowed && collapsedGroups.has(g.key) ? [] : g.jobs.map((j) => j.id)
    ));
    const archived = archivedListed.flatMap((r) => (r.kind === 'task' ? [] : [r.id]));
    const ids = isSearching ? [...started, ...archived] : tab === 'started' ? started : tab === 'archived' ? archived : [];
    return [...new Set(ids)];
  }, [jobGroups, showGroupHeaders, listNarrowed, collapsedGroups, archivedListed, isSearching, tab]);
  const [selection, setSelection] = useState<JobSelection>(EMPTY_JOB_SELECTION);
  // A selection belongs to the list it was made in.
  useEffect(() => { setSelection(EMPTY_JOB_SELECTION); }, [projectId, tab, isSearching]);
  // Selected rows that left the screen (archived, deleted, filtered away) drop out.
  const selectedIds = useMemo(() => selectedOnScreen(selection, visibleJobIds), [selection, visibleJobIds]);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  // Row callbacks are identity-stable (memoized rows), so they read these.
  const selectionRef = useRef({ selection, visibleJobIds, selectedIds });
  selectionRef.current = { selection, visibleJobIds, selectedIds };
  const handleSelect = useCallback((jobId: string, mods: JobClickModifiers) => {
    const { selection: current, visibleJobIds: visible, selectedIds: onScreen } = selectionRef.current;
    const result = clickJob(
      { ids: new Set(onScreen), anchor: current.anchor },
      jobId,
      mods,
      useJobStore.getState().selectedJobId,
      visible,
    );
    setSelection(result.selection);
    if (result.open) onSelectJobRef.current(jobId);
  }, []);
  const [bulkMenu, setBulkMenu] = useState<JobBulkContextMenuTarget | null>(null);
  const hasSelection = selectedIds.length > 0;
  useEffect(() => {
    if (!hasSelection || bulkMenu) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelection(EMPTY_JOB_SELECTION); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hasSelection, bulkMenu]);

  const handleJobGroupDrop = (group: typeof jobGroups[number], d: JobDragState | null = jobDrag) => {
    setJobDrag(null);
    if (!d) return;
    const dragged = jobs.find((s) => s.id === d.draggedId);
    if (!dragged) return;
    // A widget user's group holds the jobs their tickets started; it is nobody
    // a job can be given to, so only its own jobs reorder there.
    if (group.kind === 'widget' && !group.jobs.some((j) => j.id === dragged.id)) return;
    const targetOwner = group.userId; // null = System (unassigned), or a widget user's own jobs
    const currentOwner = dragged.ownerUserId ?? null;
    if (currentOwner !== targetOwner) {
      // Reassign — any member, except another member's browser job (only they reassign it).
      if (mayInstructJob(dragged, currentUserId)) void setJobOwner(dragged.id, targetOwner);
      return;
    }
    if (!isAdmin) return; // within-group reorder is admin-gated
    // A reorder persists the project's WHOLE order from what is on screen
    // (`reorder` writes sortOrder = position for every id it is handed), so a
    // narrowed list must not commit one: the jobs the filter is hiding are not
    // in `jobGroups`, keep the positions they had, and would land interleaved
    // at random with the ones just renumbered. Reassigning an owner (above) is
    // one job's own field and stays allowed.
    if (listNarrowed) return;
    const groupIds = group.jobs.map((j) => j.id);
    const from = groupIds.indexOf(dragged.id);
    if (from === -1) return;
    let insertAt = d.overKey === group.key && d.overIndex != null ? d.overIndex : groupIds.length;
    if (insertAt > from) insertAt -= 1;
    const without = groupIds.filter((id) => id !== dragged.id);
    insertAt = Math.max(0, Math.min(insertAt, without.length));
    without.splice(insertAt, 0, dragged.id);
    if (without.join(',') === groupIds.join(',')) return;
    // Persist the full project order (grouped display order) so sortOrder stays consistent.
    const fullOrder = jobGroups.flatMap((g) => (g.key === group.key ? without : g.jobs.map((j) => j.id)));
    void reorderJobs(fullOrder);
  };
  touchDropRef.current = (d) => {
    const group = jobGroups.find((g) => g.key === d.overKey);
    if (group) handleJobGroupDrop(group, d);
    else setJobDrag(null);
  };

  // Sticky header: "Jobs" on the left, search toggle (all users) and an
  // admin-only New Job button on the right, the tabs beneath them. New Job opens the global
  // QuickTaskModal (mounted in ServerPage) via the shared jobStore flag.
  //
  // New Job is the list's primary action, so at every size it is a labelled,
  // filled button — the same "New Task" button the Todo tab shows — never a
  // bare 20px "+" that reads as chrome. Two scales, one breakpoint (`lg`, the
  // one JobsTabPane and `useIsMobile` key on): below lg the list IS the screen
  // (a phone), so both controls grow to touch targets; at lg the list is a
  // dense 240px column beside the job, so search stays a 20px glyph and New
  // Job tightens to the header's height.
  const header = (
    <div className="sticky top-0 z-10 bg-slate-900 border-b border-slate-700/60">
      <div className="flex items-center gap-2 pl-3.5 pr-2 h-12">
        <span className="text-sm font-semibold text-slate-100">Jobs</span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => {
            setSearchOpen((open) => {
              const next = !open;
              if (!next) setSearchQuery('');
              return next;
            });
          }}
          aria-label="Search jobs"
          aria-pressed={searchOpen}
          className={`flex items-center justify-center w-9 h-9 lg:w-7 lg:h-7 rounded-lg shrink-0 transition-colors ${
            searchOpen ? 'bg-slate-700 text-slate-100' : 'text-slate-400 hover:bg-slate-700/60 hover:text-slate-100'
          }`}
        >
          <Search className="w-4 h-4 lg:w-3.5 lg:h-3.5" />
        </button>
        {isAdmin && (
          <button
            type="button"
            onClick={() => useJobStore.getState().setQuickTaskProjectId(projectId)}
            aria-label="New job"
            className="flex items-center justify-center gap-1 shrink-0 rounded-lg transition-colors h-9 px-3 text-[13px] font-semibold bg-blue-300 text-slate-950 hover:bg-blue-200 lg:h-7 lg:pl-2 lg:pr-2.5"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New job</span>
          </button>
        )}
      </div>
      {searchOpen && (
        <div className="relative mx-3 mb-2">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search jobs and chats"
            aria-label="Search jobs"
            className="h-8 w-full rounded-lg border border-slate-600 bg-slate-900 pl-2.5 pr-8 text-[13px] text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
          />
          {/* Clearing keeps the field open and focused — the next query is
              usually typed straight after. The header toggle closes it. */}
          {searchQuery && (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                searchInputRef.current?.focus();
              }}
              aria-label="Clear search"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-700 hover:text-slate-100"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}
      {/* A search is asked of every job and answers under its tab's name (and
          Archived), so the tabs step aside until it is cleared. */}
      {!isSearching && (
        <div className="flex items-center gap-2 pl-3.5 pr-2">
          <JobsTabs
            tab={tab}
            counts={{ started: jobs.length, not_started: notStarted.length }}
            onChange={chooseTab}
          />
          <span className="flex-1" />
          <JobsFilterMenu
            activeView={activeView}
            workingCount={workingIds.size}
            notMergedCount={waitingIds.size}
            archived={tab === 'archived'}
            onActiveView={(view) => {
              if (view && tab !== 'started') chooseTab('started');
              setActiveView(view);
            }}
            onArchived={(on) => chooseTab(on ? 'archived' : 'started')}
            creators={pendingCreators}
            creatorKey={creator?.key ?? null}
            onCreator={(key) => {
              if (key && tab !== 'not_started') chooseTab('not_started');
              setCreatorKey(key);
            }}
          />
        </div>
      )}
      {/* What the filter is showing, named where the list starts, with the way out. */}
      {!isSearching && (activeView || tab === 'archived' || creator) && (
        <div className="flex items-center gap-2 px-3.5 py-2">
          <span className="truncate text-xs text-slate-400">
            {tab === 'archived' ? 'Archived' : creator ? (creator.kind === 'widget' ? 'From the widget' : `Created by ${creator.name}`) : ACTIVE_JOBS_VIEW_LABEL[activeView!]}
          </span>
          <button
            type="button"
            onClick={() => (tab === 'archived' ? chooseTab('started') : creator ? setCreatorKey(null) : setActiveView(null))}
            aria-label={tab === 'archived' ? 'Leave archived' : creator ? 'Show every pending job' : 'Show every active job'}
            title="Clear"
            className="rounded p-0.5 text-slate-400 hover:bg-slate-700 hover:text-slate-100"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );

  const sectionLabel = (label: string, count: number) => (
    <div className="flex items-center justify-between pl-4 pr-3 pt-3 pb-1 text-xs font-medium text-slate-400">
      <span>{label}</span>
      <span className="tabular-nums">{count}</span>
    </div>
  );

  const startedList = (
      <ul className="py-1">
        {jobGroups.map((group) => {
          const isReassignTarget = !!jobDrag && jobDrag.overKey === group.key && group.kind !== 'widget' && (jobDrag.draggedOwner ?? null) !== group.userId;
          // A collapsed group yields while the list is narrowed. Otherwise a
          // filter can answer "which ones?" with an empty column — the two
          // jobs are in the list, inside a group that was folded away weeks
          // ago — which is the complaint this strip exists to answer, and the
          // same reason a search hit must not hide inside a fold either.
          const groupCollapsed = showGroupHeaders && !listNarrowed && collapsedGroups.has(group.key);
          // The reorder indicator: drawn between rows of the dragged job's own
          // group, at the slot the drag is currently over.
          const indicatorAt = jobDrag && jobDrag.overKey === group.key && (jobDrag.draggedOwner ?? null) === group.userId
            && (group.kind !== 'widget' || group.jobs.some((j) => j.id === jobDrag.draggedId))
            ? jobDrag.overIndex
            : null;
          return (
            <li
              key={group.key}
              {...jobGroupTarget({ groupKey: group.key, count: group.jobs.length })}
              // Reached when the pointer is over the group but not over a row:
              // its header, the indicator line, the padding. Entering a group
              // this way parks the slot at its end; once inside, the slot is
              // whatever the rows last set it to. Same discipline as the row
              // handler: the state object survives an event that changes
              // nothing, so resting on a header costs no render.
              onDragOver={(e) => {
                if (!jobDrag) return;
                e.preventDefault();
                setJobDrag((d) => (d && d.overKey !== group.key ? { ...d, overKey: group.key, overIndex: group.jobs.length } : d));
              }}
              onDrop={(e) => { e.preventDefault(); handleJobGroupDrop(group); }}
              className={`rounded-lg transition-colors ${isReassignTarget ? 'bg-blue-900/30 ring-1 ring-blue-300/40' : ''}`}
            >
              {showGroupHeaders && (
                <button
                  type="button"
                  onClick={() => toggleGroupCollapsed(group.key)}
                  className="w-full flex items-center gap-2 pl-3.5 pr-3 pt-3 pb-1 select-none text-slate-400 hover:text-slate-200 transition-colors"
                >
                  <Avatar
                    name={group.label}
                    size="xs"
                    imageUrl={group.userId ? (userDirectory.get(group.userId)?.avatarUrl ?? undefined) : undefined}
                  />
                  <span className="text-xs font-medium truncate">{group.label}</span>
                  <span className="flex-1" aria-hidden />
                  <span className="text-xs tabular-nums shrink-0">{group.jobs.length}</span>
                  {groupCollapsed
                    ? <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                    : <ChevronDown className="w-3.5 h-3.5 shrink-0" />}
                </button>
              )}
              {!groupCollapsed && (
              <ul>
                {group.jobs.map((job, idxInGroup) => (
                  <React.Fragment key={job.id}>
                    {indicatorAt === idxInGroup && jobDrag?.draggedId !== job.id && (
                      <li className="h-0.5 bg-blue-300 rounded-full mx-4" aria-hidden />
                    )}
                    <JobsSidebarRow
                      job={job}
                      agentName={(job.agentId && agentNameById.get(job.agentId)) || null}
                      groupKey={group.key}
                      index={idxInGroup}
                      href={wsId ? `/server/${wsId}/session/${job.id}` : null}
                      selected={selectedJobId === job.id}
                      multiSelected={selectedIdSet.has(job.id)}
                      dragged={jobDrag?.draggedId === job.id}
                      lifted={liftedJobId === job.id}
                      viewers={jobHumanUsers.get(job.id)}
                      renamingName={renaming?.jobId === job.id ? renaming.name : null}
                      onSelect={handleSelect}
                      onDragStart={handleRowDragStart}
                      onDragOver={handleRowDragOver}
                      onDragEnd={handleRowDragEnd}
                      onContextMenu={handleContextMenu}
                      onRenameStart={handleRenameStart}
                      onRenameChange={handleRenameChange}
                      onRenameSubmit={handleRenameSubmit}
                      onRenameCancel={handleRenameCancel}
                    />
                  </React.Fragment>
                ))}
                {indicatorAt === group.jobs.length && (
                  <li className="h-0.5 bg-blue-300 rounded-full mx-4" aria-hidden />
                )}
              </ul>
              )}
            </li>
          );
        })}
      </ul>
  );

  const notStartedList = (
    <ul className="py-1" data-testid="jobs-not-started">
      {notStartedListed.map((task) => (
        <TaskRow
          key={task.id}
          task={task}
          href={taskHref(task.id)}
          selected={selectedTaskId === task.id}
          onSelect={handleSelectTask}
          onContextMenu={handleTaskContextMenu}
        />
      ))}
    </ul>
  );

  const archivedList = (
    <ul className="py-1" data-testid="jobs-archived">
      {archivedListed.map((row, idx) => (row.kind === 'task' ? (
        <TaskRow
          key={row.id}
          task={row.task}
          href={taskHref(row.id)}
          selected={selectedTaskId === row.id}
          onSelect={handleSelectTask}
          onContextMenu={handleTaskContextMenu}
        />
      ) : (
        <JobsSidebarRow
          key={row.id}
          job={row.job}
          agentName={(row.job.agentId && agentNameById.get(row.job.agentId)) || null}
          groupKey={ARCHIVED_GROUP_KEY}
          index={idx}
          href={wsId ? `/server/${wsId}/session/${row.id}` : null}
          selected={selectedJobId === row.id}
          multiSelected={selectedIdSet.has(row.id)}
          dragged={false}
          lifted={false}
          viewers={jobHumanUsers.get(row.id)}
          renamingName={renaming?.jobId === row.id ? renaming!.name : null}
          onSelect={handleSelect}
          // Archived rows take no part in ordering or ownership: there is
          // nothing to reorder in a history list, and a drop into a live
          // group would silently reassign a job nobody is working on.
          onDragStart={noopDragStart}
          onDragOver={noopDragOver}
          onDragEnd={noopDragEnd}
          onContextMenu={handleContextMenu}
          onRenameStart={handleRenameStart}
          onRenameChange={handleRenameChange}
          onRenameSubmit={handleRenameSubmit}
          onRenameCancel={handleRenameCancel}
        />
      )))}
    </ul>
  );

  const emptyLine = (text: string) => <div className="px-4 py-3 text-[13px] text-slate-400">{text}</div>;

  let body: React.ReactNode;
  if (isSearching) {
    const found = listedJobs.length + notStartedListed.length + archivedListed.length;
    body = (
      <>
        {startRows}
        {/* "Nothing matched" is only true once everything asked has answered; said
            earlier, it flashes above hits that are still on their way. */}
        {found === 0 && !startRows && archivedLoaded.has(projectId) && taskSearchAnswered && emptyLine('No matching jobs')}
        {listedJobs.length > 0 && <>{sectionLabel('Active', listedJobs.length)}{startedList}</>}
        {notStartedListed.length > 0 && <>{sectionLabel('Pending', notStartedListed.length)}{notStartedList}</>}
        {archivedListed.length > 0 && <>{sectionLabel('Archived', archivedListed.length)}{archivedList}</>}
      </>
    );
  } else if (tab === 'not_started') {
    body = notStartedListed.length > 0 ? notStartedList : emptyLine('Nothing pending');
  } else if (tab === 'archived') {
    body = (
      <>
        {archivedListed.length > 0
          ? archivedList
          : archivedLoaded.has(projectId) && emptyLine('Nothing archived')}
        {hasMoreArchived && (
          <button
            type="button"
            onClick={() => void loadMoreArchived()}
            disabled={loadingMore}
            className="mx-1.5 mb-2 h-8 w-[calc(100%-0.75rem)] rounded-md text-xs text-slate-400 transition-colors hover:bg-slate-700/50 hover:text-slate-100 disabled:opacity-60"
          >
            {loadingMore ? 'Loading…' : 'Show more'}
          </button>
        )}
      </>
    );
  } else {
    body = (
      <>
        {startRows}
        {listedJobs.length > 0 ? startedList : !startRows && emptyLine(
          activeView === 'working' ? 'No job is working right now'
            : activeView === 'not_merged' ? 'Every finished job is merged'
            : 'No jobs yet',
        )}
      </>
    );
  }

  return (
    <div ref={listRef} className="h-full overflow-y-auto">
      {header}
      {body}
      {contextMenu && (
        <JobContextMenu
          target={contextMenu}
          onClose={() => setContextMenu(null)}
          onRename={(jobId, currentName) => setRenaming({ jobId, name: currentName })}
        />
      )}
      {bulkMenu && (
        <JobBulkContextMenu
          target={bulkMenu}
          onClose={() => setBulkMenu(null)}
          onDone={() => setSelection(EMPTY_JOB_SELECTION)}
        />
      )}
      {taskMenu && <TaskContextMenu target={taskMenu} onClose={closeTaskMenu} />}
      {touchGhost != null && createPortal(
        <div
          ref={ghostRef}
          aria-hidden
          className="fixed left-3 right-3 top-0 z-50 -mt-5 pointer-events-none truncate rounded-md bg-slate-700 px-3 py-2 text-[13px] font-medium text-slate-100 shadow-xl ring-1 ring-blue-300/60"
          style={{ transform: `translateY(${ghostY.current}px)` }}
        >
          {touchGhost}
        </div>,
        document.body,
      )}
    </div>
  );
};

export default JobsSidebar;
