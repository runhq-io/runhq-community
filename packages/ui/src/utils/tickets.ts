/**
 * The Tickets tool's rules, shared by web and mobile: where a ticket stands,
 * whether an agent is on it, who filed it, and how a list of them is grouped.
 *
 * Three questions a person asks of the list, each answered by one function:
 *   - "Is an agent on it?"        → {@link ticketAgent}  (from the LIVE job)
 *   - "Where is it?"              → {@link ticketStage}  (status + live job)
 *   - "Who filed it?"             → {@link ticketSource} / {@link ticketCreatorKey}
 *
 * A ticket's `jobId` is never trusted on its own: a closed job can leave its id
 * on the ticket for good, so only a job the store holds as live counts (the
 * same rule as `jobTabs`).
 */
import type { Job, JobStatus, TicketCategory, Todo } from '@runhq/server-protocol';
import { deployedEnvId, isDeployedStatus, isTerminalStatus, isTodoAwaitingHuman } from '@runhq/server-protocol';

// ── Views ───────────────────────────────────────────────────────────────────

/** The list's tabs: what is still moving, what has finished, what was put away. */
export type TicketView = 'open' | 'closed' | 'archived';
export const TICKET_VIEWS: readonly TicketView[] = ['open', 'closed', 'archived'];

export function isTicketView(value: unknown): value is TicketView {
  return value === 'open' || value === 'closed' || value === 'archived';
}

/** Closed = shipped to an environment or cancelled; everything else not archived is open. */
export function ticketView(t: Pick<Todo, 'status' | 'isArchived'>): TicketView {
  if (t.isArchived) return 'archived';
  return isTerminalStatus(t.status) ? 'closed' : 'open';
}

// ── Agent ───────────────────────────────────────────────────────────────────

/**
 * Whether an agent is on the ticket, and what it is doing:
 *   - `none`      no live job
 *   - `working`   executing, or queued to
 *   - `needs_you` blocked on a person
 *   - `idle`      alive, its turn over, waiting for the next word
 */
export type TicketAgent = 'none' | 'working' | 'needs_you' | 'idle';
export const TICKET_AGENTS: readonly TicketAgent[] = ['needs_you', 'working', 'idle', 'none'];

/** The live job a ticket stands for, if any. Live = the store holds it, not completed/closing, not archived. */
export type LiveJobLookup = (jobId: string) => Pick<Job, 'status' | 'archivedAt'> | undefined;

export function isLiveJob(job: Pick<Job, 'status' | 'archivedAt'> | undefined): boolean {
  return !!job && job.status !== 'completed' && job.status !== 'closing' && job.archivedAt == null;
}

function agentOfJobStatus(status: JobStatus): TicketAgent {
  switch (status) {
    case 'working':
    case 'running':
    case 'queued':
      return 'working';
    case 'needs_help':
      return 'needs_you';
    case 'idle':
      return 'idle';
    default:
      return 'none';
  }
}

export function ticketAgent(t: Pick<Todo, 'jobId'>, jobOf: LiveJobLookup): TicketAgent {
  const job = t.jobId ? jobOf(t.jobId) : undefined;
  return isLiveJob(job) ? agentOfJobStatus(job!.status) : 'none';
}

// ── Stage ───────────────────────────────────────────────────────────────────

/**
 * Where the ticket is in its life, in order:
 *   - `waiting`   filed, no agent on it yet
 *   - `working`   an agent is on it (any live job)
 *   - `stalled`   marked in progress, but its job ended without finishing
 *   - `review`    finished on its branch, waiting for a merge decision
 *   - `done`      finished with nothing left to review (no branch)
 *   - `merged`    landed, not deployed yet
 *   - `deployed`  live on an environment ({@link TicketStageInfo.envId})
 *   - `cancelled`
 */
export type TicketStage =
  | 'waiting' | 'working' | 'stalled' | 'review' | 'done' | 'merged' | 'deployed' | 'cancelled';
export const TICKET_STAGES: readonly TicketStage[] = [
  'waiting', 'working', 'stalled', 'review', 'done', 'merged', 'deployed', 'cancelled',
];

export interface TicketStageInfo {
  stage: TicketStage;
  /** For `deployed`: the environment id from `deployed:<env>`; null for the legacy bare `deployed`. */
  envId: string | null;
}

