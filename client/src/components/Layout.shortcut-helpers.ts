import type { Channel, Job, Project } from '@runhq/server-protocol';
import { groupJobsByOwner } from '@runhq/ui';

/**
 * Build the ordered list of job IDs for a SINGLE project, matching the visual
 * order of the navbar Jobs tab sidebar (`navbar/JobsSidebar`): jobs sorted by
 * sortOrder then newest-first createdAt (as `useJobsByProject` does), then
 * regrouped by owner via `groupJobsByOwner` (current user first, other owners
 * alphabetically, System last).
 *
 * The `Alt+Up/Down` shortcut cycles through THIS list on BOTH form
 * factors, so the job selection mirrors exactly what the user sees in the Jobs
 * tab. It replaced a second, cross-project channel+job list built for the old
 * mobile drawer, which cleared `selectedProjectId` and navigated by
 * channel/currentPage — neither of which the shell routes on, so it stranded
 * the page on a loader.
 *
 * Archived jobs are left out, as the sidebar leaves them out
 * (`useJobsByProject`): the store holds them once the sidebar's Archived
 * section, a search, or a deep link has fetched them, and cycling over the raw
 * map walked straight into them — each one then drawn into the list as the
 * selected archived row. The one exception is the same one the sidebar makes:
 * the SELECTED job stays in place even when archived, so a press from it moves
 * to its on-screen neighbour rather than restarting at the top.
 */
export function buildProjectJobNavOrder(args: {
  projectId: string;
  jobs: Map<string, Job>;
  selectedJobId: string | null;
  currentUserId: string | null;
  resolveName: (userId: string) => string | null | undefined;
}): string[] {
  const projectJobs = Array.from(args.jobs.values())
    .filter((j) => j.projectId === args.projectId
      && (j.archivedAt == null || j.id === args.selectedJobId))
    .sort((a, b) => a.sortOrder - b.sortOrder || b.createdAt - a.createdAt);

  const groups = groupJobsByOwner(projectJobs, {
    currentUserId: args.currentUserId,
    resolveName: args.resolveName,
  });
  return groups.flatMap((group) => group.jobs.map((job) => job.id));
}

/**
 * Resolve which project the Ctrl+Shift+K shortcut should target, given the
 * current selection state. Priority order:
 *
 *   1. Explicit project selection
 *   2. Currently-viewed channel's project
 *   3. Currently-viewed job's project (session views clear channel/project
 *      and only set selectedJobId)
 *
 * Returns null when no project context is available. The caller MUST treat
 * null as "do nothing" — the previous implementation fell through to "pick
 * any todo channel" using Map iteration order, which silently dumped tasks
 * into whichever project's todo channel happened to be inserted first.
 */
export function resolveProjectIdForShortcut(args: {
  selectedProjectId: string | null;
  selectedChannelId: string | null;
  selectedJobId: string | null;
  channels: Map<string, Channel>;
  getJob: (jobId: string) => Job | undefined;
}): string | null {
  if (args.selectedProjectId) return args.selectedProjectId;

  if (args.selectedChannelId) {
    const ch = args.channels.get(args.selectedChannelId);
    const fromChannel = ch?.projectId || ch?.categoryId;
    if (fromChannel) return fromChannel;
  }

  if (args.selectedJobId) {
    const job = args.getJob(args.selectedJobId);
    if (job?.projectId) return job.projectId;
  }

  return null;
}

/** A modifier-gated keyboard event, narrowed to the fields the resolvers read. */
export interface ShortcutKeyEvent {
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  key: string;
}

/**
 * Decide whether a keydown is the job-cycling shortcut: Alt+Up / Alt+Down
 * (Option on a Mac) steps to the previous / next job in the Jobs list.
 *
 * Alt rather than Ctrl+Shift because Ctrl+Shift+arrows is text selection on
 * Windows and Linux; Alt+Up/Down does nothing in a text field there, and is
 * the navigation chord people already know (Slack, VS Code). Returns the step,
 * or null when the event isn't this shortcut — and the caller MUST then leave
 * the event alone.
 */
export function resolveJobCycleShortcut(event: ShortcutKeyEvent): -1 | 1 | null {
  if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return null;
  if (event.key === 'ArrowUp') return -1;
  if (event.key === 'ArrowDown') return 1;
  return null;
}

