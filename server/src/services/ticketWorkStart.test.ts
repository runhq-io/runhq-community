// server/src/services/ticketWorkStart.test.ts
import { describe, it, expect, vi } from 'vitest';
import type { Job } from '@runhq/server-protocol';
import { ServerEventBus } from '../events/ServerEventBus.js';
import {
  shouldStartTicketWork,
  startTicketWork,
  wireTicketWorkStart,
  type TicketWorkStartDeps,
  type TicketWorkStartTicket,
} from './ticketWorkStart.js';

describe('shouldStartTicketWork', () => {
  it('advances tickets that have not started', () => {
    expect(shouldStartTicketWork('pending')).toBe(true);
    expect(shouldStartTicketWork('planned')).toBe(true);
  });

  it('is a no-op once the ticket is already in progress', () => {
    expect(shouldStartTicketWork('in_progress')).toBe(false);
  });

  it('never downgrades a finished or shipped ticket', () => {
    for (const status of ['done', 'reviewed', 'merged', 'deployed', 'deployed:env-prod'] as const) {
      expect(shouldStartTicketWork(status)).toBe(false);
    }
  });

  it('never resurrects a cancelled ticket (it ranks below pending)', () => {
    expect(shouldStartTicketWork('cancelled')).toBe(false);
  });
});

describe('startTicketWork', () => {
  const makeDeps = (ticket: TicketWorkStartTicket | null): TicketWorkStartDeps & {
    setInProgress: ReturnType<typeof vi.fn>;
    onStarted: ReturnType<typeof vi.fn>;
  } => ({
    getTicket: vi.fn(async () => ticket),
    setInProgress: vi.fn(async () => {}),
    onStarted: vi.fn(async () => {}),
  });

  it('writes in_progress on the canonical task and notifies', async () => {
    const deps = makeDeps({ id: 'todo_1', status: 'pending', canonicalTaskId: 'ct_1' });
    expect(await startTicketWork('todo_1', deps)).toBe(true);
    expect(deps.setInProgress).toHaveBeenCalledWith('ct_1');
    expect(deps.onStarted).toHaveBeenCalledWith('todo_1');
  });

  it('does nothing when the ticket is gone or has no canonical task', async () => {
    const missing = makeDeps(null);
    expect(await startTicketWork('todo_1', missing)).toBe(false);
    expect(missing.setInProgress).not.toHaveBeenCalled();

    const unlinked = makeDeps({ id: 'todo_1', status: 'pending', canonicalTaskId: null });
    expect(await startTicketWork('todo_1', unlinked)).toBe(false);
    expect(unlinked.setInProgress).not.toHaveBeenCalled();
  });

  it('does not write when the policy declines', async () => {
    const deps = makeDeps({ id: 'todo_1', status: 'done', canonicalTaskId: 'ct_1' });
    expect(await startTicketWork('todo_1', deps)).toBe(false);
    expect(deps.setInProgress).not.toHaveBeenCalled();
    expect(deps.onStarted).not.toHaveBeenCalled();
  });
});

/**
 * These drive the REAL ServerEventBus and the REAL subscriber. `job:change` with
 * action `created` is the event every assign entry point ends in — the Todo page
 * (POST /jobs), JobCreator (cron + widget chat-agent fallback) and
 * WidgetCoderLauncher (GitHub-linked widget assigns) all emit it — so this is the
 * bug's actual reproduction: before wireTicketWorkStart existed, a job created
 * for a `pending` ticket left the ticket at `pending` forever, and the sidebar's
 * JobLifecycleBadge rendered an empty circle ("To do") for a working agent.
 */
describe('wireTicketWorkStart (real event bus)', () => {
  const flushTail = () => new Promise((r) => setTimeout(r, 0));

  const job = (over: Partial<Job> = {}): Job => ({
    id: 'job_1', todoId: 'todo_1', status: 'idle', channelId: 'ch_1', ...over,
  } as unknown as Job);

  function harness(ticket: TicketWorkStartTicket | null) {
    const eventBus = new ServerEventBus();
    const setInProgress = vi.fn(async () => {});
    const onStarted = vi.fn(async () => {});
    wireTicketWorkStart(eventBus, {
      getTicket: async () => ticket,
      setInProgress,
      onStarted,
    });
    return { eventBus, setInProgress, onStarted };
  }

  const PENDING: TicketWorkStartTicket = { id: 'todo_1', status: 'pending', canonicalTaskId: 'ct_1' };

  it('advances the linked ticket when a job is created for it', async () => {
    const h = harness(PENDING);
    h.eventBus.emit('job:change', job({}), 'created');
    await flushTail();
    expect(h.setInProgress).toHaveBeenCalledWith('ct_1');
  });

  it('heals a ticket left pending under an already-working job', async () => {
    const h = harness(PENDING);
    h.eventBus.emit('job:change', job({ status: 'working' }), 'updated');
    await flushTail();
    expect(h.setInProgress).toHaveBeenCalledWith('ct_1');
  });

  it('ignores non-start job events', async () => {
    const h = harness(PENDING);
    h.eventBus.emit('job:change', job({ status: 'idle' }), 'updated');
    h.eventBus.emit('job:change', job({ status: 'completed' }), 'updated');
    h.eventBus.emit('job:change', job({}), 'closed');
    h.eventBus.emit('job:change', job({}), 'deleted');
    await flushTail();
    expect(h.setInProgress).not.toHaveBeenCalled();
  });

  it('ignores jobs with no linked ticket (QuickTask)', async () => {
    const h = harness(PENDING);
    h.eventBus.emit('job:change', job({ todoId: null }), 'created');
    await flushTail();
    expect(h.setInProgress).not.toHaveBeenCalled();
  });

  it('a BE write failure is swallowed — job creation must not break', async () => {
    const eventBus = new ServerEventBus();
    wireTicketWorkStart(eventBus, {
      getTicket: async () => PENDING,
      setInProgress: async () => { throw new Error('BE unavailable'); },
      onStarted: async () => {},
    });
    expect(() => eventBus.emit('job:change', job({}), 'created')).not.toThrow();
    await flushTail();
  });
});