export function ticketStage(
  t: Pick<Todo, 'status' | 'isArchived' | 'gitBranch' | 'jobId'>,
  jobOf: LiveJobLookup,
): TicketStageInfo {
  const s = t.status;
  if (s === 'cancelled') return { stage: 'cancelled', envId: null };
  if (isDeployedStatus(s) || s === 'deployed') return { stage: 'deployed', envId: deployedEnvId(s) ?? null };
  if (s === 'merged') return { stage: 'merged', envId: null };
  if (s === 'done' || s === 'reviewed') {
    // Archived rows still tell where they got to: the review rule itself
    // excludes them, so ask it of the row as if it were not archived.
    return { stage: isTodoAwaitingHuman({ ...t, isArchived: false }) ? 'review' : 'done', envId: null };
  }
  if (ticketAgent(t, jobOf) !== 'none') return { stage: 'working', envId: null };
  return { stage: s === 'in_progress' ? 'stalled' : 'waiting', envId: null };
}

// ── Who filed it ────────────────────────────────────────────────────────────

/**
 * Where a ticket came from:
 *   - `staff`      a member of the workspace wrote it
 *   - `public`     a visitor filed it through the widget
 *   - `automation` a tool filed it (Errors, Evolve, an SDK call) or an agent/system did
 */
export type TicketSource = 'staff' | 'public' | 'automation';
export const TICKET_SOURCES: readonly TicketSource[] = ['staff', 'public', 'automation'];

type SourceFacts = Pick<Todo, 'sourceType' | 'createdByType' | 'origin'>;

export function ticketSource(t: SourceFacts): TicketSource {
  if (t.sourceType === 'widget' || t.createdByType === 'external') return 'public';
  if (
    t.origin != null
    || t.sourceType === 'evolve' || t.sourceType === 'errors'
    || t.createdByType === 'system' || t.createdByType === 'agent'
  ) return 'automation';
  return 'staff';
}

/**
 * The "Created by" key: one per person, and one bucket each for whatever has
 * no person behind it.
 *   - `member:<id>`  a staff member (workspace account id)
 *   - `app:<id>`     a person who filed through the widget (widget user id)
 *   - `public`       a public ticket with no reporter on record
 *   - `automation`   a tool, an agent or the system
 *
 * The id spaces are never mixed: one human can be both a member and a widget
 * user, under two unrelated ids, so each type keeps its own prefix.
 */
export type TicketCreatorKey = `member:${string}` | `app:${string}` | 'public' | 'automation' | 'unknown';

export function ticketCreatorKey(t: SourceFacts & Pick<Todo, 'createdBy'>): TicketCreatorKey {
  const source = ticketSource(t);
  if (source === 'automation') return 'automation';
  if (source === 'public') return t.createdByType === 'external' && t.createdBy ? `app:${t.createdBy}` : 'public';
  return t.createdBy ? `member:${t.createdBy}` : 'unknown';
}

export function creatorMemberId(key: string): string | null {
  return key.startsWith('member:') ? key.slice('member:'.length) : null;
}

/** The widget user behind an `app:` creator key, else null. */
export function creatorAppUserId(key: string): string | null {
  return key.startsWith('app:') ? key.slice('app:'.length) : null;
}

/**
 * Where a creator key sits in a "Created by" list: the viewer, colleagues,
 * widget reporters, then the buckets. Ties are broken by name.
 */
export function creatorRank(key: string, viewerId?: string | null): number {
  if (viewerId && key === `member:${viewerId}`) return 0;
  if (key.startsWith('member:')) return 1;
  if (key.startsWith('app:')) return 2;
  if (key === 'public') return 3;
  if (key === 'automation') return 4;
  return 5;
}

/**
 * Whether a ticket falls under a "Created by" choice. `public` is the whole
 * widget: every reporter's tickets, not only the ones with no reporter.
 */
export function matchesCreator(t: SourceFacts & Pick<Todo, 'createdBy'>, creator: string): boolean {
  if (creator === 'public') return ticketSource(t) === 'public';
  return ticketCreatorKey(t) === creator;
}

// ── Filtering ───────────────────────────────────────────────────────────────

export interface TicketFilter {
  /** A {@link TicketCreatorKey}, or null for anyone. */
  creator: string | null;
  /** Has an agent / has none, or null for either. */
  agent: 'assigned' | 'unassigned' | null;
  /** A todo channel id, or null for every channel. */
  channelId: string | null;
  /** A widget ticket's category, or null for any (and for none). */
  category: TicketCategory | null;
}

export const EMPTY_TICKET_FILTER: TicketFilter = Object.freeze({ creator: null, agent: null, channelId: null, category: null });

export function isTicketFilterEmpty(f: TicketFilter): boolean {
  return f.creator == null && f.agent == null && f.channelId == null && f.category == null;
}

