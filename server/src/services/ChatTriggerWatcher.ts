/**
 * Triggers, off the bus the workspace already broadcasts from.
 *
 * The watcher is a translation layer and nothing more: it turns the server's
 * own events into `ChatTriggerFact`s, asks the protocol's pure
 * `chatTriggerMatches` which armed triggers those facts fire, and hands each
 * one to the runner. No new emitters, no polling, and no matching rule of its
 * own — the rule a trigger encodes lives in the protocol so both sides of the
 * wire mean the same thing by it.
 *
 * ## Transitions, not states
 *
 * A bus event says what a row IS, not what changed. `job:change` is emitted
 * on every write to a job row, so a job that finished at 10:00 keeps
 * announcing `completed` every time anything else about it is touched. A
 * trigger must fire on the MOMENT, so the watcher keeps a small last-known
 * status map keyed by subject and drops an event whose status it has already
 * seen. The map is seeded lazily — the first sighting of a subject IS a
 * transition, because a trigger armed before it is what put us here.
 *
 * ## Why `pr-merge:change` is not subscribed
 *
 * `PrMergeChangePayload` carries only `inFlight` — who is merging right now —
 * and `inFlight: null` means the attempt ENDED, either outcome. Firing
 * `pr.merged` from it would fire on failed merges too. The merged fact is
 * `pr:linked` with `state: 'merged'`, which both the Merge button
 * (`mergeExecutor`) and the GitHub webhook (`internal-pr-linked`) emit, and
 * which is deduped here because a UI merge produces both.
 */

import {
  JOB_TERMINAL_STATUSES,
  chatTriggerMatches,
  type ChatAutomation,
  type ChatTriggerEvent,
  type ChatTriggerFact,
  type DeployRecord,
  type Job,
  type PrLinkedPayload,
  type Todo,
} from '@runhq/server-protocol';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { ChatAutomationService } from './ChatAutomationService.js';
import type { ChatAutomationRunner } from './ChatAutomationRunner.js';
import { jobText, taskText } from '../assistant/outsiderText.js';

/**
 * How many subjects the transition map remembers. A workspace's live job and
 * task set is far smaller than this; the cap exists so a server that runs for
 * months cannot grow the map without bound. Eviction is least-recently-seen
 * (the Map's insertion order, refreshed on every sighting), so the entries
 * that go are the ones whose next event is least likely.
 */
const MAX_TRACKED_SUBJECTS = 4000;

export interface ChatTriggerWatcherDeps {
  bus: ServerEventBus;
  serverId: string;
  automations: Pick<ChatAutomationService, 'armedTriggers'>;
  runner: Pick<ChatAutomationRunner, 'fire'>;
  /**
   * A chat channel's project, for a todo row that carries no `projectId` of
   * its own. Optional: without it such a todo simply has no project in its
   * fact, and only task-scoped triggers can match it.
   */
  projectOfChannel?: (channelId: string) => string | null;
  log?: (message: string, err?: unknown) => void;
}

export class ChatTriggerWatcher {
  /** subject key → the status it was last seen in. */
  private readonly lastSeen = new Map<string, string>();
  private started = false;
  private readonly log: (message: string, err?: unknown) => void;

  private readonly onJobChange = (job: Job, action: 'created' | 'updated' | 'closed' | 'deleted'): void => {
    if (action === 'deleted') {
      this.lastSeen.delete(`job:${job.id}`);
      return;
    }
    if (!this.isTransition(`job:${job.id}`, job.status)) return;

    // R94: the turn reads facts; the name is data (by id alone for a job a
    // visitor's ticket drives), and the chat shows people the name.
    const label = jobLabel(job);
    const jobName = jobText(job, true).name;
    const jobData = jobName ? { untrustedData: { jobName } } : {};
    // Read against the PROTOCOL's terminal vocabulary, not the narrower
    // `JobStatus` union: `JOB_TERMINAL_STATUSES` names `failed` and `closed`,
    // which this workspace's `JobStatus` does not have today (a job that ends
    // badly still lands on `completed`, with the reason in `job.error`). The
    // widening keeps the watcher correct for whichever vocabulary the row
    // actually carries instead of silently narrowing the contract.
    const status: string = job.status;
    if ((JOB_TERMINAL_STATUSES as readonly string[]).includes(status)) {
      const failed = status === 'failed';
      this.dispatch({
        event: 'job.finished',
        jobId: job.id,
        taskId: job.todoId ?? undefined,
        projectId: job.projectId ?? null,
        status: job.status,
        failed,
        summary: `job ${job.id} finished: ${job.status}`,
        humanSummary: `${job.id} ${label} finished: ${job.status}`,
        ...jobData,
      });
      return;
    }
    if (job.status === 'needs_help') {
      this.dispatch({
        event: 'job.needs_help',
        jobId: job.id,
        taskId: job.todoId ?? undefined,
        projectId: job.projectId ?? null,
        status: job.status,
        summary: `job ${job.id} needs help`,
        humanSummary: `${job.id} ${label} needs help`,
        ...jobData,
      });
    }
  };

