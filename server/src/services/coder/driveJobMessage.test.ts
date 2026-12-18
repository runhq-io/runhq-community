import { describe, it, expect, vi } from 'vitest';
import { driveJobMessage, type DriveJobMessageDeps } from './driveJobMessage.js';
import { JobPrivacy, NOTHING_PRIVATE } from '../privacy/JobPrivacy.js';
import Database from 'better-sqlite3';
import { RunCapacityError } from '../../workflow/resourceCaps.js';

type Job = Parameters<typeof driveJobMessage>[1]['job'];

function makeJob(over: Partial<Job> = {}): Job {
  return {
    id: 'job_1',
    channelId: 'agent_1',
    agentId: 'ae_1',
    status: 'completed',
    statusSummary: 'Task complete',
    result: 'done',
    error: null,
    archivedAt: null,
    ...over,
  } as Job;
}

function makeDeps(over: Partial<DriveJobMessageDeps> = {}) {
  const rows = new Map<string, any>();
  const jobService = {
    get: vi.fn((id: string) => rows.get(id) ?? { id }),
    updateStatus: vi.fn((id: string, status: string, fields?: Record<string, unknown>) => {
      const row = { id, status, ...fields };
      rows.set(id, row);
      return row;
    }),
    unarchive: vi.fn(() => true),
  };
  const channelService = {
    addConversationMessage: vi.fn(() => ({ id: 'm1' })),
    addChatMessage: vi.fn(() => ({ id: 'm1' })),
  };
  const triggerRouter = {
    fireChatMessage: vi.fn(async () => 'run_1' as string | null),
    fireWidgetMessage: vi.fn(async () => null as string | null),
  };
  const workflowSvc = {
    getJobWorkflow: vi.fn(() => ({ definition: { nodes: [{ id: 'trigger_cm', type: 'trigger', data: { kind: 'chat-message' } }], edges: [] } })),
    getForAgent: vi.fn(() => null),
    forkForJob: vi.fn(() => ({ definition: { nodes: [{ id: 'trigger_cm', type: 'trigger', data: { kind: 'chat-message' } }], edges: [] } })),
    saveJobWorkflow: vi.fn(),
  };
  const eventBus = { emit: vi.fn() };
  return {
    privacy: NOTHING_PRIVATE, jobService, channelService, triggerRouter, workflowSvc, eventBus,
    ...over,
  } as unknown as DriveJobMessageDeps & {
    jobService: typeof jobService;
    channelService: typeof channelService;
    triggerRouter: typeof triggerRouter;
    eventBus: typeof eventBus;
  };
}

const args = (job: Job) => ({
  job,
  instruction: 'keep going: enabled tools first',
  reopenSummary: 'Reopened by a chat message',
  conversationId: 'chat:c1',
  logTag: 'test',
  sender: { senderId: 'u1', senderName: 'Admin' },
  actingUserId: 'u1' as string | null,
  origin: 'runhq' as const,
});

describe('driveJobMessage', () => {
  it('reopens a finished job, records the message in its channel and drives the coder', async () => {
    const deps = makeDeps();

    const out = await driveJobMessage(deps, args(makeJob()));

    expect(out).toEqual({ jobId: 'job_1', channelId: 'agent_1', dispatched: true, runId: 'run_1' });
    expect(deps.jobService.updateStatus).toHaveBeenCalledWith('job_1', 'idle', {
      statusSummary: 'Reopened by a chat message',
      result: null,
      error: null,
    });
    expect(deps.channelService.addConversationMessage).toHaveBeenCalledWith(
      'agent_1', 'user', 'keep going: enabled tools first', { senderId: 'u1', senderName: 'Admin' },
    );
    expect(deps.triggerRouter.fireChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job_1',
      message: 'keep going: enabled tools first',
      origin: 'runhq',
      actor: { externalUserId: 'u1', name: 'Admin' },
    }));
  });

  it('unarchives a job it actually drove — a running coder must not be hidden from the jobs list', async () => {
    const deps = makeDeps();

    await driveJobMessage(deps, args(makeJob({ archivedAt: 1000 } as Partial<Job>)));

    expect(deps.jobService.unarchive).toHaveBeenCalledWith('job_1');
  });

  it('leaves an archived job archived when nothing was dispatched', async () => {
    const deps = makeDeps();
    (deps.triggerRouter.fireChatMessage as any).mockResolvedValue(null);
    (deps.triggerRouter.fireWidgetMessage as any).mockResolvedValue(null);

    const out = await driveJobMessage(deps, args(makeJob({ archivedAt: 1000 } as Partial<Job>)));

    expect(out.dispatched).toBe(false);
    expect(out.notDriven).toBe('not_driveable');
    expect(deps.jobService.unarchive).not.toHaveBeenCalled();
  });

  it('restores the job it reopened when no run started', async () => {
    const deps = makeDeps();
    (deps.triggerRouter.fireChatMessage as any).mockResolvedValue(null);
    (deps.triggerRouter.fireWidgetMessage as any).mockResolvedValue(null);

    await driveJobMessage(deps, args(makeJob()));

    expect(deps.jobService.updateStatus).toHaveBeenLastCalledWith('job_1', 'completed', {
      statusSummary: 'Task complete',
      result: 'done',
      error: null,
    });
  });

  it('says why nothing was dispatched when the workspace is at its run limit', async () => {
    const deps = makeDeps();
    (deps.triggerRouter.fireChatMessage as any).mockRejectedValue(new RunCapacityError());

    const out = await driveJobMessage(deps, args(makeJob()));

    expect(out).toEqual({ jobId: 'job_1', channelId: 'agent_1', dispatched: false, notDriven: 'capacity' });
  });

  it('puts nothing into a private job but its own member’s words: no reopen, no chat line, no run', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE job_privacy (job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, team_visible_at INTEGER, channel_id TEXT, launch_json TEXT); CREATE TABLE private_job_branches (branch TEXT NOT NULL, job_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (branch, job_id))');
    const privacy = new JobPrivacy(sqlite);
    privacy.makePrivate('job_1', 'charlie', 'browser');
    // Another member, the owner acting for themselves, an automation, RunHQ's own follow-up (null): all refused.
    for (const actingUserId of ['dave', 'alice', null]) {
      const deps = makeDeps({ privacy } as Partial<DriveJobMessageDeps>);
      await expect(driveJobMessage(deps, { ...args(makeJob()), actingUserId })).rejects.toMatchObject({ status: 403 });
      expect(deps.jobService.updateStatus).not.toHaveBeenCalled();
      expect(deps.channelService.addConversationMessage).not.toHaveBeenCalled();
      expect(deps.triggerRouter.fireChatMessage).not.toHaveBeenCalled();
    }
    // Readable by the team, it still takes no one's message but its member's.
    const shared = makeDeps({ privacy } as Partial<DriveJobMessageDeps>);
    await expect(driveJobMessage(shared, { ...args(makeJob()), actingUserId: 'dave' })).rejects.toMatchObject({ status: 403 });
    const own = makeDeps({ privacy } as Partial<DriveJobMessageDeps>);
    expect((await driveJobMessage(own, { ...args(makeJob()), actingUserId: 'charlie' })).dispatched).toBe(true);
  });
});