type FilterFacts = SourceFacts & Pick<Todo, 'createdBy' | 'jobId' | 'channelId' | 'category'>;

export function matchesTicketFilter(t: FilterFacts, f: TicketFilter, jobOf: LiveJobLookup): boolean {
  if (f.channelId && t.channelId !== f.channelId) return false;
  if (f.creator && !matchesCreator(t, f.creator)) return false;
  if (f.category && t.category !== f.category) return false;
  if (f.agent) {
    const assigned = ticketAgent(t, jobOf) !== 'none';
    if ((f.agent === 'assigned') !== assigned) return false;
  }
  return true;
}

// ── Grouping ────────────────────────────────────────────────────────────────

export type TicketGroupBy = 'stage' | 'agent' | 'creator' | 'channel' | 'none';
export const TICKET_GROUP_BYS: readonly TicketGroupBy[] = ['stage', 'agent', 'creator', 'channel', 'none'];

export function isTicketGroupBy(value: unknown): value is TicketGroupBy {
  return typeof value === 'string' && (TICKET_GROUP_BYS as readonly string[]).includes(value);
}

export interface TicketGroup<T> {
  /**
   * Stable key: `stage:<stage>` (`stage:deployed:<env>` per environment),
   * `agent:<state>`, a {@link TicketCreatorKey}, `channel:<id>`, or `all`.
   */
  key: string;
  items: T[];
}

export interface TicketGroupContext {
  jobOf: LiveJobLookup;
  /**
   * Deploy environments in the project's order, so "On staging" sits before
   * "In production". Unknown env ids sort after them.
   */
  environmentIds?: readonly string[];
  /** The viewer: their own tickets head the creator grouping. */
  viewerId?: string | null;
  /** Creator display names, for ordering colleagues alphabetically. */
  creatorName?: (key: string) => string;
  /** Channel order, for the channel grouping. */
  channelIds?: readonly string[];
}

type GroupFacts = FilterFacts & Pick<Todo, 'status' | 'isArchived' | 'gitBranch'>;

function stageKey(t: GroupFacts, jobOf: LiveJobLookup): string {
  const { stage, envId } = ticketStage(t, jobOf);
  return stage === 'deployed' ? `stage:deployed:${envId ?? ''}` : `stage:${stage}`;
}

function stageOrder(key: string, envIds: readonly string[]): number {
  const parts = key.split(':');
  const base = TICKET_STAGES.indexOf(parts[1] as TicketStage) * 1000;
  if (parts[1] !== 'deployed') return base;
  const i = envIds.indexOf(parts.slice(2).join(':'));
  return base + (i === -1 ? 999 : i);
}

/**
 * Split an already-sorted list into ordered groups, keeping each group in the
 * list's order. Empty groups are never returned.
 */
export function groupTickets<T extends GroupFacts>(
  tickets: readonly T[],
  by: TicketGroupBy,
  ctx: TicketGroupContext,
): Array<TicketGroup<T>> {
  if (by === 'none') return tickets.length ? [{ key: 'all', items: [...tickets] }] : [];

  const keyOf = (t: T): string => {
    switch (by) {
      case 'stage': return stageKey(t, ctx.jobOf);
      case 'agent': return `agent:${ticketAgent(t, ctx.jobOf)}`;
      case 'creator': return ticketCreatorKey(t);
      case 'channel': return `channel:${t.channelId}`;
    }
  };

  const groups = new Map<string, T[]>();
  for (const t of tickets) {
    const k = keyOf(t);
    const list = groups.get(k);
    if (list) list.push(t); else groups.set(k, [t]);
  }

  const envIds = ctx.environmentIds ?? [];
  const channelIds = ctx.channelIds ?? [];
  const name = ctx.creatorName ?? ((k: string) => k);

  const keys = [...groups.keys()];
  keys.sort((a, b) => {
    switch (by) {
      case 'stage':
        return stageOrder(a, envIds) - stageOrder(b, envIds);
      case 'agent':
        return TICKET_AGENTS.indexOf(a.slice(6) as TicketAgent) - TICKET_AGENTS.indexOf(b.slice(6) as TicketAgent);
      case 'creator':
        return creatorRank(a, ctx.viewerId) - creatorRank(b, ctx.viewerId) || name(a).localeCompare(name(b));
      case 'channel': {
        const ia = channelIds.indexOf(a.slice(8));
        const ib = channelIds.indexOf(b.slice(8));
        return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
      }
    }
  });
  return keys.map((key) => ({ key, items: groups.get(key)! }));
}
