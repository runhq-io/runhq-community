/**
 * REPRODUCTION (real-path, no-mock) for the reported bug:
 *
 *   "when I create a task and assign an agent to it, the chat log is empty"
 *   (clarified: the text never appears inside the agent chat on the left —
 *   the agent IS running, the terminal shows activity).
 *
 * Root cause under test: since commit 12628559, a job whose agent master
 * workflow is the planner-free `general` seed (the default) is kicked off
 * via `routeJobKickoff` → real `AgentConversationService.sendChatMessage`.
 * That writes the user's goal + every assistant reply ONLY to the
 * chat-channel store (`chat_channel_messages`, via `ChatChannelService`).
 *
 * But a job's backing channel is created the production way —
 * `ChannelService.createFromAgentInput` → an `['agent']` channel — and the
 * left "agent chat" panel renders the AGENT-CONVERSATION store
 * (`ChannelService.getConversationMessages`, the `messages`/`conversations`
 * tables, loaded by `loadAgentConversation` for `['agent']` channels).
 *
 * The two stores never intersect, so the panel the user looks at stays
 * empty even though the design loop really ran.
 *
 * This drives the REAL `routeJobKickoff` + REAL `sendChatMessage` with the
 * job's backing channel created EXACTLY as production creates it
 * (`createFromAgentInput`). The only mocked seam is the external
 * agent-engine boundary `startAgentRun` — identical to the sibling
 * real-path tests.
 *
 * EXPECTED (post-fix): the user's goal is visible in the agent-conversation
 * store that the left panel renders. This assertion FAILS today (RED) —
 * that failure IS the reproduction.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { startAgentRun } = vi.hoisted(() => ({ startAgentRun: vi.fn() }));
vi.mock('../agent/AgentRun.js', () => ({ startAgentRun }));

import { initDb, closeDb, getDb } from '../db/index.js';
import { WorkflowService } from '../workflow/service.js';
import { JobService } from './JobService.js';
import { ChannelService } from './ChannelService.js';
import { ChatChannelService } from './ChatChannelService.js';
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
let channelService: ChannelService;
let chatChannelService: ChatChannelService;
let agentEntityService: AgentEntityService;
let eventBus: ServerEventBus;
let acs: AgentConversationService;
let triggerRouter: { fireJobStarted: ReturnType<typeof vi.fn>; fireManual: ReturnType<typeof vi.fn> };

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  db = getDb();

  workflowSvc = new WorkflowService(db);
  jobService = new JobService(db);
  channelService = new ChannelService(db);
  chatChannelService = new ChatChannelService(db);
  agentEntityService = new AgentEntityService(db, workflowSvc);
  eventBus = new ServerEventBus();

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

describe('task + assigned agent → message must be visible in the left agent-chat panel (real path)', () => {
  it('general-seed agent assigned to a task: user goal lands in the agent-conversation store the panel renders', async () => {
    // 1. Agent on the planner-free general seed (the default for new agents).
    const agent = agentEntityService.create({ serverId: SERVER_ID, name: 'assignee' } as any);
    workflowSvc.saveForAgent(agent.id, getTemplate('general').graph as WorkflowDefinition);

    // 2. Job + backing channel created EXACTLY as production does it
    //    (jobs.ts: channelService.createFromAgentInput → an ['agent'] channel).
    const job = jobService.create({ agentId: agent.id, projectId: 'proj_test' } as any, SERVER_ID);
    const channel = channelService.createFromAgentInput(
      { serverId: SERVER_ID, name: 'assignee', runtime: 'peonbot' },
      undefined,
      { startupTools: ['terminal'] },
    );
    jobService.setChannelId(job.id, channel.id);

    // Sanity: this is an agent channel — the left panel renders such
    // channels via the agent-conversation store, NOT the chat store.
    expect(channel.enabledFeatures).toEqual(['agent']);

    // 3. The exact production kickoff (jobs.ts ~493 / JobCreator ~227).
    const kickoff = await routeJobKickoff({
      jobId: job.id,
      agentEntityId: agent.id,
      projectId: 'proj_test',
      channelId: channel.id,
      objective: 'fix the view-current-charges button',
      userId: 'system',
      userName: 'System',
      workflowSvc,
      agentConversationService: acs,
      triggerRouter: triggerRouter as any,
      jobService,
      serverId: SERVER_ID,
      eventBus,
    });
    expect(kickoff.routedToDesign).toBe(true);

    // Proof the design loop REALLY ran (engine seam hit through the real
    // sendChatMessage invoked by the real kickoff decision).
    expect(startAgentRun).toHaveBeenCalledTimes(1);

    // FIXED CONTRACT: the left "agent chat" panel renders
    // `getConversationMessages(channel.id)` for an ['agent'] channel. The
    // user's goal MUST be visible there — the design loop now persists +
    // broadcasts to the agent-conversation store like every other
    // job-kickoff path (was the bug: it wrote only the chat-channel store).
    const panelMsgs = channelService.getConversationMessages(channel.id);
    expect(panelMsgs.some(m => m.content === 'fix the view-current-charges button')).toBe(true);

    // And it does NOT leak into the chat-channel store the job panel never
    // reads (no split transcript — single canonical store, like the
    // built-pipeline `makeWorkflowChatPoster` path).
    const chatMsgs = chatChannelService.getMessages(channel.id);
    expect(chatMsgs.some(m => m.content === 'fix the view-current-charges button')).toBe(false);
  });
});
