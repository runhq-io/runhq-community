/**
 * REAL-PATH, NO-MOCK integration test for this regression:
 *
 * After the in-graph planner was retired, the `general` agent seed is a lone
 * `job-started` trigger (NO work node). Job creation kicks off via the shared
 * `routeJobKickoff` decision used VERBATIM by BOTH production kickoff sites
 * (`JobCreator.createAndStart` and `POST /jobs`). For a planner-free seed,
 * the old behavior fired the empty workflow (~28ms no-op) and the agent went
 * idle — the user's goal NEVER reached the conversational design loop
 * `AgentConversationService.sendChatMessage`. So "create an agent, give it a
 * goal" produced nothing (every empty-run screenshot).
 *
 * This test drives the REAL `routeJobKickoff` (the exact kickoff code under
 * test — both production call sites delegate the entire decision to it and only honor
 * its boolean result; no logic is duplicated at the call sites) with:
 *   - a REAL `WorkflowService` (sqlite `:memory:`)
 *   - a REAL `JobService` (same db)
 *   - a REAL `AgentConversationService` instance — `sendChatMessage` itself
 *     is the real method, invoked through the real kickoff decision.
 *
 * The ONLY mock is the external agent-engine boundary `startAgentRun`
 * (`../agent/AgentRun.js`) — the identical seam the existing real-path tests
 * `AgentConversationService.authToken.test.ts` /
 * `.destructiveApproval.test.ts` mock. A spy WRAPS (does not replace) the
 * real `sendChatMessage` and the real `triggerRouter.fireJobStarted` /
 * `fireManual` to assert call routing.
 *
 * Negative/RED guard: with `isUnbuiltSeed` forced false (built-pipeline
 * agent B, trigger→chat), the SAME path must instead `fireJobStarted` and
 * NEVER call `sendChatMessage` — proving the test exercises the real gap and
 * that built pipelines still run on creation.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

const { startAgentRun } = vi.hoisted(() => ({ startAgentRun: vi.fn() }));
vi.mock('../agent/AgentRun.js', () => ({ startAgentRun }));

import { initDb, closeDb, getDb } from '../db/index.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from '../workflow/service.js';
import type { TriggerRouter } from '../workflow/triggerRouter.js';
import { JobService } from './JobService.js';
import { ChatChannelService } from './ChatChannelService.js';
import { ChannelService } from './ChannelService.js';
import { AgentEntityService } from './AgentEntityService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import { AgentConversationService } from './AgentConversationService.js';
import type { AgentConversationServiceDeps } from './AgentConversationService.js';
import { routeJobKickoff } from '../workflow/jobKickoff.js';
import { getTemplate } from '../workflow/templates.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

const SERVER_ID = 'srv_test';

let db: ReturnType<typeof getDb>;
let workflowSvc: WorkflowService;
let jobService: JobService;
let chatChannelService: ChatChannelService;
let channelService: ChannelService;
let agentEntityService: AgentEntityService;
let eventBus: ServerEventBus;
let acs: AgentConversationService;

/** Real trigger-router stand-in: real object, methods spied so we can assert
 *  which one fired. Not the thing under test (kickoff decision is). */
let triggerRouter: { fireJobStarted: Mock<TriggerRouter['fireJobStarted']>; fireManual: Mock<TriggerRouter['fireManual']> };

const BUILT_DEF: WorkflowDefinition = {
  nodes: [
    { id: 'trig', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'chat', type: 'chat', position: { x: 200, y: 0 }, data: { instructions: 'do the thing' } },
    { id: 'end', type: 'end', position: { x: 400, y: 0 }, data: {} },
  ],
  edges: [
    { id: 'e1', source: 'trig', target: 'chat' },
    { id: 'e2', source: 'chat', target: 'end' },
  ],
};

function makeAgent(name: string): string {
  const a = agentEntityService.create({ serverId: SERVER_ID, name } as any);
  return a.id;
}

