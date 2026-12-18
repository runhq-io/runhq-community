/**
 * Per-tool counts for the shell's tool lists — today, the two numbers the
 * JOBS tab carries and nothing else:
 *
 *   active   — jobs an agent is executing right now, shown as the quiet
 *              "(3 working)" after the tab's name.
 *   waiting  — jobs whose task is finished and waiting on a merge decision,
 *              shown as a count pill. The one notification counter left in
 *              the shell, because it is the one number a person acts on.
 *
 * This module used to count ATTENTION for four tools at once: Jobs, Todo,
 * Deploy and Users each carried a red pill, repeated on the pane row, the
 * tool strip, the library card and — summed — the Workbench row. The shell
 * greeted you with a wall of alarms no single action ever cleared, so the
 * numbers stopped being read. What is left is one tool's two numbers, and
 * NOTHING aggregates them: the Workbench row shows no count at all, since a
 * sum of other rows' numbers is exactly what made the pile.
 *
 * Every count is DERIVED from state the client already holds (jobs, todos, and
 * — for the branch verdicts behind `mergeSettled` — the app's PR/branch cache):
 * no network, no "seen" bookkeeping, and therefore no way for a number to
 * disagree with the tab behind it.
 *
 * The two predicates come from the protocol, so the workspace server, the
 * assistant and this pane all mean the same thing by them: {@link isJobWorking}
 * (executing right now — NOT {@link isJobActive}, which also counts a job
 * that is idle, queued or blocked on a person) and {@link isTodoAwaitingHuman}
 * (finished work awaiting a merge decision). The second is necessary but not
 * sufficient: see {@link isJobWaitingToMerge}, which also asks the job's BRANCH
 * whether a merge decision is still owed at all.
 *
 * The WORDING lives in the tool catalog (`activity` / `waiting` on the tool's
 * definition, read through `toolActivityCount` and `toolWaitingTitle`), so a
 * tool this module never counts cannot show a number, and a tool it counts
 * is worded one way everywhere.
 */
import { useMemo } from 'react';
import type { Job, Todo } from '@runhq/server-protocol';
import { isJobWorking, isTodoAwaitingHuman } from '@runhq/server-protocol';
import { TOOL_IDS, type ToolId } from '../tools';
import { useJobStore } from '../stores/jobStore';
import { useTodoStore } from '../stores/todoStore';

/** What one tool's row can say about itself. Both numbers are always present. */
export interface ToolCount {
  /** Things running right now — the quiet "(3 working)". */
  active: number;
  /** Things finished and waiting on a person — the count pill. */
  waiting: number;
}

/**
 * Counts per tool for ONE project. A tool with nothing to say is absent, so
 * `{}` is the usual value. Keyed by `ToolId` rather than being a bare pair of
 * job numbers: every surface renders a LIST of tools and asks this per tool,
 * which is what keeps "which tools carry a count" one answer (here, plus the
 * catalog's wording) instead of an `if (tool === 'jobs')` in each of them.
 */
export type ProjectToolCounts = Partial<Record<ToolId, ToolCount>>;

/** The fields a job is counted by — satisfied by a full row and by an index entry. */
export type CountedJob = Pick<Job, 'status' | 'projectId' | 'todoId' | 'archivedAt' | 'gitBranch'>;
/** The fields a todo is counted by — satisfied by a full row and by an index entry. */
export type CountedTodo = Pick<Todo, 'status' | 'isArchived' | 'gitBranch'>;

export interface ToolCountSources {
  jobs: ReadonlyMap<string, CountedJob>;
  /** Keyed by todo id. Full rows or index entries — whichever covers every todo. */
  todos: ReadonlyMap<string, CountedTodo>;
  /**
   * The ids of the jobs whose branch has already SETTLED the merge question —
   * its work is in base, its pull request was closed unmerged, or it has no
   * pull request and no commit of its own to open one for. Those jobs
   * are not waiting on a merge decision whatever their ticket says.
   *
   * Separate from the two maps above because it is the one fact here the
   * shared stores do not hold: it comes from the app's PR/branch cache (on the
   * web, `branchStatusStore` via `useSettledMergeJobs`, which reads the exact
   * verdict each job row draws). A platform with no such cache passes
   * {@link NO_MERGE_VERDICTS} and gets the answer without branch verdicts — which is what
   * every caller got before this existed.
   *
   * Empty means "nothing settled", NOT "nothing known": an unknown branch
   * leaves its job in the count. That is the safe direction — the job is on the
   * board, listed, and one click from the verdict — where hiding a job whose
   * PR we simply have not read yet would take work off the board silently.
   */
  mergeSettled: ReadonlySet<string>;
}