/**
 * Decide whether a keydown is the archive-job shortcut: Cmd+Delete on a Mac
 * (the Mac "delete" key reports `Backspace`; the forward-delete key reports
 * `Delete`), Ctrl+Delete / Ctrl+Backspace elsewhere — the "delete this item"
 * chord people know from Finder, Gmail and Slack.
 *
 * Only the platform's primary modifier counts: on a Mac Ctrl+Backspace is a
 * terminal/Emacs editing key, and elsewhere the Windows/Super key is the OS's.
 * The same chord deletes a word (or to line start) while typing, so the caller
 * MUST NOT act on it when the key is aimed at a text field or a terminal.
 */
export function isArchiveJobShortcut(event: ShortcutKeyEvent, isMac: boolean): boolean {
  if (event.shiftKey || event.altKey) return false;
  const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary) return false;
  return event.key === 'Backspace' || event.key === 'Delete';
}

/** The selected job's live Run gate (from `workflowRunControlStore`). */
export interface JobRunGateLite {
  triggerNodeId?: string;
  disabledReason?: string;
  busy: boolean;
}

/** The selected job's live Merge gate (from `jobMergeControlStore`). */
export interface JobMergeGateLite {
  canMerge: boolean;
  busy: boolean;
}

/** The action a job-scoped shortcut press resolves to, or null for "no-op". */
export type JobShortcutAction = { type: 'run' | 'merge'; jobId: string };

/**
 * Decide whether a keydown is the Ctrl+Shift+R (run) or Ctrl+Shift+M (merge)
 * job shortcut, and whether the selected job can actually service it right now.
 *
 * Returns the action to dispatch, or null when the event isn't one of these
 * shortcuts OR the job isn't runnable/mergeable — in which case the caller MUST
 * leave the event alone (no `preventDefault`), so the browser's native
 * Ctrl+Shift+R reload still works when there's nothing to run. The runnable /
 * mergeable checks mirror exactly the conditions under which the chat-header Run
 * button and the job-header Merge button are enabled, so the keyboard path can
 * never fire a run/merge the button itself wouldn't offer.
 */
export function resolveJobActionShortcut(args: {
  event: ShortcutKeyEvent;
  selectedJobId: string | null;
  runGate: JobRunGateLite | undefined;
  mergeGate: JobMergeGateLite | undefined;
}): JobShortcutAction | null {
  const { event } = args;
  if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return null;

  const key = event.key.toLowerCase();
  if (key !== 'r' && key !== 'm') return null;
  if (!args.selectedJobId) return null;

  if (key === 'r') {
    const gate = args.runGate;
    if (!gate?.triggerNodeId || gate.disabledReason || gate.busy) return null;
    return { type: 'run', jobId: args.selectedJobId };
  }

  const gate = args.mergeGate;
  if (!gate?.canMerge || gate.busy) return null;
  return { type: 'merge', jobId: args.selectedJobId };
}

/**
 * Find the todo channel that belongs to the given project. Matches both the
 * canonical `projectId` field and the deprecated `categoryId` field for
 * backwards compatibility with channels created before the rename.
 */
export function findTodoChannelForProject(
  channels: Map<string, Channel>,
  projectId: string,
): string | null {
  for (const [id, ch] of channels) {
    const isTodo =
      ch.type === 'todo' ||
      ((!ch.type || ch.type === 'chat') && ch.name === 'todo');
    if (!isTodo) continue;
    if (ch.projectId === projectId || ch.categoryId === projectId) return id;
  }
  return null;
}

/** What a Ctrl+Shift+L press resolves to, or null for "not this shortcut". */
export type ChatDockShortcutAction = 'engage' | 'close';

/**
 * Decide what Ctrl+Shift+L — the chat agent shortcut — does right now.
 *
 * It is an ENGAGE key, not a toggle: its job is to get the user talking to the
 * agent, so it shows the sidebar and puts the cursor in its composer, and when
 * the sidebar is already shown but the cursor is somewhere else (a terminal, an
 * editor, a job pane) it only moves the cursor — closing there would punish the
 * very press that meant "let me type".
 *
 * Only once the cursor is ALREADY inside the sidebar does the same key close it
 * again, so a keyboard user is never trapped in the chat: press to talk, press
 * to leave. The caller restores focus to where it was on `close`.
 *
 * Returns null for any other key combination, and the caller MUST then leave the
 * event alone — no `preventDefault`.
 */
export function resolveChatDockShortcut(args: {
  event: ShortcutKeyEvent;
  /** Is the chat sidebar shown? (`chatDockStore.open`) */
  dockOpen: boolean;
  /** Does the focused element live inside the chat sidebar? */
  focusInDock: boolean;
}): ChatDockShortcutAction | null {
  const { event } = args;
  if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return null;
  if (event.key.toLowerCase() !== 'l') return null;

  return args.dockOpen && args.focusInDock ? 'close' : 'engage';
}
