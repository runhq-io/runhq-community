// server/src/services/ticketWorkStart.integration.test.ts
//
// Drives the REAL job-creation path — JobCreator.createAndStart → the REAL
// ServerEventBus → the REAL wireTicketWorkStart subscriber — and asserts the
// linked ticket advances to `in_progress`.
//
// This is the regression test for the reported bug: a ticket assigned an agent
// from the widget got a job but stayed `pending`, so the sidebar's
// JobLifecycleBadge rendered an empty circle ("To do") next to a working agent.
// JobCreator is the job factory behind both the widget chat-agent fallback
// (widgetTicketAssign) and the cron scheduler, so covering it here covers the
// paths the client-side status write never reached.
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Same collaborator stubs JobCreator.onJobCreated.test.ts uses: the heavy
// dependencies (workflow engine, BE-backed task read) are out of scope; the
// job → event → ticket-status wiring is what's under test.
vi.mock('../workflow/channelBackfill.js', () => ({ createWorkflowChannel: vi.fn() }));
vi.mock('../workflow/jobKickoff.js', () => ({ routeJobKickoff: vi.fn(async () => ({ routedToDesign: false })) }));
vi.mock('./WorkspaceTaskReadService.js', () => ({
  WorkspaceTaskReadService: class { async get() { return null; } },
}));
vi.mock('./TaskExecutionContextService.js', () => ({
  TaskExecutionContextService: class { async buildTaskDetailsBlock() { return '# Task: T'; } },
}));
vi.mock('../workflow/modifyWorkflow.js', () => ({ shouldWorkflowTakeOver: () => false }));

import { JobCreator } from './JobCreator.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import { wireTicketWorkStart, type TicketWorkStartTicket } from './ticketWorkStart.js';

const TODO = {
  id: 'todo_1',
  canonicalTaskId: 'ct_1',
  title: 'Fishing rod line persists after death',
  description: 'details',
  assignedAgentId: 'ae_1',
  projectId: 'proj_1',
} as never;

/** Mirrors JobService.create: the persisted job carries `todoId`. */
function makeDeps(eventBus: ServerEventBus) {
  const job = { id: 'job_new', status: 'idle', todoId: 'todo_1', channelId: undefined as string | undefined, projectId: 'proj_1' };
  const jobService = {
    create: vi.fn((input: { todoId?: string }) => ({ ...job, todoId: input.todoId ?? null })),
    setChannelId: vi.fn((_id: string, chId: string) => { job.channelId = chId; }),
    updateStatus: vi.fn(() => ({ ...job })),
    get: vi.fn(() => ({ ...job })),
    delete: vi.fn(),
  };
  return {
    jobService,
    todoService: { assignCanonicalTask: vi.fn() },
    agentEntityService: { get: vi.fn(() => ({ id: 'ae_1', name: 'Coder', runtime: 'peonbot', enabledTools: ['terminal'] })) },
    channelService: {
      createFromAgentInput: vi.fn(() => ({ id: 'ch_new', agentConfig: { startupTools: [] } })),
      getChatChannel: vi.fn(() => null),
      addConversationMessage: vi.fn(() => ({ id: 'msg_1', role: 'user', content: '' })),
    },
    eventBus,
    serverId: 'srv_1', dataDir: '/tmp', db: {} as never, config: {} as never,
  } as never;
}

/** Subscribe the real bridge, recording what it would write to the BE. */
function subscribe(eventBus: ServerEventBus, ticket: TicketWorkStartTicket | null) {
  const setInProgress = vi.fn(async () => {});
  const onStarted = vi.fn(async () => {});
  wireTicketWorkStart(eventBus, { getTicket: async () => ticket, setInProgress, onStarted });
  return { setInProgress, onStarted };
}

// JobCreator emits `job:change`/`created` after an internal await, and the
// subscriber's own work is a fire-and-forget tail. Flush both.
const settle = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };

describe('creating a job for a ticket advances it to in_progress (real JobCreator + real event bus)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('a pending ticket becomes in_progress when its agent job is created', async () => {
    const eventBus = new ServerEventBus();
    const spy = subscribe(eventBus, { id: 'todo_1', status: 'pending', canonicalTaskId: 'ct_1' });

    await new JobCreator(makeDeps(eventBus)).createAndStart(TODO).catch(() => {});
    await settle();

    expect(spy.setInProgress).toHaveBeenCalledWith('ct_1');
    expect(spy.onStarted).toHaveBeenCalledWith('todo_1');
  });

  it('a planned ticket also advances', async () => {
    const eventBus = new ServerEventBus();
    const spy = subscribe(eventBus, { id: 'todo_1', status: 'planned', canonicalTaskId: 'ct_1' });

    await new JobCreator(makeDeps(eventBus)).createAndStart(TODO).catch(() => {});
    await settle();

    expect(spy.setInProgress).toHaveBeenCalledWith('ct_1');
  });

  it('a shipped ticket is NOT downgraded when a follow-up job is created for it', async () => {
    const eventBus = new ServerEventBus();
    const spy = subscribe(eventBus, { id: 'todo_1', status: 'deployed:env-prod', canonicalTaskId: 'ct_1' });

    await new JobCreator(makeDeps(eventBus)).createAndStart(TODO).catch(() => {});
    await settle();

    expect(spy.setInProgress).not.toHaveBeenCalled();
  });
});