/**
 * The answer of an app that holds no branch verdicts at all — every job counted
 * on its ticket and its own branch alone.
 *
 * A shared constant rather than a `new Set()` per caller for two reasons: it
 * says WHY the set is empty ("this platform cannot answer", not "nothing is
 * settled today"), and it keeps its identity, so a platform passing it cannot
 * invalidate the counting memos on every render.
 */
export const NO_MERGE_VERDICTS: ReadonlySet<string> = new Set();

/** An archived job is off the board: the Jobs tab does not list it, so nothing counts it. */
function onBoard(job: CountedJob): boolean {
  return !job.archivedAt;
}

/**
 * Is this ONE job waiting on a merge decision — the thing the pill counts?
 *
 * Exported because a count nobody can trace is a count nobody believes: the
 * pill said "2 jobs waiting to be merged" over a list that named neither of
 * them, and the only honest fix is for the list to ask the very same question
 * of each row ({@link selectJobsWaitingToMerge}) rather than approximate it.
 * Anything that shows or narrows by this fact goes through here, so the number
 * and the rows are the same answer by construction.
 *
 * TWO facts, because the ticket alone cannot answer it. `isTodoAwaitingHuman`
 * says the WORK is finished and has a branch — but a branch's merge question
 * can be over while its ticket sits at `done` for good: a closed pull request
 * leaves the task exactly where it was (the BE never rewinds it), and a branch
 * can land by a path no PR drove. Counting the ticket alone put such a job in
 * the pill and in the narrowed list with no action left that could ever clear
 * it — a closed PR's job kept showing under "waiting to be merged". So the branch's own verdict removes it: see `mergeSettled`.
 *
 * And the branch has to be the JOB's. Every merge control a job offers —
 * Merge, Open PR, "Already merged" — acts on `job.gitBranch`, so a job that
 * ran in the shared checkout (no worktree) has nothing this UI could merge,
 * even when its ticket still carries a branch from an earlier worktree run or
 * one since removed. Counting such jobs on their ticket filled the pill with
 * "29 jobs waiting to be merged" on a project that never used worktrees.
 */
export function isJobWaitingToMerge(
  jobId: string,
  job: CountedJob,
  sources: Pick<ToolCountSources, 'todos' | 'mergeSettled'>,
): boolean {
  if (!onBoard(job) || !job.gitBranch) return false;
  if (sources.mergeSettled.has(jobId)) return false;
  const todo = job.todoId ? sources.todos.get(job.todoId) : undefined;
  return !!todo && isTodoAwaitingHuman(todo);
}

/**
 * Pure: WHICH of a project's jobs are waiting on a merge decision. The set
 * whose size is that project's `waiting` count.
 */
export function selectJobsWaitingToMerge(
  projectId: string,
  sources: ToolCountSources,
): Set<string> {
  const ids = new Set<string>();
  // Keyed by job id, so the key IS the identity — `CountedJob` stays the set
  // of fields the counting reads and nothing more.
  for (const [id, job] of sources.jobs) {
    if (job.projectId === projectId && isJobWaitingToMerge(id, job, sources)) ids.add(id);
  }
  return ids;
}

/**
 * Pure: the counts of every asked-for project, keyed by project id. Every
 * asked-for project gets an entry (possibly `{}`), no other project does, and
 * a tool whose numbers are all zero is omitted rather than set to zeroes.
 */
export function countProjectToolCounts(
  projectIds: readonly string[],
  sources: ToolCountSources,
): Map<string, ProjectToolCounts> {
  const jobCounts = new Map<string, ToolCount>(
    projectIds.map((id) => [id, { active: 0, waiting: 0 }]),
  );
  for (const [id, job] of sources.jobs) {
    // Jobs of projects nobody asked about are not counted into anything.
    const counts = jobCounts.get(job.projectId);
    if (!counts || !onBoard(job)) continue;
    if (isJobWorking(job.status)) counts.active += 1;
    if (isJobWaitingToMerge(id, job, sources)) counts.waiting += 1;
  }

  const out = new Map<string, ProjectToolCounts>();
  for (const id of projectIds) {
    const jobs = jobCounts.get(id)!;
    out.set(id, jobs.active > 0 || jobs.waiting > 0 ? { jobs } : {});
  }
  return out;
}

