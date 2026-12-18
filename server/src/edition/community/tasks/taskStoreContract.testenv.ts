/**
 * The TaskStore contract as a reusable vitest suite: what every TaskStore
 * (edition/contracts.ts) must do, written against the interface alone so it
 * can run against any implementation — Community's LocalTaskStore here, and
 * the cloud client against a test API in the private build.
 *
 * The harness supplies a fresh, empty store per test, one member who may vote,
 * and `tick` to move the store's clock forward (a store on a real clock can
 * sleep), so ordering by time is deterministic.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalTask } from '@runhq/server-protocol';
import type { TaskStore } from '../../contracts.js';

export interface TaskStoreHarness {
  store: TaskStore;
  /** A member of the store's server (may vote). */
  memberId: string;
  /** Move the store's clock forward by `ms`. */
  tick(ms: number): Promise<void> | void;
  cleanup(): Promise<void> | void;
}

export function describeTaskStoreContract(name: string, makeHarness: () => Promise<TaskStoreHarness> | TaskStoreHarness): void {
  describe(`TaskStore contract: ${name}`, () => {
    let h: TaskStoreHarness;
    let store: TaskStore;

    beforeEach(async () => {
      h = await makeHarness();
      store = h.store;
    });
    afterEach(async () => {
      await h.cleanup();
    });

    const create = (over: Record<string, unknown> = {}): Promise<CanonicalTask> => store.createTask({
      workspaceProjectId: 'proj-a',
      workspaceChannelId: 'chan-a',
      title: 'A task',
      createdByType: 'member',
      createdById: h.memberId,
      createdByName: 'Ada',
      ...over,
    });

    describe('createTask / getTask', () => {
      it('creates a private, published, pending regular task from the wire body and reads it back', async () => {
        const task = await create({ title: 'Fix the login redirect', description: 'It loops.', useWorktree: true, origin: 'deploy' });
        expect(task).toMatchObject({
          workspaceProjectId: 'proj-a',
          workspaceChannelId: 'chan-a',
          title: 'Fix the login redirect',
          description: 'It loops.',
          status: 'pending',
          visibility: 'private',
          isPublished: true,
          sourceType: 'workspace',
          createdByType: 'member',
          createdById: h.memberId,
          createdByName: 'Ada',
          commentsDisabled: false,
          useWorktree: true,
          type: 'regular',
          upvoteCount: 0,
          origin: 'deploy',
          completedAt: null,
          archivedAt: null,
          deletedAt: null,
        });
        expect(typeof task.id).toBe('string');
        expect(typeof task.serverId).toBe('string');
        expect(Number.isFinite(Date.parse(task.createdAt))).toBe(true);
        expect(task.updatedAt).toBe(task.createdAt);
        expect(await store.getTask(task.id)).toMatchObject({ id: task.id, title: 'Fix the login redirect', status: 'pending' });
      });

      it('keeps only a tool id as the origin', async () => {
        expect((await create({ origin: 'Not A Tool!' })).origin).toBeNull();
      });

      it('answers null for a task it does not have', async () => {
        expect(await store.getTask('00000000-0000-4000-8000-000000000000')).toBeNull();
        expect(await store.getTask('not-a-task-id')).toBeNull();
      });
    });

    describe('updateTask', () => {
      it('changes only the fields sent and always moves updatedAt', async () => {
        const task = await create({ description: 'kept' });
        await h.tick(1000);
        const updated = await store.updateTask(task.id, { title: 'Renamed', status: 'in_progress' });
        expect(updated).toMatchObject({ title: 'Renamed', status: 'in_progress', description: 'kept', visibility: 'private' });
        expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(task.updatedAt));
        expect(updated.createdAt).toBe(task.createdAt);
      });

      it('publishing makes a task public unless the same body names its visibility', async () => {
        const a = await create({ isPublished: false });
        expect((await store.updateTask(a.id, { isPublished: true })).visibility).toBe('public');
        const b = await create({ isPublished: false });
        expect((await store.updateTask(b.id, { isPublished: true, visibility: 'private' })).visibility).toBe('private');
      });

      it('sets and clears archive / delete / completion times', async () => {
        const task = await create();
        const at = '2026-12-01T10:00:00.000Z';
        const archived = await store.updateTask(task.id, { archivedAt: at, deletedAt: at, completedAt: at });
        expect(archived).toMatchObject({ archivedAt: at, deletedAt: at, completedAt: at });
        const restored = await store.updateTask(task.id, { archivedAt: null, deletedAt: null, completedAt: null });
        expect(restored).toMatchObject({ archivedAt: null, deletedAt: null, completedAt: null });
      });

      it('writes no activity of its own: the workspace records status changes itself', async () => {
        const task = await create();
        await store.updateTask(task.id, { status: 'done' });
        await store.updateTask(task.id, { status: 'merged' });
        expect(await store.listActivity(task.id)).toEqual([]);
      });

      it('rejects an update to a task it does not have', async () => {
        await expect(store.updateTask('00000000-0000-4000-8000-000000000000', { title: 'x' })).rejects.toThrow();
      });
    });

    describe('listTasks', () => {
      it('lists newest-updated first and filters by visibility, project, channel and deletion', async () => {
        const a = await create({ title: 'a', visibility: 'public' });
        await h.tick(10);
        const b = await create({ title: 'b', workspaceProjectId: 'proj-b', workspaceChannelId: 'chan-b' });
        await h.tick(10);
        const c = await create({ title: 'c' });
        await h.tick(10);
        await store.updateTask(a.id, { description: 'touched' });
        await h.tick(10);
        await store.updateTask(c.id, { deletedAt: new Date().toISOString() });

        expect((await store.listTasks()).map((t) => t.title)).toEqual(['a', 'b']);
        expect((await store.listTasks({ includeDeleted: true })).map((t) => t.title)).toEqual(['c', 'a', 'b']);
        expect((await store.listTasks({ visibility: 'public' })).map((t) => t.id)).toEqual([a.id]);
        expect((await store.listTasks({ workspaceProjectId: 'proj-b' })).map((t) => t.id)).toEqual([b.id]);
        expect((await store.listTasks({ workspaceChannelId: 'chan-a' })).map((t) => t.id)).toEqual([a.id]);
        expect((await store.listTasks({ workspaceProjectId: null })).length).toBe(2);
      });
    });

    describe('comments', () => {
      it('adds, lists in created order, and deletes', async () => {
        const task = await create();
        const first = await store.addComment(task.id, { content: 'first', createdByType: 'member', createdById: h.memberId, createdByName: 'Ada' });
        await h.tick(5);
        const second = await store.addComment(task.id, { content: 'second', createdByType: 'agent', createdById: 'agent-1', createdByName: 'Coder' });
        expect(first).toMatchObject({ taskId: task.id, content: 'first', createdByType: 'member', createdById: h.memberId, deletedAt: null });
        expect((await store.listComments(task.id)).map((c) => c.content)).toEqual(['first', 'second']);
        await store.deleteComment(task.id, first.id);
        expect((await store.listComments(task.id)).map((c) => c.id)).toEqual([second.id]);
      });

      it('refuses comments on, and comment reads of, a task it does not have; and a second delete', async () => {
        const missing = '00000000-0000-4000-8000-000000000000';
        await expect(store.addComment(missing, { content: 'x' })).rejects.toThrow();
        await expect(store.listComments(missing)).rejects.toThrow();
        const task = await create();
        const comment = await store.addComment(task.id, { content: 'x' });
        await store.deleteComment(task.id, comment.id);
        await expect(store.deleteComment(task.id, comment.id)).rejects.toThrow();
      });
    });

    describe('activity', () => {
      it('adds any activity type with its metadata and lists it in created order', async () => {
        const task = await create();
        await store.addActivity(task.id, { type: 'task_created', createdByType: 'member', createdById: h.memberId, createdByName: 'Ada' });
        await h.tick(5);
        const change = await store.addActivity(task.id, {
          type: 'status_change', metadata: { from: 'pending', to: 'done' }, createdByType: 'agent', createdById: 'agent-1',
        });
        expect(change).toMatchObject({ taskId: task.id, type: 'status_change', metadata: { from: 'pending', to: 'done' }, createdByType: 'agent' });
        expect((await store.listActivity(task.id)).map((a) => a.type)).toEqual(['task_created', 'status_change']);
      });

      it('requires a type and an existing task', async () => {
        const task = await create();
        await expect(store.addActivity(task.id, { content: 'no type' })).rejects.toThrow();
        await expect(store.addActivity('00000000-0000-4000-8000-000000000000', { type: 'comment' })).rejects.toThrow();
      });
    });

    describe('upvotes', () => {
      it('counts one vote per member, tells the voter, and removes it', async () => {
        const task = await create();
        const voted = await store.addUpvote(task.id, { voterId: h.memberId });
        expect(voted).toMatchObject({ upvoteCount: 1, upvotedByMe: true });
        expect((await store.addUpvote(task.id, { voterId: h.memberId })).upvoteCount).toBe(1);
        expect((await store.getTask(task.id, { viewerId: h.memberId, viewerType: 'member' }))?.upvotedByMe).toBe(true);
        expect((await store.getTask(task.id))?.upvotedByMe).toBe(false);
        expect((await store.listTasks({ viewerId: h.memberId }))[0].upvotedByMe).toBe(true);
        expect(await store.removeUpvote(task.id, { voterId: h.memberId })).toMatchObject({ upvoteCount: 0, upvotedByMe: false });
      });
    });

    describe('getTaskFeeds', () => {
      it('answers each known task with its comments and activity, in the order asked', async () => {
        const a = await create({ title: 'a' });
        const b = await create({ title: 'b' });
        await store.addComment(a.id, { content: 'on a' });
        const gone = await store.addComment(b.id, { content: 'deleted' });
        await store.deleteComment(b.id, gone.id);
        await store.addActivity(b.id, { type: 'task_created' });
        const feeds = await store.getTaskFeeds([b.id, '00000000-0000-4000-8000-000000000000', a.id, b.id]);
        expect(feeds.map((f) => f.task.title)).toEqual(['b', 'a']);
        expect(feeds[0].comments).toEqual([]);
        expect(feeds[0].activity.map((x) => x.type)).toEqual(['task_created']);
        expect(feeds[1].comments.map((x) => x.content)).toEqual(['on a']);
        expect(await store.getTaskFeeds([])).toEqual([]);
      });

      it('refuses more than 500 ids in one read', async () => {
        const ids = Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
        await expect(store.getTaskFeeds(ids)).rejects.toThrow(/500/);
      });
    });

    describe('searchSimilarTickets', () => {
      it('finds open public tickets sharing the query’s distinctive words, and nothing else', async () => {
        const hit = await create({ title: 'Checkout button crashes on Safari', visibility: 'public' });
        await create({ title: 'Checkout button crashes on Safari (private)', visibility: 'private' });
        const cancelled = await create({ title: 'Checkout button crashes on Safari again', visibility: 'public' });
        await store.updateTask(cancelled.id, { status: 'cancelled' });
        const shipped = await create({ title: 'Safari checkout crash', visibility: 'public' });
        await store.updateTask(shipped.id, { status: 'deployed:prod' });
        const deleted = await create({ title: 'Safari checkout crash duplicate', visibility: 'public' });
        await store.updateTask(deleted.id, { deletedAt: new Date().toISOString() });
        await create({ title: 'Dark mode colours are off', visibility: 'public' });
        await create({ title: 'Profile page is slow', visibility: 'public' });

        const result = await store.searchSimilarTickets({ query: 'safari checkout crashes' });
        expect(result.tickets.map((t) => t.id)).toEqual([hit.id]);
        expect(result.tickets[0]).toEqual({ id: hit.id, title: hit.title, status: 'pending', upvoteCount: 0 });
        expect(['hybrid', 'lexical']).toContain(result.mode);
      });

      it('scopes to a project and honours the limit', async () => {
        for (let i = 0; i < 4; i++) await create({ title: `Export to CSV fails ${i}`, visibility: 'public' });
        await create({ title: 'Export to CSV fails elsewhere', visibility: 'public', workspaceProjectId: 'proj-b' });
        expect((await store.searchSimilarTickets({ query: 'export csv fails', limit: 2 })).tickets).toHaveLength(2);
        const scoped = await store.searchSimilarTickets({ query: 'export csv fails', workspaceProjectId: 'proj-b' });
        expect(scoped.tickets.map((t) => t.title)).toEqual(['Export to CSV fails elsewhere']);
      });
    });

    describe('server activity and the Members report', () => {
      it('merges activity and comments newest first, paginates after the merge, and filters', async () => {
        const task = await create({ title: 'Reported' });
        await store.addActivity(task.id, { type: 'task_created', createdByType: 'member', createdById: h.memberId, createdByName: 'Ada' });
        await h.tick(10);
        await store.addComment(task.id, { content: 'hello', createdByType: 'member', createdById: h.memberId, createdByName: 'Ada' });
        await h.tick(10);
        await store.addActivity(task.id, { type: 'status_change', metadata: { from: 'pending', to: 'done' }, createdByType: 'agent', createdById: 'agent-1', createdByName: 'Coder' });

        const all = await store.listServerActivity({});
        expect(all.total).toBe(3);
        expect(all.entries.map((e) => e.type)).toEqual(['status_change', 'comment', 'task_created']);
        expect(all.entries[0]).toMatchObject({ canonicalTaskId: task.id, todoTitle: 'Reported', todoChannelId: 'chan-a', todoProjectId: 'proj-a', attachments: null });

        const page = await store.listServerActivity({ limit: 1, offset: 1 });
        expect(page).toMatchObject({ total: 3, limit: 1, offset: 1 });
        expect(page.entries.map((e) => e.type)).toEqual(['comment']);
        expect((await store.listServerActivity({ type: 'comment' })).entries.map((e) => e.content)).toEqual(['hello']);
        expect((await store.listServerActivity({ excludeAgents: true })).total).toBe(2);
        expect((await store.listServerActivity({ userId: 'agent-1' })).total).toBe(1);
        expect((await store.listServerActivity({ projectId: 'proj-other' })).total).toBe(0);
      });

      it('counts each person’s contributions', async () => {
        const task = await create();
        await store.addActivity(task.id, { type: 'task_created', createdByType: 'member', createdById: h.memberId, createdByName: 'Ada' });
        await store.addActivity(task.id, { type: 'agent_assigned', createdByType: 'member', createdById: h.memberId, createdByName: 'Ada' });
        await store.addActivity(task.id, { type: 'status_change', metadata: { to: 'done' }, createdByType: 'agent', createdById: 'agent-1', createdByName: 'Coder' });
        await store.addComment(task.id, { content: 'x', createdByType: 'member', createdById: h.memberId, createdByName: 'Ada' });

        const stats = await store.getServerMemberStats();
        const ada = stats.find((s) => s.userId === h.memberId);
        const coder = stats.find((s) => s.userId === 'agent-1');
        expect(ada).toMatchObject({ userName: 'Ada', isAgent: false, tasksCreated: 1, tasksCompleted: 0, agentsAssigned: 1, comments: 1 });
        expect(coder).toMatchObject({ userName: 'Coder', isAgent: true, tasksCompleted: 1 });

        const activity = await store.getServerMemberActivity(0, Date.now() + 86_400_000, 'day');
        expect(activity.buckets.length).toBeGreaterThan(0);
        for (const bucket of activity.buckets) expect(bucket.period).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        const adaTotal = activity.buckets.flatMap((b) => b.members).filter((m) => m.userId === h.memberId).reduce((s, m) => s + m.total, 0);
        expect(adaTotal).toBe(3);
      });
    });

    describe('deploy and audit records', () => {
      it('accepts a deploy re-synced through its lifecycle and audit states', async () => {
        const task = await create();
        await expect(store.syncDeploy({ id: 'drun_contract', outcome: 'running', startedAt: Date.now() })).resolves.toBeUndefined();
        await expect(store.syncDeploy({ id: 'drun_contract', outcome: 'success', finishedAt: Date.now(), tickets: [{ taskId: task.id, title: task.title }] })).resolves.toBeUndefined();
        await expect(store.syncAudit({
          workspaceProjectId: 'proj-a', prNumber: 7, status: 'completed', verdict: 'pass', issueCount: 0,
          summary: null, jobId: null, headSha: 'abc123', updatedAt: Date.now(),
        })).resolves.toBeUndefined();
      });
    });

    describe('pull requests', () => {
      it('answers an Open PR request with an outcome, never by throwing for a known task', async () => {
        const task = await create();
        const result = await store.requestPullRequest(task.id);
        if (result !== null) expect(['opened', 'linked_existing', 'marked_ready', 'skipped', 'error']).toContain(result.status);
      });
    });
  });
}
