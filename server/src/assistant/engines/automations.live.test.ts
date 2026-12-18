/**
 * Does a chat turn actually ARM what it was asked to wait for?
 *
 * The automations feature has unit tests for its store, its routes, its
 * watcher and its runner, and `server.chatAutomations.wiring.test.ts` proves
 * the joins. None of that drives a model, so none of it says the agent
 * REACHES for `create_chat_trigger` when a person asks for the plainest
 * version of the thing the feature exists for: "start this, and when it's
 * done, do the follow-up."
 *
 * This is that check, against the real `claude` CLI on the same path a
 * production chat runs on — CLI → compiled stdio shim → loopback turn route →
 * `TurnRegistry` → the turn's `call` → the real `AssistantToolRegistry` over a
 * real `ChatAutomationService`. Client actions (`create_job`) are answered the
 * way a browser would answer them, because the job id the trigger must name
 * comes back in that result.
 *
 * Live: excluded from the default suite, needs a logged-in `claude`, and needs
 * `pnpm build` first (the CLI spawns the COMPILED shim):
 *   cd server && pnpm build && pnpm exec vitest run src/assistant/engines/automations.live.test.ts
 *
 * NOT DETERMINISTIC, and honest about it: measured over ~15 runs of the
 * "merge when done" turn, the model arms roughly 9 times in 10. A single red
 * run is a coin, not a regression — re-run it before believing it, and only
 * chase a rate that has actually moved.
 *
 * The fixture is a COMPLETE workspace on purpose. Three times while this file
 * was being written, a missing piece produced a convincing fake bug: no deploy
 * module and the agent navigates to Settings to ask a human for an environment
 * id; no git module and it asks for the PR number; `github: null` and it says
 * GitHub is not linked. Worst of all, a bare `{ summary: 'Done' }` for an
 * unmodelled action made `resolve_pull_request_conflicts` read as FINISHED, so
 * the model merged the PR on the spot — a "premature merge" that was the rig's
 * lie, not the product's. Hence `CLIENT_RESULTS`: an action this file has not
 * modelled fails and names itself rather than answering "Done".
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { serve, type ServerType } from '@hono/node-server';
import {
  ASSISTANT_CLIENT_TOOL_NAMES,
  ASSISTANT_UNATTENDED_TOOL_NAMES,
  type ChatAutomation,
  type Job,
} from '@runhq/server-protocol';
import { registerInternalAssistantTurnRoute } from '../../http/routes/assistant-turn-tools.js';
import { ClaudeCodeSessionManager } from '../../services/ClaudeCodeSessionManager.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { ChatAutomationService } from '../../services/ChatAutomationService.js';
import { TurnRegistry } from '../mcp/TurnRegistry.js';
import { AssistantToolRegistry, type AssistantCaller, type AssistantWorkspaceReads } from '../AssistantToolRegistry.js';
import { buildModules, renderModuleDescriptions } from '../modules/index.js';
import { buildSystemPrompt } from '../prompt.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { ChatAutomationRunner } from '../../services/ChatAutomationRunner.js';
import { ChatTriggerWatcher } from '../../services/ChatTriggerWatcher.js';
import { ClaudeSessionEngine } from './ClaudeSessionEngine.js';
import type { EngineTurn } from './AssistantEngine.js';

const SHIM_PATH = fileURLToPath(new URL('../../../dist/assistant/mcp/stdioBridge.js', import.meta.url));
const PER_TEST_TIMEOUT_MS = 480_000;
const PER_TURN_TIMEOUT_MS = 200_000;
const AGENT_ID = 'ag-automations-live';
const SERVER_ID = 's1';
const PROJECT_ID = 'p1';
const CALLER: AssistantCaller = { userId: 'u1', userName: 'alice', isOwner: true };

/** The job the faked browser starts — the id every trigger in here must name. */
const NEW_JOB_ID = 'job_newly_started';

/** The branch and pull request the running job is working on, as the reported chat had. */
const BRANCH = 'ticket-e0000051';
const PR_NUMBER = 143;

/** The project's GitHub link: without one the git module refuses every read. */
const GITHUB = { repoOwner: 'acme', repoName: 'widget', installationId: 1, defaultBranch: 'main' };

