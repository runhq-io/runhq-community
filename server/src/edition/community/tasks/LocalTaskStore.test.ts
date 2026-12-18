/**
 * LocalTaskStore beyond the shared contract: the cloud's side effects and
 * rules reproduced on one box (notifications from updates and deploys, the
 * ready-for-review mark, pull-request actions, deploy/audit monotonicity,
 * whole-scope search, the Members report's periods) and Community's own rules
 * (attachments stay on this disk; only members vote).
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationWire } from '@runhq/server-protocol';
import { setBeOutboundPrivacy } from '../../../services/beOutboundPrivacy.js';
import { LocalNotificationSink } from './LocalNotificationSink.js';
import { LocalTaskStore, deployNotificationTitle } from './LocalTaskStore.js';
import { NO_PULL_REQUEST_OPENER_REASON, type PullRequestOpenRequest, type TaskPullRequests } from './pullRequests.js';
import { NotAMemberError, TaskStoreConflictError, TaskStoreNotFoundError, TaskStoreValidationError } from './errors.js';
import { periodKey } from './activityReports.js';

const ADA = 'user-ada';
const BEA = 'user-bea';
const CY = 'user-cy';

let sqlite: Database.Database;
let clock: number;
let sink: LocalNotificationSink;
let store: LocalTaskStore;
let emitted: NotificationWire[];
let memberIds: string[];

function build(opener: TaskPullRequests | null = null): void {
  const server = { serverId: 'srv-1', serverName: () => 'Studio' };
  const members = { isMember: (id: string) => memberIds.includes(id), memberIds: () => [...memberIds] };
  sink = new LocalNotificationSink({ sqlite, server, members, now: () => clock, projectName: (id) => (id === 'proj-a' ? 'Website' : null) });
  sink.onNotificationEmitted((n) => emitted.push(n));
  store = new LocalTaskStore({ sqlite, server, members, notifications: sink, pullRequests: opener, now: () => clock });
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  clock = Date.parse('2026-12-01T09:00:00.000Z');
  emitted = [];
  memberIds = [ADA, BEA, CY];
  build();
});
afterEach(() => {
  setBeOutboundPrivacy(null);
  sqlite.close();
});

const create = (over: Record<string, unknown> = {}) => store.createTask({
  workspaceProjectId: 'proj-a', workspaceChannelId: 'chan-a', title: 'Fix the login redirect',
  createdByType: 'member', createdById: ADA, createdByName: 'Ada', ...over,
});

describe('task notifications from updates (cloud: taskNotificationToEmit + emitTaskNotification)', () => {
  it('done → "need_help" to the creator, deep-linked to the job, subject = the job’s name', async () => {
    const task = await create();
    store.setJobResolver(() => 'job-1', () => '  Fix redirect  ', () => null);
    await store.updateTask(task.id, { status: 'done', workspaceProjectName: 'ignored-for-known-project' });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      user_id: ADA, server_id: 'srv-1', server_name: 'Studio', project_id: 'proj-a', project_name: 'Website',
      task_id: task.id, task_title: 'Fix redirect', channel_id: 'chan-a', job_id: 'job-1', event_type: 'need_help', read_at: null,
    });
  });

  it('merged → "completed"; the same status again says nothing', async () => {
    const task = await create();
    await store.updateTask(task.id, { status: 'merged' });
    await store.updateTask(task.id, { status: 'merged' });
    expect(emitted.map((n) => n.event_type)).toEqual(['completed']);
  });

  it('never tells the person who acted, and tells the job’s owner too', async () => {
    const task = await create();
    store.setJobResolver(() => 'job-1', () => null, () => BEA);
    await store.updateTask(task.id, { status: 'done', actingUserId: ADA });
    expect(emitted.map((n) => n.user_id)).toEqual([BEA]);
    expect(emitted[0].task_title).toBe('Fix the login redirect');
  });

  it('the last person to work with the task replaces its creator as the one told — under either field name', async () => {
    const a = await create();
    await store.updateTask(a.id, { title: 'Edited', last_interactor_user_id: CY, actingUserId: CY });
    await store.updateTask(a.id, { status: 'done' });
    const b = await create();
    await store.updateTask(b.id, { lastInteractorUserId: BEA });
    await store.updateTask(b.id, { status: 'reviewed' });
    expect(emitted.map((n) => [n.task_id, n.user_id])).toEqual([[a.id, CY], [b.id, BEA]]);
  });

  it('tells only members of this server', async () => {
    const task = await create({ createdById: 'someone-else' });
    await store.updateTask(task.id, { status: 'done' });
    expect(emitted).toEqual([]);
  });

  it('holds "Ready for review" back while auto-merge owns the PR; announces it once per round when handed back', async () => {
    const task = await create();
    store.setJobResolver(() => 'job-1');
    store.setAutoMergingResolver((jobId) => jobId === 'job-1');
    await store.updateTask(task.id, { status: 'done', readyForReview: true, readyForReviewBranch: 'ticket-1' });
    expect(emitted).toEqual([]);
    await store.announceReadyForReview(task.id, 'Website');
    await store.announceReadyForReview(task.id, 'Website');
    expect(emitted.map((n) => n.event_type)).toEqual(['need_help']);
    // A new round (a fresh ready signal) is announced again.
    clock += 60_000;
    await store.updateTask(task.id, { status: 'done', readyForReview: true, readyForReviewBranch: 'ticket-1' });
    await store.announceReadyForReview(task.id, 'Website');
    expect(emitted).toHaveLength(2);
    // Merged: auto-merge's "Completed" is the news, and it is not held back.
    await store.updateTask(task.id, { status: 'merged' });
    expect(emitted.map((n) => n.event_type)).toEqual(['need_help', 'need_help', 'completed']);
  });

  it('a private browser job’s name is never a notification subject', async () => {
    setBeOutboundPrivacy({ privateJobOf: (id) => (id === 'job-private' ? 'job-private' : null), holderOfJob: () => ADA });
    const task = await create();
    store.setJobResolver(() => 'job-private', () => 'what the member asked their browser', () => null);
    await store.updateTask(task.id, { status: 'done' });
    expect(emitted[0].task_title).toBe('Fix the login redirect');
  });

  it('a notification failure never undoes the update', async () => {
    const task = await create();
    vi.spyOn(sink, 'record').mockImplementation(() => { throw new Error('disk full'); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(store.updateTask(task.id, { status: 'done' })).resolves.toMatchObject({ status: 'done' });
    expect((await store.getTask(task.id))?.status).toBe('done');
    errors.mockRestore();
  });
});

describe('the ready-for-review mark and the rejection stamp', () => {
  const mark = (id: string) => sqlite.prepare('SELECT ready_for_review_at AS at, ready_for_review_branch AS branch FROM local_tasks WHERE id = ?').get(id) as { at: number | null; branch: string | null };

  it('is stamped by an explicit signal for its branch, and retracted below done', async () => {
    const task = await create();
    const ready = await store.updateTask(task.id, { status: 'done', readyForReview: true, readyForReviewBranch: ' ticket-1 ' });
    expect(mark(task.id)).toEqual({ at: clock, branch: 'ticket-1' });
    expect(ready.readyForReviewAt).toBe(new Date(clock).toISOString());
    await store.updateTask(task.id, { status: 'merged' });
    expect(mark(task.id).at).toBe(clock);
    await store.updateTask(task.id, { status: 'in_progress' });
    expect(mark(task.id)).toEqual({ at: null, branch: null });
  });

  it('a signal naming no branch (null) marks nothing; an older caller (no field) marks ticket-wide', async () => {
    const a = await create();
    await store.updateTask(a.id, { status: 'done', readyForReview: true, readyForReviewBranch: null });
    expect(mark(a.id).at).toBeNull();
    const b = await create();
    await store.updateTask(b.id, { status: 'done', readyForReview: true });
    expect(mark(b.id)).toEqual({ at: clock, branch: null });
  });

  it('stamps rejected_at only for a real rejection, and clears it on reopen', async () => {
    const rejectedAt = (id: string) => (sqlite.prepare('SELECT rejected_at AS r FROM local_tasks WHERE id = ?').get(id) as { r: number | null }).r;
    const task = await create();
    await store.updateTask(task.id, { status: 'cancelled' });
    expect(rejectedAt(task.id)).toBeNull();
    await store.updateTask(task.id, { status: 'pending' });
    await store.updateTask(task.id, { status: 'cancelled', rejected: true });
    expect(rejectedAt(task.id)).toBe(clock);
    await store.updateTask(task.id, { status: 'pending' });
    expect(rejectedAt(task.id)).toBeNull();
  });
});

describe('pull requests (cloud: decideReadyPrAction → openPullRequestForReadyTask)', () => {
  it('without GitHub: an update implies nothing (null), an explicit request is skipped with the reason', async () => {
    const task = await create();
    const seen: unknown[] = [];
    await store.updateTask(task.id, { status: 'done', readyForReview: true }, { onPrResult: (r) => seen.push(r) });
    expect(seen).toEqual([null]);
    expect(await store.requestPullRequest(task.id)).toEqual({ status: 'skipped', reason: NO_PULL_REQUEST_OPENER_REASON });
    await expect(store.requestPullRequest('00000000-0000-4000-8000-000000000000')).rejects.toBeInstanceOf(TaskStoreNotFoundError);
  });

  it('asks the opener for the action each update implies', async () => {
    const requests: PullRequestOpenRequest[] = [];
    build({ open: async (req) => { requests.push(req); return { status: 'opened', prNumber: 12, url: 'https://github.example.com/o/r/pull/12' }; } });
    store.setJobResolver(() => 'job-9');
    const task = await create();

    await store.updateTask(task.id, { status: 'in_progress' });
    expect(requests).toEqual([]);

    expect(await store.requestPullRequest(task.id)).toEqual({ status: 'opened', prNumber: 12, url: 'https://github.example.com/o/r/pull/12' });
    expect(requests[0]).toMatchObject({ mode: 'draft', createIfMissing: true, recoverBranch: null, workspaceJobId: 'job-9' });

    let result: unknown;
    await store.updateTask(task.id, { status: 'done', readyForReview: true, readyForReviewBranch: 'ticket-9' }, { onPrResult: (r) => { result = r; } });
    expect(result).toMatchObject({ status: 'opened' });
    expect(requests[1]).toMatchObject({ mode: 'ready', createIfMissing: true, recoverBranch: 'ticket-9', readyForReviewBranch: 'ticket-9', readyForReviewAt: clock });
    expect(requests[1].task).toMatchObject({ id: task.id, status: 'done' });

    await store.updateTask(task.id, { status: 'done' });
    expect(requests[2]).toMatchObject({ mode: 'ready', createIfMissing: false, recoverBranch: null });
  });

  it('reports an opener that throws as an error outcome; the update stands', async () => {
    build({ open: async () => { throw new Error('GitHub said 502'); } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const task = await create();
    expect(await store.requestPullRequest(task.id)).toEqual({ status: 'error', message: 'GitHub said 502' });
    warn.mockRestore();
  });

  it('the opener records its work through the task without asking for another PR action', async () => {
    const open = vi.fn(async (req: PullRequestOpenRequest) => {
      await req.tasks.recordBranchPushed(req.task.id, { content: 'pushed', metadata: { branch: 'ticket-1' } });
      await req.tasks.addActivity(req.task.id, { type: 'pr_linked', createdByType: 'system', metadata: { number: 3, url: 'https://github.example.com/o/r/pull/3', branch: 'ticket-1' } });
      await req.tasks.setStatus(req.task.id, 'done');
      return { status: 'marked_ready' as const, prNumber: 3, url: 'https://github.example.com/o/r/pull/3' };
    });
    build({ open });
    const task = await create();
    await store.updateTask(task.id, { status: 'done', readyForReview: true, readyForReviewBranch: 'ticket-1' });
    expect(open).toHaveBeenCalledTimes(1);
    expect((await store.listActivity(task.id)).map((a) => a.type)).toEqual(['branch_pushed', 'pr_linked']);
  });
});

describe('activity rules', () => {
  it('records a branch push once per (task, branch)', async () => {
    const task = await create();
    expect(await store.recordBranchPushed(task.id, { content: 'a', metadata: { branch: 'ticket-1' } })).toBe(true);
    expect(await store.recordBranchPushed(task.id, { content: 'b', metadata: { branch: 'ticket-1' } })).toBe(false);
    expect(await store.recordBranchPushed(task.id, { content: 'c', metadata: { branch: 'ticket-2' } })).toBe(true);
    await expect(store.addActivity(task.id, { type: 'branch_pushed', metadata: { branch: 'ticket-2' } })).rejects.toBeInstanceOf(TaskStoreConflictError);
    expect((await store.listActivity(task.id)).filter((a) => a.type === 'branch_pushed')).toHaveLength(2);
  });
});

describe('attachments stay on this disk', () => {
  const local = (name: string) => ({ storageProvider: 'workspace-local', storageKey: `todo/uploads/${name}`, mimeType: 'image/png', originalName: 'shot.png' });

  it('records task, comment and activity attachments, and returns them with their owner', async () => {
    const task = await create({ attachments: [local('sha256-aa.png')] });
    expect(task.attachments).toEqual([expect.objectContaining({ ownerType: 'task', ownerId: task.id, storageKey: 'todo/uploads/sha256-aa.png', url: null, sensitive: false })]);
    const comment = await store.addComment(task.id, { content: 'see', attachments: [local('c.png')] });
    expect(comment.attachments?.[0]).toMatchObject({ ownerType: 'comment', ownerId: comment.id });
    const entry = await store.addActivity(task.id, { type: 'agent_update', attachments: [local('d.png')] });
    expect(entry.attachments?.[0]).toMatchObject({ ownerType: 'activity', ownerId: entry.id });
    const [feed] = await store.getTaskFeeds([task.id]);
    expect(feed.task.attachments).toHaveLength(1);
    expect(feed.comments[0].attachments).toHaveLength(1);
    expect(feed.activity[0].attachments).toHaveLength(1);
    // Replaced wholesale on update; the comment's record goes with the comment.
    expect((await store.updateTask(task.id, { attachments: [] })).attachments).toBeNull();
    await store.deleteComment(task.id, comment.id);
    expect((sqlite.prepare("SELECT count(*) AS n FROM local_task_attachments WHERE owner_type = 'comment'").get() as { n: number }).n).toBe(0);
  });

  it('refuses a path, a traversal, or another provider’s object', async () => {
    await expect(create({ attachments: [local('../../etc/passwd')] })).rejects.toBeInstanceOf(TaskStoreValidationError);
    await expect(create({ attachments: [{ ...local('a.png'), storageKey: '/etc/passwd' }] })).rejects.toBeInstanceOf(TaskStoreValidationError);
    await expect(create({ attachments: [{ ...local('a.png'), storageProvider: 'r2' }] })).rejects.toBeInstanceOf(TaskStoreValidationError);
    expect(await store.listTasks({ includeDeleted: true })).toEqual([]);
  });

  it('demotes (re-points) an attachment record to a local upload', async () => {
    const task = await create({ attachments: [local('a.png')] });
    const id = task.attachments![0].id;
    expect(await store.demoteAttachment(id, { filename: 'b.png', mimeType: 'image/png' })).toMatchObject({ id, storageProvider: 'workspace-local', storageKey: 'todo/uploads/b.png' });
    await expect(store.demoteAttachment(id, { filename: '../x', mimeType: 'image/png' })).rejects.toBeInstanceOf(TaskStoreValidationError);
    await expect(store.demoteAttachment('nope', { filename: 'b.png', mimeType: 'image/png' })).rejects.toBeInstanceOf(TaskStoreNotFoundError);
  });
});

describe('votes', () => {
  it('only members vote; Community has no widget visitors', async () => {
    const task = await create();
    await expect(store.addUpvote(task.id, { voterId: 'stranger' })).rejects.toBeInstanceOf(NotAMemberError);
    await expect(store.addUpvote(task.id, { voterId: ADA, voterType: 'external' })).rejects.toBeInstanceOf(NotAMemberError);
    await store.addUpvote(task.id, { voterId: ADA });
    expect((await store.addUpvote(task.id, { voterId: BEA })).upvoteCount).toBe(2);
  });
});

describe('deploy records (cloud: DeployMirrorService + deployNotification)', () => {
  it('keeps outcomes monotonic, replaces tickets only on terminal syncs, and tells every member once', async () => {
    const task = await create();
    await store.syncDeploy({ id: 'drun_1', workspaceProjectId: 'proj-a', environmentName: 'Production', branch: 'main', outcome: 'running', triggeredByName: 'Ada' });
    expect(emitted).toEqual([]);
    await store.syncDeploy({ id: 'drun_1', workspaceProjectId: 'proj-a', environmentName: 'Production', branch: 'main', outcome: 'success', triggeredByName: 'Ada', tickets: [{ taskId: task.id, title: 'x' }, { taskId: task.id, title: 'dup' }] });
    // The re-sync once ticket ids resolve, and a late start-of-run sync: neither notifies again nor regresses.
    await store.syncDeploy({ id: 'drun_1', workspaceProjectId: 'proj-a', environmentName: 'Production', branch: 'main', outcome: 'success', triggeredByName: 'Ada', tickets: [{ taskId: task.id, title: 'x' }] });
    await store.syncDeploy({ id: 'drun_1', outcome: 'running' });
    expect(store.getDeploy('drun_1')).toMatchObject({ outcome: 'success', environmentName: 'Production', tickets: [{ taskId: task.id, title: 'x' }] });
    expect(emitted.map((n) => n.user_id).sort()).toEqual([ADA, BEA, CY]);
    expect(emitted[0]).toMatchObject({
      event_type: 'deploy_succeeded', task_id: null, channel_id: null, job_id: null, project_id: 'proj-a', project_name: 'Website',
      task_title: "Ada's deploy to Production succeeded — main, 1 ticket shipped",
    });
  });

  it('a failed run notifies; a cancelled one does not', async () => {
    await store.syncDeploy({ id: 'drun_f', outcome: 'failure', branch: 'main' });
    await store.syncDeploy({ id: 'drun_c', outcome: 'cancelled' });
    expect(emitted.map((n) => [n.event_type, n.task_title])).toEqual(Array(3).fill(['deploy_failed', 'Deploy failed — main']));
  });

  it('refuses a malformed record', async () => {
    await expect(store.syncDeploy({ id: '', outcome: 'success' })).rejects.toBeInstanceOf(TaskStoreValidationError);
    await expect(store.syncDeploy({ id: 'x', outcome: 'done' as never })).rejects.toBeInstanceOf(TaskStoreValidationError);
  });

  it('titles every combination grammatically', () => {
    expect(deployNotificationTitle({ outcome: 'success', environmentName: null, branch: null, triggeredByName: null, ticketCount: 0 })).toBe('Deploy succeeded');
    expect(deployNotificationTitle({ outcome: 'failure', environmentName: 'Staging', branch: 'dev', triggeredByName: 'Bea', ticketCount: 4 })).toBe("Bea's deploy to Staging failed — dev");
    expect(deployNotificationTitle({ outcome: 'success', environmentName: null, branch: null, triggeredByName: null, ticketCount: 3 })).toBe('Deploy succeeded — 3 tickets shipped');
  });
});

describe('PR-audit records (cloud: PrAuditMirrorService)', () => {
  it('keeps the last authored state per (project, PR), whatever order pushes arrive in', async () => {
    const audit = { workspaceProjectId: 'proj-a', prNumber: 4, verdict: null, issueCount: 0, summary: null, jobId: 'job-1', headSha: 'aaa' } as const;
    await store.syncAudit({ ...audit, status: 'running', updatedAt: 100 });
    await store.syncAudit({ ...audit, status: 'completed', verdict: 'fail', issueCount: 2, summary: 'Two findings', updatedAt: 300 });
    await store.syncAudit({ ...audit, status: 'running', updatedAt: 200 });
    expect(store.listPrAudits('proj-a')).toEqual([{ ...audit, status: 'completed', verdict: 'fail', issueCount: 2, summary: 'Two findings', updatedAt: 300 }]);
    await expect(store.syncAudit({ ...audit, status: 'bogus' as never, updatedAt: 400 })).rejects.toBeInstanceOf(TaskStoreValidationError);
  });
});

describe('similar tickets over the whole scope', () => {
  it('finds an exact-keyword ticket older than the cloud’s 500-ticket window, and is never truncated', async () => {
    const old = await create({ title: 'ERR_QUOTA_7731 when exporting invoices', visibility: 'public' });
    for (let i = 0; i < 600; i++) {
      clock += 1;
      await store.createTask({ title: `Routine ticket ${i} about invoices`, visibility: 'public' });
    }
    const result = await store.searchSimilarTickets({ query: 'err_quota_7731 invoices' });
    expect(result).toMatchObject({ mode: 'lexical', lexicalTruncated: false });
    expect(result.tickets[0].id).toBe(old.id);
  });

  it('a word in every ticket weighs almost nothing: a ticket sharing only it is not a match', async () => {
    for (const t of ['Agent tab freezes', 'Agent page blank', 'Agent button misaligned', 'Agent logs missing']) {
      await create({ title: t, visibility: 'public' });
    }
    const result = await store.searchSimilarTickets({ query: 'agent crashes on startup' });
    expect(result.tickets).toEqual([]);
  });

  it('follows edits: a renamed ticket is found by its new words only', async () => {
    const task = await create({ title: 'Typo on pricing page', visibility: 'public' });
    await create({ title: 'Unrelated', visibility: 'public' });
    await store.updateTask(task.id, { title: 'Wrong currency symbol on checkout' });
    expect((await store.searchSimilarTickets({ query: 'pricing typo' })).tickets).toEqual([]);
    expect((await store.searchSimilarTickets({ query: 'currency symbol' })).tickets.map((t) => t.id)).toEqual([task.id]);
  });

  it('requires a query', async () => {
    await expect(store.searchSimilarTickets({ query: '   ' })).rejects.toBeInstanceOf(TaskStoreValidationError);
  });
});

describe('the Members report', () => {
  it('buckets by UTC day / Monday-start week / month start, as the cloud labels them', async () => {
    const task = await create();
    const at = (iso: string) => { clock = Date.parse(iso); };
    at('2026-11-29T23:30:00.000Z'); // a Sunday
    await store.addActivity(task.id, { type: 'task_created', createdById: ADA, createdByName: 'Ada' });
    at('2026-11-30T00:10:00.000Z'); // the Monday after
    await store.addComment(task.id, { content: 'x', createdById: ADA, createdByName: 'Ada R.' });
    at('2026-12-02T12:00:00.000Z');
    await store.addActivity(task.id, { type: 'status_change', metadata: { from: 'merged', to: 'deployed:prod' }, createdById: ADA, createdByName: 'Ada R.' });

    const window = [Date.parse('2026-11-01T00:00:00Z'), Date.parse('2026-12-31T00:00:00Z')] as const;
    const day = await store.getServerMemberActivity(...window, 'day');
    expect(day.buckets.map((b) => b.period)).toEqual(['2026-11-29', '2026-11-30', '2026-12-02']);
    const week = await store.getServerMemberActivity(...window, 'week');
    expect(week.buckets.map((b) => [b.period, b.members[0].total])).toEqual([['2026-11-23', 1], ['2026-11-30', 2]]);
    const month = await store.getServerMemberActivity(...window, 'month');
    expect(month.buckets.map((b) => b.period)).toEqual(['2026-11-01', '2026-12-01']);
    // The latest name the person wrote under; an environment deploy counts as completed.
    expect(month.buckets[1].members[0]).toMatchObject({ userName: 'Ada R.', completed: 1 });
    for (const b of [...day.buckets, ...week.buckets, ...month.buckets]) {
      expect(periodKey(Date.parse(`${b.period}T12:00:00Z`), 'day')).toBe(b.period);
    }
    // Windows are inclusive and narrow both kinds of row.
    const stats = await store.getServerMemberStats(Date.parse('2026-11-30T00:10:00.000Z'), Date.parse('2026-11-30T00:10:00.000Z'));
    expect(stats).toEqual([expect.objectContaining({ userId: ADA, comments: 1, tasksCreated: 0, tasksCompleted: 0 })]);
    await expect(store.getServerMemberActivity(0, 1, 'year' as never)).rejects.toBeInstanceOf(TaskStoreValidationError);
  });

  it('periodKey agrees with the SQL bucketing', () => {
    expect(periodKey(Date.parse('2026-11-29T23:30:00Z'), 'week')).toBe('2026-11-23');
    expect(periodKey(Date.parse('2026-11-30T00:00:00Z'), 'week')).toBe('2026-11-30');
    expect(periodKey(Date.parse('2026-12-31T23:59:59Z'), 'month')).toBe('2026-12-01');
  });
});
