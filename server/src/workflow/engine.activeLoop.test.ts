/**
 * Unit tests for WorkflowEngine's active-loop registry.
 *
 * These tests validate the three public methods:
 *   - registerActiveLoop
 *   - deregisterActiveLoop
 *   - appendToActiveLoop
 *
 * They do not spin up a full engine run — the registry is independent of
 * workflow execution and can be tested in isolation via direct method calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowEngine, ActiveLoopHandle } from './engine.js';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowService } from './service.js';
import { WorkflowRunService } from './runService.js';
import { NodeExecutorRegistry } from './executors/base.js';

function makeEngine(): WorkflowEngine {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();
  const agentId = ids.agentEntity();
  db.insert(agentEntities).values({
    id: agentId, serverId: 'srv_test', name: 'test', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();

  const workflowSvc = new WorkflowService(db);
  const runSvc = new WorkflowRunService(db);
  const registry = new NodeExecutorRegistry();
  const eventBus = new WorkflowEventBus();
  return new WorkflowEngine(workflowSvc, runSvc, registry, eventBus, vi.fn());
}

describe('WorkflowEngine active-loop registry', () => {
  let engine: WorkflowEngine;

  beforeEach(() => {
    engine = makeEngine();
  });

  it('registerActiveLoop + appendToActiveLoop calls the handle', () => {
    const append = vi.fn();
    engine.registerActiveLoop('job-1', { append });

    const hit = engine.appendToActiveLoop('job-1', 'hello from chat', null);

    expect(hit).toBe(true);
    expect(append).toHaveBeenCalledWith('hello from chat');
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('appendToActiveLoop returns false when no loop is registered', () => {
    const hit = engine.appendToActiveLoop('job-no-loop', 'any message', null);
    expect(hit).toBe(false);
  });

  it('deregisterActiveLoop removes the handle; subsequent appends return false', () => {
    const append = vi.fn();
    engine.registerActiveLoop('job-1', { append });

    engine.deregisterActiveLoop('job-1');
    const hit = engine.appendToActiveLoop('job-1', 'late message', null);

    expect(hit).toBe(false);
    expect(append).not.toHaveBeenCalled();
  });

  it('multiple jobs each have their own independent handle', () => {
    const appendA = vi.fn();
    const appendB = vi.fn();

    engine.registerActiveLoop('job-a', { append: appendA });
    engine.registerActiveLoop('job-b', { append: appendB });

    engine.appendToActiveLoop('job-a', 'for A', null);
    engine.appendToActiveLoop('job-b', 'for B', null);

    expect(appendA).toHaveBeenCalledWith('for A');
    expect(appendA).toHaveBeenCalledTimes(1);
    expect(appendB).toHaveBeenCalledWith('for B');
    expect(appendB).toHaveBeenCalledTimes(1);
  });

  it('deregistering one job does not affect the other', () => {
    const appendA = vi.fn();
    const appendB = vi.fn();

    engine.registerActiveLoop('job-a', { append: appendA });
    engine.registerActiveLoop('job-b', { append: appendB });

    engine.deregisterActiveLoop('job-a');

    const hitA = engine.appendToActiveLoop('job-a', 'for A', null);
    const hitB = engine.appendToActiveLoop('job-b', 'for B', null);

    expect(hitA).toBe(false);
    expect(appendA).not.toHaveBeenCalled();
    expect(hitB).toBe(true);
    expect(appendB).toHaveBeenCalledWith('for B');
  });

  it('re-registering a job (loop restart) replaces the old handle', () => {
    const appendOld = vi.fn();
    const appendNew = vi.fn();

    engine.registerActiveLoop('job-1', { append: appendOld });
    engine.deregisterActiveLoop('job-1');
    engine.registerActiveLoop('job-1', { append: appendNew });

    engine.appendToActiveLoop('job-1', 'after restart', null);

    expect(appendOld).not.toHaveBeenCalled();
    expect(appendNew).toHaveBeenCalledWith('after restart');
  });

  it('exposes the most-recently injected reflection message via peekQueuedReflection', () => {
    let captured: string | null = null;
    const handle: ActiveLoopHandle = {
      append: vi.fn((m: string) => {
        if (/^\[(BAD_ROUTE|STALL|REFLECTION)\]/.test(m)) captured = m;
      }),
      peekQueuedReflection: () => captured,
    };
    engine.registerActiveLoop('job_pq1', handle);
    expect(engine.getActiveLoop('job_pq1')?.peekQueuedReflection?.()).toBeNull();
    // Simulate an injection
    engine.appendToActiveLoop('job_pq1', '[BAD_ROUTE] stale_edge_xyz is not in outgoing.', null);
    expect(engine.getActiveLoop('job_pq1')?.peekQueuedReflection?.()).toBe('[BAD_ROUTE] stale_edge_xyz is not in outgoing.');
    // A plain user message does NOT update peek
    engine.appendToActiveLoop('job_pq1', 'hello regular user message', null);
    expect(engine.getActiveLoop('job_pq1')?.peekQueuedReflection?.()).toBe('[BAD_ROUTE] stale_edge_xyz is not in outgoing.');
  });

  it('exposes optional awaitNextUserMessage on the registered ActiveLoopHandle type', () => {
    // Type-level: registering a handle with awaitNextUserMessage should typecheck;
    // registering one without it should still typecheck (it's optional).
    // We exercise the runtime by constructing both shapes.
    const handleA: ActiveLoopHandle = {
      append: () => {},
    };
    const handleB: ActiveLoopHandle = {
      append: () => {},
      awaitNextUserMessage: async () => 'hello',
    };
    expect(typeof handleA.append).toBe('function');
    expect(typeof handleB.awaitNextUserMessage).toBe('function');

    const reply = handleB.awaitNextUserMessage!('job');
    expect(reply).toBeInstanceOf(Promise);
  });
});