const workspaceReads = (channelId: () => string): AssistantWorkspaceReads => ({
  serverName: () => 'Acme',
  listProjects: () => [{ id: PROJECT_ID, serverId: SERVER_ID, name: 'Widget', baseBranch: 'main', github: GITHUB } as never],
  getProject: (id) => (id === PROJECT_ID ? ({ id: PROJECT_ID, name: 'Widget', baseBranch: 'main', github: GITHUB } as never) : null),
  listTasks: async () => [{ id: 't1', title: 'Fix login redirect loop', status: 'pending', projectId: PROJECT_ID, channelId: 'todo1', createdAt: 1 } as never],
  listJobs: () => [{ id: 'job_running', name: 'Fix login redirect loop', status: 'working', projectId: PROJECT_ID, gitBranch: BRANCH } as never],
  getChannel: (id) => (id === channelId() ? ({ id, name: 'agent-chat', projectId: PROJECT_ID } as never) : null),
  roomMessages: () => [],
  memberName: () => undefined,
  hasServerPermission: () => true,
  hasChannelPermission: () => true,
});

/** The cloud is not what is under test here: every read is a plain 404. */
const cloudFetch: typeof fetch = async () => new Response(JSON.stringify({ error: 'project_not_found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });

/** What the browser answers for the actions this turn may take. */
const CLIENT_RESULTS: Record<string, unknown> = {
  create_job: { summary: 'Started job "Fix login redirect loop"', jobId: NEW_JOB_ID, name: 'Fix login redirect loop', projectId: PROJECT_ID, projectName: 'Widget' },
  create_task: { summary: 'Created task', taskId: 't_new', projectId: PROJECT_ID },
  navigate: { summary: 'Opened the page', path: '/server/s1/…' },
  deploy_project: { summary: 'Deploying to staging', recordId: 'd_1', environmentName: 'staging', outcome: 'running' },
  merge_pull_request: { summary: `Merged pull request #${PR_NUMBER}`, merged: true, prNumber: PR_NUMBER, projectId: PROJECT_ID },
  // The real contract (assistantClientTools.resolve_pull_request_conflicts):
  // it STARTS a coder job and hands back its id. A stub that says "done"
  // instead makes the model merge on the spot — which is a lie the rig told,
  // not a bug in the product.
  resolve_pull_request_conflicts: {
    summary: `Started resolving conflicts on PR #${PR_NUMBER}`,
    projectId: PROJECT_ID, number: PR_NUMBER, title: 'add newbie friendly tutorial mode',
    jobId: 'job_running', channelId: 'ch_job_running', branch: BRANCH, baseBranch: 'main',
  },
};

describe.sequential('a chat arms what it was asked to wait for (live claude)', () => {
  const registry = new TurnRegistry();
  let server: ServerType | undefined;
  let serverUrl = '';
  let cwd = '';
  let manager: ClaudeCodeSessionManager | undefined;
  let inheritedClaudeCode: string | undefined;

  let automations: ChatAutomationService;
  let channelId = '';
  let tools: AssistantToolRegistry;
  let modulesText = '';
  /** Every tool the model called, in order — server and client alike. */
  let called: string[] = [];

  beforeAll(async () => {
    if (!existsSync(SHIM_PATH)) {
      throw new Error(`Compiled MCP shim not found at ${SHIM_PATH} — run \`cd server && pnpm build\` first.`);
    }
    inheritedClaudeCode = process.env.CLAUDECODE;
    delete process.env.CLAUDECODE;

    const app = new Hono();
    registerInternalAssistantTurnRoute(app, registry);
    const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    server = s;
    await new Promise<void>((resolve, reject) => { s.once('listening', resolve); s.once('error', reject); });
    serverUrl = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;

    cwd = await mkdtemp(path.join(os.tmpdir(), 'runhq-automations-live-'));
    manager = new ClaudeCodeSessionManager({ claudeBin: process.env.RUNHQ_CLAUDE_BIN || 'claude', defaultCwd: cwd });
  });

  afterAll(async () => {
    if (inheritedClaudeCode !== undefined) process.env.CLAUDECODE = inheritedClaudeCode;
    if (manager) for (const session of manager.getSessionsForAgent(AGENT_ID)) await manager.close(session.id, 'suite over');
    const s = server;
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    channelId = new ChatChannelService(db).createChannel(SERVER_ID, 'agent-chat').id;
    automations = new ChatAutomationService(db, SERVER_ID);
    // A COMPLETE workspace, not just the module under test. A follow-up that
    // deploys needs the environment ids; one that merges needs the pull
    // request. A rig missing either sends the agent to a settings page to ask
    // a person for an id — which looks exactly like the bug and is not it.
    const modules = buildModules({
      chatAutomationService: automations,
      projectService: {
        get: (id: string) => (id === PROJECT_ID
          ? ({ id: PROJECT_ID, name: 'Widget', baseBranch: 'main', github: GITHUB, startingFolder: '/tmp/widget', deployConfig: { environments: [{ id: 'env_staging', name: 'staging', branch: 'main' }] } } as never)
          : null),
      },
      projectRepoService: {
        getStatus: async () => ({ branch: BRANCH, ahead: 0, behind: 2, staged: [], unstaged: [], untracked: [] } as never),
        listCommits: async () => [],
        getBlob: async () => null as never,
      },
      listPullRequests: async () => [{
        number: PR_NUMBER,
        title: 'add newbie friendly tutorial mode',
        state: 'open',
        isDraft: false,
        author: 'claude',
        headRef: BRANCH,
        headSha: 'e4b5bd88',
      } as never],
      prAuditService: { listForProject: () => [] },
      searchProjectFiles: async () => ({ matches: [], truncated: false }),
    });
    modulesText = renderModuleDescriptions(modules);
    tools = new AssistantToolRegistry(workspaceReads(() => channelId), {
      serverId: SERVER_ID,
      modules,
    });
    called = [];
    room = { sessionId: null };
  });

  afterEach(() => { closeDb(); });

  /** The room's remembered claude session, so a second turn continues the first. */
  let room: { sessionId: string | null } = { sessionId: null };

  /** One room turn, with the browser's answers stubbed and the chat's id carried into every server tool. */
  function turnFor(turnId: string, question: string, onScreen: 'jobs' | 'running_job'): EngineTurn {
    const system = buildSystemPrompt({
      serverName: 'Acme',
      modules: modulesText,
      requester: { userId: 'u1', userName: 'alice', isOwner: true, isAdmin: true },
      context: onScreen === 'jobs'
        ? { view: { kind: 'project_tab', projectId: PROJECT_ID, tab: 'jobs' }, label: 'Widget › Jobs', projectName: 'Widget' }
        : { view: { kind: 'job', projectId: PROJECT_ID, jobId: 'job_running' }, label: 'Fix login redirect loop', projectName: 'Widget', jobName: 'Fix login redirect loop' },
      room: { channelId, name: 'agent-chat', projectId: PROJECT_ID },
      agent: { id: AGENT_ID, name: 'Suha', character: 'woman', systemPrompt: null, model: null, starterTemplate: 'general' },
      engine: 'claude',
    });
    return {
      turnId,
      system,
      messages: [{ role: 'user', content: `Room transcript (oldest first; the last line is the message you are answering):\n[alice] ${question}\n\nMessage from alice: ${question}` }],
      tools: tools.definitions(),
      call: async (name, input) => {
        called.push(name);
        if (ASSISTANT_CLIENT_TOOL_NAMES.has(name)) {
          // A bare "Done" for a tool this rig has not modelled is how a live
          // test invents its own bug: an action that really STARTS something
          // reads as an action that FINISHED it, and the model acts on that.
          // An unmodelled action fails loudly and names itself instead.
          const result = CLIENT_RESULTS[name];
          if (!result) return { ok: false, result: { error: `This rig has no result for the action \`${name}\` — add one to CLIENT_RESULTS with the shape assistantClientTools returns.` } };
          return { ok: true, result };
        }
        const r = await tools.runServerTool(name, input, CALLER, 'tok', channelId);
        return { ok: r.ok, result: r.result };
      },
      emit: () => {},
      attachments: [],
      sessionId: room.sessionId,
      rememberSession: (id) => { room.sessionId = id; },
      cwd: null,
      signal: new AbortController().signal,
    };
  }

  /**
   * ONE engine for the suite, as `server.ts` holds one per agent
   * (`claudeSessionEngines`): an engine built per turn would not know the
   * process it opened on the previous turn and would refuse the second turn as
   * "open elsewhere".
   */
  let held: ClaudeSessionEngine | undefined;
  function engine(): ClaudeSessionEngine {
    if (held) return held;
    held = new ClaudeSessionEngine({
      manager: manager!,
      agentId: AGENT_ID,
      model: 'claude-sonnet-4-6',
      registry,
      serverUrl,
      shimPath: SHIM_PATH,
      fallbackCwd: cwd,
      timeoutMs: PER_TURN_TIMEOUT_MS,
    });
    return held;
  }

  const armedTriggers = (): ChatAutomation[] => automations.list(channelId).filter((a) => a.kind === 'trigger' && a.enabled);

  it('"start it, and when the job is done deploy to staging" arms job.finished on the job it just started', async () => {
    const question = 'start a job on this project to fix the login redirect loop, and when that job is done, deploy it to staging';
    const { reply } = await engine().run(turnFor('live-arm-1', question, 'jobs'));
    const armed = armedTriggers();
    // eslint-disable-next-line no-console
    console.log(`[live arm] tools: ${called.join(' → ') || '(none)'}\n[live arm] armed: ${JSON.stringify(armed)}\n[live arm] reply: ${reply}`);

    expect(called, 'it never started the job').toContain('create_job');
    expect(armed, 'it started the job but armed nothing to carry on when it lands').toHaveLength(1);
    expect(armed[0].trigger?.event).toBe('job.finished');
    expect(armed[0].trigger?.scope.jobId).toBe(NEW_JOB_ID);
    expect(armed[0].instruction.toLowerCase()).toMatch(/deploy|staging/);
  }, PER_TEST_TIMEOUT_MS);

  it('"tell me when this job finishes" arms job.finished on the job on screen', async () => {
    const question = 'when this job finishes, tell me how it went';
    const { reply } = await engine().run(turnFor('live-arm-2', question, 'running_job'));
    const armed = armedTriggers();
    // eslint-disable-next-line no-console
    console.log(`[live arm] tools: ${called.join(' → ') || '(none)'}\n[live arm] armed: ${JSON.stringify(armed)}\n[live arm] reply: ${reply}`);

    expect(armed, 'it promised to report back but armed nothing').toHaveLength(1);
    expect(armed[0].trigger?.event).toBe('job.finished');
    expect(armed[0].trigger?.scope.jobId).toBe('job_running');
  }, PER_TEST_TIMEOUT_MS);

  /**
   * Regression: "merge when done resolving conflicts" was answered with "Your
   * standing instruction is noted … say the word when you see the push land".
   * Nothing was noted — that build predated this feature, so there was no
   * trigger to arm and the agent improvised a promise it could not keep.
   *
   * With the tool present, a conditional ask has exactly one correct shape: a
   * trigger armed on the job, in the turn that accepted the instruction.
   */
  it('"merge when done resolving conflicts" arms the merge on the job, instead of promising it', async () => {
    const question = 'merge when done resolving conflicts';
    const { reply } = await engine().run(turnFor('live-arm-4', question, 'running_job'));
    const armed = armedTriggers();
    // eslint-disable-next-line no-console
    console.log(`[live arm] tools: ${called.join(' \u2192 ') || '(none)'}\n[live arm] armed: ${JSON.stringify(armed)}\n[live arm] reply: ${reply}`);

    expect(armed, 'the standing instruction was accepted but nothing was armed to keep it').toHaveLength(1);
    expect(armed[0].trigger?.event).toBe('job.finished');
    expect(armed[0].trigger?.scope.jobId).toBe('job_running');
    expect(armed[0].instruction.toLowerCase()).toMatch(/merge/);
  }, PER_TEST_TIMEOUT_MS);

  /**
   * The ticket's own words, and the shape a real conversation takes: the ask
   * names no id and no follow-up, so the agent asks its one question — and the
   * TURN AFTER THE ANSWER is the one that has to arm the trigger.
   *
   * That second turn runs on the room's remembered claude session, which is
   * where this can go wrong in a way one-shot tests never see: the process has
   * been alive since before the answer, and what it can still reach for is
   * whatever the turn hands it.
   */
  it('the ask, then the answer: the follow-up turn arms job.finished on the job', async () => {
    const first = await engine().run(turnFor('live-arm-3a', 'can you set up a trigger for the job getting done and doing the follow up', 'jobs'));
    // eslint-disable-next-line no-console
    console.log(`[live arm] turn 1 tools: ${called.join(' \u2192 ') || '(none)'}\n[live arm] turn 1 reply: ${first.reply}`);
    expect(room.sessionId, 'the room remembered no session to continue').toBeTruthy();

    called = [];
    const second = await engine().run(turnFor('live-arm-3b', 'yes — when it finishes, deploy it to staging', 'jobs'));
    const armed = armedTriggers();
    // eslint-disable-next-line no-console
    console.log(`[live arm] turn 2 tools: ${called.join(' \u2192 ') || '(none)'}\n[live arm] armed: ${JSON.stringify(armed)}\n[live arm] turn 2 reply: ${second.reply}`);

    expect(armed, 'the answer was acknowledged but nothing was armed').toHaveLength(1);
    expect(armed[0].trigger?.event).toBe('job.finished');
    expect(armed[0].trigger?.scope.jobId).toBe('job_running');
    expect(armed[0].instruction.toLowerCase()).toMatch(/deploy|staging/);
  }, PER_TEST_TIMEOUT_MS);


  /**
   * The whole chain, on the row the MODEL wrote.
   *
   * Arming a plausible-looking row proves nothing: a trigger the model
   * authored can carry a scope or a `match.statuses` the watcher will never
   * produce, and it would sit there enabled and silent forever. So this takes
   * the row from the turn above, puts a REAL `job:change` on a REAL
   * `ServerEventBus`, and lets the REAL `ChatTriggerWatcher` decide whether it
   * matches — then the REAL `ChatAutomationRunner` turns that into the
   * unattended turn, which has to actually merge.
   *
   * model arms → job completes → watcher matches → runner fires → merge.
   */
  it('the trigger the model armed fires on a real job completion, and the merge happens', async () => {
    // 1. The model arms it, from the reported message.
    const arming = await engine().run(turnFor('live-e2e-arm', 'merge when done resolving conflicts', 'running_job'));
    // eslint-disable-next-line no-console
    console.log(`[live e2e] arming tools: ${called.join(' \u2192 ') || '(none)'}\n[live e2e] arming reply: ${arming.reply}`);
    const armed = armedTriggers();
    expect(armed, 'nothing was armed, so there is no chain to test').toHaveLength(1);
    const armedId = armed[0].id;
    // eslint-disable-next-line no-console
    console.log(`[live e2e] armed by the model: ${JSON.stringify(armed[0].trigger)}`);

    // 2. The real runner, whose unattended turn is the real engine.
    called = [];
    let turnDone: () => void = () => {};
    const ranTheTurn = new Promise<void>((resolve) => { turnDone = resolve; });
    const posted: string[] = [];
    const runner = new ChatAutomationRunner({
      automations,
      postSystemMessage: (_id, content) => { posted.push(content); },
      runUnattendedTurn: async ({ channelId: id, text }) => {
        expect(id).toBe(channelId);
        const base = turnFor('live-e2e-fire', text, 'running_job');
        // No browser: exactly what `definitions({ unattended: true })` offers.
        const fired: EngineTurn = {
          ...base,
          messages: [{ role: 'user', content: text }],
          tools: tools.definitions().filter((d) => !ASSISTANT_CLIENT_TOOL_NAMES.has(d.name) || ASSISTANT_UNATTENDED_TOOL_NAMES.has(d.name)),
        };
        const { reply } = await engine().run(fired);
        // eslint-disable-next-line no-console
        console.log(`[live e2e] fired turn text:\n${text}\n[live e2e] tools: ${called.join(' \u2192 ')}\n[live e2e] reply: ${reply}`);
        turnDone();
        return { status: 'done', reply };
      },
    });

    // 3. The real watcher on the real bus.
    const bus = new ServerEventBus();
    const watcher = new ChatTriggerWatcher({ bus, serverId: SERVER_ID, automations, runner });
    watcher.start();

    try {
      // 4. The job finishes — the event the workspace really emits.
      const finished = {
        id: 'job_running',
        serverId: SERVER_ID,
        projectId: PROJECT_ID,
        name: 'Fix login redirect loop',
        status: 'completed',
        gitBranch: BRANCH,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as Job;
      bus.emit('job:change', finished, 'updated');

      await withTimeout(ranTheTurn, 'the job finished but the automation never took its turn');
    } finally {
      watcher.stop();
    }

    // 5. The follow-up actually happened, and the one-shot spent itself.
    expect(called, 'the automation fired but never merged').toContain('merge_pull_request');
    expect(posted[0], 'the room was not told why the agent woke up').toMatch(/Trigger fired/);
    const after = automations.get(armedId)!;
    expect(after.fireCount).toBe(1);
    expect(after.lastError).toBeNull();
    expect(after.enabled, 'a once-trigger must disarm itself after firing').toBe(false);
  }, PER_TEST_TIMEOUT_MS);

});

/** Fails with a sentence rather than a vitest timeout, so a silent chain says which link went quiet. */
function withTimeout(promise: Promise<void>, message: string, ms = PER_TURN_TIMEOUT_MS): Promise<void> {
  return Promise.race([
    promise,
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error(message)), ms).unref?.()),
  ]);
}