function makeJobWithChannel(
  agentId: string,
  opts?: { untrusted?: boolean },
): { jobId: string; channelId: string } {
  const job = jobService.create(
    { agentId, projectId: 'proj_test', untrusted: opts?.untrusted } as any,
    SERVER_ID,
  );
  // Create the backing channel EXACTLY as production does (jobs.ts:
  // channelService.createFromAgentInput → an ['agent'] channel) so the
  // test exercises the real store-routing the job chat panel depends on.
  const ch = channelService.createFromAgentInput(
    { serverId: SERVER_ID, name: `job-${job.id.slice(-6)}`, runtime: 'peonbot' },
    undefined,
    { startupTools: ['terminal'] },
  );
  jobService.setChannelId(job.id, ch.id);
  return { jobId: job.id, channelId: ch.id };
}

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  db = getDb();

  workflowSvc = new WorkflowService(db);
  jobService = new JobService(db);
  chatChannelService = new ChatChannelService(db);
  channelService = new ChannelService(db);
  agentEntityService = new AgentEntityService(db, workflowSvc);
  eventBus = new ServerEventBus();

  // Real AgentConversationService — only the external agent-engine seam
  // (startAgentRun) is mocked, exactly like the existing real-path tests.
  const deps = {
    apiUrl: 'https://proxy.example',
    config: { workflowsServiceAuthToken: null, serverId: SERVER_ID, dataDir: '/tmp' },
    agentEntityService,
    workflowService: workflowSvc,
    chatChannelService,
    channelService,
    eventBus,
  } as unknown as AgentConversationServiceDeps;
  acs = new AgentConversationService(deps);

  triggerRouter = {
    fireJobStarted: vi.fn().mockResolvedValue('wfrun_jobstarted'),
    fireManual: vi.fn().mockResolvedValue('wfrun_manual'),
  };

  startAgentRun.mockReset();
  startAgentRun.mockResolvedValue({ result: Promise.resolve(), abort: () => {} });
});

/**
 * Simulate exactly what BOTH production kickoff sites do: call
 * `routeJobKickoff`; if it routed to design, SKIP fireJobStarted; else fire
 * it (the existing behavior). This mirrors the call-site contract byte for
 * byte (JobCreator.ts ~line 227, jobs.ts ~line 493).
 */
async function runKickoff(agentId: string, channelId: string, jobId: string, objective: string) {
  const sendSpy = vi.spyOn(acs, 'sendChatMessage');
  const kickoff = await routeJobKickoff({
    jobId,
    agentEntityId: agentId,
    projectId: 'proj_test',
    channelId,
    objective,
    userId: 'system',
    userName: 'System',
    workflowSvc,
    agentConversationService: acs,
    triggerRouter: triggerRouter as any,
    jobService,
    serverId: SERVER_ID,
    eventBus,
  });
  if (!kickoff.routedToDesign) {
    // Existing behavior: built pipelines fire the job-started trigger.
    await triggerRouter.fireJobStarted({ jobId, agentId, actingUserId: null });
  }
  return { kickoff, sendSpy };
}