/**
 * The store maps every count here is derived from, plus the branch verdicts the
 * caller brings ({@link ToolCountSources.mergeSettled}).
 *
 * One place, because the pill's number and the list that has to show you the
 * same jobs must read the same two maps: a surface that reached for
 * `todos` where the counting reads `todoIndex` would disagree with the pill
 * for exactly the settled tickets the lean hydration left as index entries.
 * The web keeps the third source honest the same way — every surface gets it
 * from `useSettledMergeJobs`, through `@/hooks/useToolCounts`.
 */
function useToolCountSources(mergeSettled: ReadonlySet<string>): ToolCountSources {
  const jobs = useJobStore((s) => s.jobs);
  const todoRows = useTodoStore((s) => s.todos);
  const todoIndex = useTodoStore((s) => s.todoIndex);
  // The index covers every todo; the rows are everything only after a full
  // (non-lean) hydration, which leaves no index. A job whose ticket is not in
  // the loaded rows must still be counted as waiting.
  const todos: ReadonlyMap<string, CountedTodo> = todoIndex ?? todoRows;
  return { jobs, todos, mergeSettled };
}

/**
 * The counts of every listed project, as one map.
 *
 * The stores replace their Maps on every write, so the counting reruns on
 * each of those renders (one linear pass — cheap); what must NOT happen is a
 * new result Map when no number changed, or the whole pane would re-render
 * on every job heartbeat. The counts are therefore reduced to one string key
 * and the map is memoised on that, so it keeps its identity until a number
 * actually moves.
 */
export function useProjectToolCounts(
  projectIds: readonly string[],
  /**
   * See `ToolCountSources.mergeSettled`. REQUIRED, and deliberately not
   * defaulted to the empty set: a surface that silently skipped it would put
   * closed-PR and already-landed jobs back into the pill, disagreeing with the
   * Jobs list beside it. On the web, `useSettledMergeJobs` answers it; an app
   * that holds no branch verdicts says so with {@link NO_MERGE_VERDICTS}.
   */
  mergeSettled: ReadonlySet<string>,
): ReadonlyMap<string, ProjectToolCounts> {
  const sources = useToolCountSources(mergeSettled);
  const { jobs, todos } = sources;
  const idsKey = projectIds.join(',');
  const counted = useMemo(
    () => countProjectToolCounts(projectIds, sources),
    // `idsKey` stands in for the array, which callers may rebuild per render;
    // the sources object is rebuilt per render, its three members are not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [idsKey, jobs, todos, mergeSettled],
  );
  // Every counted tool and both its numbers, not just today's one: a count
  // that is not in this key cannot invalidate the memo, so it would silently
  // never appear.
  const countsKey = [...counted]
    .map(([id, tools]) =>
      `${id}:${TOOL_IDS.map((tool) => `${tools[tool]?.active ?? 0}/${tools[tool]?.waiting ?? 0}`).join(',')}`)
    .join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => counted, [countsKey]);
}

/**
 * WHICH of a project's jobs are waiting on a merge decision — the pill's
 * number, itemised, for the list that has to point at them.
 *
 * The same identity discipline as {@link useProjectToolCounts}: the Set is
 * rebuilt on every store write and then re-memoised on the ids it holds, so
 * it keeps its reference until the ANSWER changes and a job heartbeat cannot
 * re-render a list through it.
 */
export function useJobsWaitingToMerge(
  projectId: string | null | undefined,
  /** See `ToolCountSources.mergeSettled` and {@link useProjectToolCounts}. */
  mergeSettled: ReadonlySet<string>,
): ReadonlySet<string> {
  const sources = useToolCountSources(mergeSettled);
  const { jobs, todos } = sources;
  const waiting = useMemo(
    () => (projectId ? selectJobsWaitingToMerge(projectId, sources) : new Set<string>()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, jobs, todos, mergeSettled],
  );
  const idsKey = [...waiting].sort().join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => waiting, [idsKey]);
}