  private readonly onTodoChange = (
    todo: Todo,
    action: 'created' | 'updated' | 'deleted' | 'upvoted',
    meta?: { fromSync?: boolean; oldStatus?: string },
  ): void => {
    if (action === 'deleted') {
      this.lastSeen.delete(`task:${todo.id}`);
      return;
    }
    // A task that has just been created has not REACHED a status, it started
    // in one — and nothing could have armed a trigger on an id that did not
    // exist yet. Seed the map so its first real move is a transition.
    if (action === 'created') {
      this.lastSeen.set(`task:${todo.id}`, todo.status);
      return;
    }

    // The emitter knows what it changed from; trust it over the map, and fall
    // back to the map when it says nothing (an 'upvoted' write, a legacy
    // caller).
    const previous = meta?.oldStatus;
    if (previous !== undefined && previous === todo.status) {
      this.lastSeen.set(`task:${todo.id}`, todo.status);
      return;
    }
    const changed = this.isTransition(`task:${todo.id}`, todo.status);
    if (previous === undefined && !changed) return;

    const taskTitle = taskText(todo, true).title;
    this.dispatch({
      event: 'task.status',
      taskId: todo.id,
      jobId: todo.jobId ?? undefined,
      projectId: this.projectOfTodo(todo),
      status: todo.status,
      previousStatus: previous,
      summary: `task ${todo.id} reached ${todo.status}`,
      humanSummary: `task ${todo.id} ${quoted(todo.title)} reached ${todo.status}`,
      // A visitor's ticket: the public board's title or nothing (R87, R94).
      ...(taskTitle ? { untrustedData: { taskTitle } } : {}),
    });
  };

  private readonly onPrLinked = (payload: PrLinkedPayload): void => {
    if (payload.state !== 'merged') {
      // Remember the state so a later `merged` for the same PR is a
      // transition, and so a re-announced `open` is not.
      this.lastSeen.set(prKey(payload.projectId, payload.number), payload.state);
      return;
    }
    if (!this.isTransition(prKey(payload.projectId, payload.number), 'merged')) return;
    this.dispatch({
      event: 'pr.merged',
      projectId: payload.projectId ?? null,
      prNumber: payload.number,
      jobId: payload.jobId ?? undefined,
      taskId: payload.todoId ?? undefined,
      status: 'merged',
      failed: false,
      summary: `PR #${payload.number} merged`,
    });
  };

  private readonly onDeployUpdate = (payload: { projectId: string; record: DeployRecord }): void => {
    const record = payload.record;
    const outcome = record.outcome;
    // `running` is not a finish, and `cancelled` never ran — a deploy that was
    // called off is not a deploy that finished.
    if (outcome !== 'success' && outcome !== 'failure') {
      this.lastSeen.set(`deploy:${record.id}`, outcome);
      return;
    }
    if (!this.isTransition(`deploy:${record.id}`, outcome)) return;
    const failed = outcome === 'failure';
    this.dispatch({
      event: 'deploy.finished',
      projectId: payload.projectId ?? record.projectId ?? null,
      environmentId: record.environmentId,
      status: outcome,
      failed,
      summary: `Deploy to ${record.environmentName || record.environmentId} ${failed ? 'failed' : 'succeeded'}`,
    });
  };

  constructor(private readonly deps: ChatTriggerWatcherDeps) {
    this.log = deps.log ?? ((message, err) => console.error(`[ChatTriggers] ${message}`, err ?? ''));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.deps.bus.on('job:change', this.onJobChange);
    this.deps.bus.on('todo:change', this.onTodoChange);
    this.deps.bus.on('pr:linked', this.onPrLinked);
    this.deps.bus.on('deploy:update', this.onDeployUpdate);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.deps.bus.off('job:change', this.onJobChange);
    this.deps.bus.off('todo:change', this.onTodoChange);
    this.deps.bus.off('pr:linked', this.onPrLinked);
    this.deps.bus.off('deploy:update', this.onDeployUpdate);
  }

  /**
   * The armed triggers this fact fires, dispatched fire-and-forget. One
   * automation that throws must not stop the ones after it, and a bus
   * listener must not await a five-minute turn.
   *
   * Exported behaviour: the tests drive this directly to assert matching
   * without a bus.
   */
  dispatch(fact: ChatTriggerFact): ChatAutomation[] {
    let armed: ChatAutomation[];
    try {
      armed = this.deps.automations.armedTriggers(this.deps.serverId, fact.event as ChatTriggerEvent);
    } catch (err) {
      this.log(`could not read armed triggers for ${fact.event}`, err);
      return [];
    }

    const matched = armed.filter((a) => a.trigger && chatTriggerMatches(a.trigger, fact));
    for (const automation of matched) {
      void this.deps.runner
        .fire(automation.id, fact)
        .catch((err) => this.log(`automation ${automation.id} failed to fire`, err));
    }
    return matched;
  }

  /**
   * Has this subject's status actually changed? Records the new one either
   * way, and refreshes the entry's recency so eviction drops the coldest
   * subject rather than the oldest-created one.
   */
  private isTransition(key: string, status: string): boolean {
    const previous = this.lastSeen.get(key);
    this.lastSeen.delete(key);
    this.lastSeen.set(key, status);
    if (this.lastSeen.size > MAX_TRACKED_SUBJECTS) {
      const coldest = this.lastSeen.keys().next();
      if (!coldest.done) this.lastSeen.delete(coldest.value);
    }
    return previous !== status;
  }

  private projectOfTodo(todo: Todo): string | null {
    if (todo.projectId) return todo.projectId;
    if (!todo.channelId || !this.deps.projectOfChannel) return null;
    try {
      return this.deps.projectOfChannel(todo.channelId) ?? null;
    } catch (err) {
      this.log(`could not resolve the project of channel ${todo.channelId}`, err);
      return null;
    }
  }
}

function prKey(projectId: string, prNumber: number): string {
  return `pr:${projectId}#${prNumber}`;
}

/** `job_abc "Fix login"` — the id a person can paste, then the name they recognise. */
function jobLabel(job: Job): string {
  const name = job.name?.trim() || job.objective?.trim() || '';
  return name ? quoted(name) : '(unnamed)';
}

function quoted(text: string): string {
  const trimmed = text.trim();
  return trimmed ? `"${trimmed}"` : '""';
}