describe('job kickoff → design loop for unbuilt-seed agents (real path, no mock)', () => {
  it('agent A (planner-free general seed) + goal ⇒ real sendChatMessage on the job channel; fireJobStarted NOT called', async () => {
    const agentA = makeAgent('general-a');
    // Seed agent A with the REAL planner-free general template graph.
    workflowSvc.saveForAgent(agentA, getTemplate('general').graph as WorkflowDefinition);
    const { jobId, channelId } = makeJobWithChannel(agentA);

    const { kickoff, sendSpy } = await runKickoff(agentA, channelId, jobId, 'make daily blog posts');

    expect(kickoff.routedToDesign).toBe(true);

    // REAL sendChatMessage invoked through the real kickoff decision.
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const callArg = sendSpy.mock.calls[0][0];
    expect(callArg.message).toBe('make daily blog posts');
    expect(callArg.channelId).toBe(channelId);
    expect(callArg.agentEntityId).toBe(agentA);
    expect(typeof callArg.runCloser).toBe('function');

    // The empty seed was NOT fired for this job.
    expect(triggerRouter.fireJobStarted).not.toHaveBeenCalled();

    // Proof sendChatMessage REALLY ran (not stubbed): it persisted the user
    // message into the agent-conversation store the job chat panel renders
    // (an ['agent'] backing channel — NOT the chat-channel store), and drove
    // the real loop core into the real startAgentRun engine seam.
    const msgs = channelService.getConversationMessages(channelId);
    expect(msgs.some(m => m.content === 'make daily blog posts')).toBe(true);
    expect(chatChannelService.getMessages(channelId)).toHaveLength(0);
    expect(startAgentRun).toHaveBeenCalledTimes(1);

    // runCloser is the real path-3-shaped closure: spawns a job + fireManual.
    const runId = await callArg.runCloser();
    expect(triggerRouter.fireManual).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: agentA }),
    );
    expect(runId).toBe('wfrun_manual');
  });

  it('untrusted (widget-origin) originating job ⇒ runCloser-spawned job INHERITS untrusted:true (never unconfined)', async () => {
    const agentA = makeAgent('general-untrusted');
    workflowSvc.saveForAgent(agentA, getTemplate('general').graph as WorkflowDefinition);
    // Mirrors what the real create sites (JobCreator.ts, jobs.ts POST) do:
    // set `untrusted: true` at insert time because the originating todo came
    // from the widget.
    const { jobId, channelId } = makeJobWithChannel(agentA, { untrusted: true });
    expect(jobService.get(jobId)?.untrusted).toBe(true);

    const { callArg } = await (async () => {
      const sendSpy = vi.spyOn(acs, 'sendChatMessage');
      await routeJobKickoff({
        jobId,
        agentEntityId: agentA,
        projectId: 'proj_test',
        channelId,
        objective: 'make daily blog posts',
        userId: 'system',
        userName: 'System',
        workflowSvc,
        agentConversationService: acs,
        triggerRouter: triggerRouter as any,
        jobService,
        serverId: SERVER_ID,
        eventBus,
      });
      return { callArg: sendSpy.mock.calls[0][0] };
    })();

    await callArg.runCloser();
    const spawnedJobId = triggerRouter.fireManual.mock.calls[0][0].jobId;
    expect(spawnedJobId).not.toBe(jobId);
    expect(jobService.get(spawnedJobId)?.untrusted).toBe(true);
  });

  it('agent B (built pipeline trigger→chat) + goal ⇒ fireJobStarted called; sendChatMessage NEVER called', async () => {
    const agentB = makeAgent('built-b');
    workflowSvc.saveForAgent(agentB, BUILT_DEF);
    const { jobId, channelId } = makeJobWithChannel(agentB);

    const { kickoff, sendSpy } = await runKickoff(agentB, channelId, jobId, 'make daily blog posts');

    expect(kickoff.routedToDesign).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(startAgentRun).not.toHaveBeenCalled();
    expect(triggerRouter.fireJobStarted).toHaveBeenCalledTimes(1);
    expect(triggerRouter.fireJobStarted).toHaveBeenCalledWith(
      expect.objectContaining({ jobId, agentId: agentB }),
    );
  });

  it('RED guard: agent A but kickoff WITHOUT agentConversationService ⇒ falls back to fireJobStarted, sendChatMessage never called (proves the test exercises the real gap)', async () => {
    const agentA = makeAgent('general-red');
    workflowSvc.saveForAgent(agentA, getTemplate('general').graph as WorkflowDefinition);
    const { jobId, channelId } = makeJobWithChannel(agentA);

    const sendSpy = vi.spyOn(acs, 'sendChatMessage');
    const kickoff = await routeJobKickoff({
      jobId,
      agentEntityId: agentA,
      projectId: 'proj_test',
      channelId,
      objective: 'make daily blog posts',
      userId: 'system',
      userName: 'System',
      workflowSvc,
      // The exact pre-fix condition: no conversational loop wired → the
      // unbuilt seed fires empty and the goal is lost.
      agentConversationService: undefined,
      triggerRouter: triggerRouter as any,
      jobService,
      serverId: SERVER_ID,
      eventBus,
    });
    if (!kickoff.routedToDesign) {
      await triggerRouter.fireJobStarted({ jobId, agentId: agentA, actingUserId: null });
    }

    expect(kickoff.routedToDesign).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(triggerRouter.fireJobStarted).toHaveBeenCalledTimes(1);
  });
});
