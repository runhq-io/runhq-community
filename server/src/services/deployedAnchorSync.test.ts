import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { CanonicalTask, Todo } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import { CanonicalTaskExecutionStateService } from './CanonicalTaskExecutionStateService.js';
import { syncDeployedAnchor, wireDeployedAnchorSync } from './deployedAnchorSync.js';

const makeCanonicalTask = (over: Partial<CanonicalTask> & { id: string }): CanonicalTask => ({
  serverId: 'srv_test',
  workspaceProjectId: 'proj_test',
  workspaceChannelId: 'ch_test',
  title: 'test',
  description: null,
  status: 'pending',
  visibility: 'public',
  sourceType: 'native',
  createdByType: 'member',
  createdById: null,
  createdByName: null,
  commentsDisabled: false,
  type: 'regular',
  upvoteCount: 0,
  upvotedByMe: false,
  attachments: null,
  metadata: null,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  ...over,
}) as CanonicalTask;

const todoWith = (id: string, status: string): Todo => ({ id, status } as unknown as Todo);

describe('deployed-anchor sync', () => {
  let svc: CanonicalTaskExecutionStateService;
  let todoId: string;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new CanonicalTaskExecutionStateService(getDb());
    todoId = svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_1' })).todoId;
  });

  afterEach(() => {
    closeDb();
  });

  const anchor = () => svc.getCanonicalTaskExecutionStateByTodoId(todoId)!.deployedAt;

  describe('syncDeployedAnchor', () => {
    it('clears the anchor when the task leaves a deployed status, so the next deploy re-stamps a fresh one', () => {
      // Deploy 1 anchors the auto-close timer.
      svc.markDeployed(todoId, 1_000);
      expect(anchor()).toBe(1_000);

      // The task's follow-up PR merges: the BE moves it deployed → merged and
      // the workspace observes the new status. The old anchor must go — the
      // work it timed is superseded, and `markDeployed` is set-once, so a
      // stale anchor would make the NEXT deploy inherit deploy 1's clock and
      // auto-close the job the moment deploy 2 lands.
      syncDeployedAnchor(svc, todoWith(todoId, 'merged'), () => 2_000);
      expect(anchor()).toBeNull();

      svc.markDeployed(todoId, 3_000);
      expect(anchor()).toBe(3_000);
    });

    it('stamps the anchor when a task is observed at a deployed status without one', () => {
      // A status that reached `deployed` outside the deploy pipeline (a manual
      // board edit) still starts the auto-close clock.
      syncDeployedAnchor(svc, todoWith(todoId, 'deployed:denv_prod'), () => 4_000);
      expect(anchor()).toBe(4_000);
    });

    it('keeps the earliest anchor across a staging→production re-promotion', () => {
      svc.markDeployed(todoId, 1_000);
      syncDeployedAnchor(svc, todoWith(todoId, 'deployed:denv_prod'), () => 9_000);
      expect(anchor()).toBe(1_000);
    });

    it('does not touch a row that is already consistent', () => {
      const before = svc.getCanonicalTaskExecutionStateByTodoId(todoId)!.updatedAt;
      syncDeployedAnchor(svc, todoWith(todoId, 'in_progress'), () => before + 50);
      expect(svc.getCanonicalTaskExecutionStateByTodoId(todoId)!.updatedAt).toBe(before);
    });
  });

  describe('wireDeployedAnchorSync (real event bus)', () => {
    it('reconciles the anchor on every todo status observation', () => {
      const eventBus = new ServerEventBus();
      wireDeployedAnchorSync(eventBus, svc, () => 5_000);

      eventBus.emit('todo:change', todoWith(todoId, 'deployed:denv_prod'), 'updated');
      expect(anchor()).toBe(5_000);

      eventBus.emit('todo:change', todoWith(todoId, 'merged'), 'updated');
      expect(anchor()).toBeNull();
    });

    it('ignores deletions', () => {
      const eventBus = new ServerEventBus();
      wireDeployedAnchorSync(eventBus, svc, () => 5_000);
      svc.markDeployed(todoId, 1_000);

      eventBus.emit('todo:change', todoWith(todoId, 'merged'), 'deleted');
      expect(anchor()).toBe(1_000);
    });
  });
});
