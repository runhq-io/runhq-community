import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { initDb, getDb, closeDb } from '../../db/index.js';
import {
  agentEntities,
  agentWorkflows,
  chatChannels,
  operatorAgents,
  operatorApprovals,
  operatorSummaries,
  operatorTurns,
  operatorUserQuestions,
} from '../../db/schema.js';
import { ids } from '@runhq/server-shared';
import { OperatorApprovalService } from '../../operator/approvalService.js';
import { OperatorQuestionService } from '../../operator/OperatorQuestionService.js';
import { OperatorMemoryService } from '../../operator/OperatorMemoryService.js';
import type { OperatorService } from '../../operator/OperatorService.js';
import { ChannelService } from '../../services/ChannelService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { createOperatorRoutes } from './operator.js';
import type { Config } from '../../config.js';
import type { RoleService } from '../../services/RoleService.js';
import type { Variables } from './deps.js';

const TEST_SERVER_ID = 'srv_test';

function makeConfig(authMode: 'none' | 'token' = 'none'): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: TEST_SERVER_ID,
    serverName: 'Test',
    authMode,
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: './data',
    apiUrl: null,
    anthropicApiKey: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    version: '0.1.0',
    flags: { WORKFLOWS_V1: true },
    workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
  };
}

function makeRoleService(allow: boolean): RoleService {
  return {
    resolveAgentPermissions: vi.fn(() =>
      allow ? { interact_agent: true, administrator: false } : {},
    ),
    hasAgentPermission: vi.fn(() => allow),
    hasServerPermission: vi.fn(() => allow),
    hasPermission: vi.fn(() => allow),
    listRoles: vi.fn(() => []),
    getAllUserRoleAssignments: vi.fn(() => []),
    filterVisibleAgents: vi.fn((_, __, agents) => agents),
    filterVisibleChannels: vi.fn((_, __, channels) => channels),
    filterVisibleUnifiedChannels: vi.fn((_, __, channels) => channels),
    computeAdminSet: vi.fn(() => new Set()),
    setAdminChangeListener: vi.fn(),
    getEveryoneRole: vi.fn(() => null),
    getUserRoles: vi.fn(() => []),
  } as unknown as RoleService;
}

/**
 * Seed an agent + workflow + channel + operator agent + turn + pending
 * approval. Returns the channelId, turnId, and approvalId.
 */
function seedPendingApproval(): { channelId: string; turnId: string; approvalId: string; workflowId: string } {
  const db = getDb();
  const now = Date.now();
  const channelId = ids.chatChannel();
  const agentId = channelId; // 1:1
  const workflowId = ids.workflow();
  const operatorId = ids.operatorAgent();
  const turnId = ids.operatorTurn();
  const approvalId = ids.operatorApproval();

  db.insert(chatChannels).values({
    id: channelId,
    serverId: TEST_SERVER_ID,
    type: 'chat',
    name: 'T',
    createdAt: new Date(),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any).run();

  db.insert(agentEntities).values({
    id: agentId,
    serverId: TEST_SERVER_ID,
    name: 'A',
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any).run();

  db.insert(agentWorkflows).values({
    id: workflowId,
    agentId,
    version: 1,
    definition: JSON.stringify({
      nodes: [
        {
          id: 'trig',
          type: 'trigger',
          position: { x: 0, y: 0 },
          data: { kind: 'job-started' },
        },
      ],
      edges: [],
    }),
    createdAt: now,
    updatedAt: now,
  }).run();

  db.insert(operatorAgents).values({
    id: operatorId,
    channelId,
    workflowId,
    model: 'claude-opus-4-7',
    thinkingBudget: 4096,
    createdAt: now,
    updatedAt: now,
  }).run();

  db.insert(operatorTurns).values({
    id: turnId,
    operatorId,
    channelId,
    userMessageId: ids.msg(),
    phase: 'awaiting_approval',
    status: 'completed',
    startedAt: now,
  }).run();

  db.insert(operatorApprovals).values({
    id: approvalId,
    turnId,
    channelId,
    workflowId,
    baseVersion: 1,
    patchJson: JSON.stringify({
      baseVersion: 1,
      ops: [{ kind: 'remove_node', nodeId: 'trig' }],
    }),
    diffSummary: 'remove_node trig',
    cardMessageId: ids.msg(),
    status: 'pending',
    createdAt: now,
    expiresAt: now + 24 * 60 * 60 * 1000,
  }).run();

  return { channelId, turnId, approvalId, workflowId };
}

interface AppFixture {
  app: Hono<{ Variables: Variables }>;
  approvalService: OperatorApprovalService;
  resumeMock: ReturnType<typeof vi.fn>;
}

function makeApp(allow: boolean = true, userId: string = 'user_1'): AppFixture {
  const db = getDb();
  const approvalService = new OperatorApprovalService(db);
  const resumeMock = vi.fn().mockResolvedValue(undefined);
  const operatorService = {
    resumeTurnAfterApproval: resumeMock,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as unknown as OperatorService;
  const wrapped = new Hono<{ Variables: Variables }>();
  // Inject an auth-context middleware so c.get('userId') resolves to the
  // expected value without spinning up the real bearer-token middleware.
  wrapped.use('*', async (c, next) => {
    c.set('userId', userId);
    c.set('userName', 'User');
    c.set('userEmail', null);
    c.set('isOwner', false);
    await next();
  });
  wrapped.route(
    '',
    createOperatorRoutes({
      config: makeConfig(allow ? 'none' : 'token'),
      roleService: makeRoleService(allow),
      approvalService,
      operatorService,
    }),
  );
  return { app: wrapped, approvalService, resumeMock };
}

describe('operator routes — approval resolution', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('POST /operator/approvals/:id/approve transitions to approved and triggers resume', async () => {
    const { approvalId } = seedPendingApproval();
    const { app, approvalService, resumeMock } = makeApp(true, 'user_alice');

    const res = await app.request(`/operator/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });

    const row = approvalService.getById(approvalId);
    expect(row?.status).toBe('approved');
    expect(row?.approvedBy).toBe('user_alice');
    expect(row?.resolvedAt).not.toBeNull();

    expect(resumeMock).toHaveBeenCalledWith(approvalId);
  });

  it('POST /operator/approvals/:id/reject transitions to rejected and triggers resume', async () => {
    const { approvalId } = seedPendingApproval();
    const { app, approvalService, resumeMock } = makeApp(true, 'user_bob');

    const res = await app.request(`/operator/approvals/${approvalId}/reject`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });

    const row = approvalService.getById(approvalId);
    expect(row?.status).toBe('rejected');
    expect(row?.approvedBy).toBe('user_bob');

    expect(resumeMock).toHaveBeenCalledWith(approvalId);
  });

  it('returns 404 for unknown approval id', async () => {
    seedPendingApproval();
    const { app } = makeApp(true);

    const res = await app.request('/operator/approvals/unknown-id/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/not found/i);
  });

  it('returns 403 when caller lacks interact_agent on the channel', async () => {
    const { approvalId } = seedPendingApproval();
    const { app, approvalService, resumeMock } = makeApp(false, 'user_intruder');

    const res = await app.request(`/operator/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    // Approval must remain pending — the deny path runs before the
    // approve transition.
    const row = approvalService.getById(approvalId);
    expect(row?.status).toBe('pending');
    expect(resumeMock).not.toHaveBeenCalled();
  });

  it('returns 409 when the approval has already been resolved', async () => {
    const { approvalId } = seedPendingApproval();
    const { app, approvalService } = makeApp(true, 'user_alice');
    // First approve transitions to approved.
    approvalService.approve(approvalId, 'user_alice');
    // Second attempt should 409.
    const res = await app.request(`/operator/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
  });
});

/**
 * M8 D15 — `POST /operator/questions/:id/answer`.
 *
 * Mirrors the approval-resolution suite above: real DB + real
 * `OperatorQuestionService` (so the row-level state machine and option
 * validation paths are exercised end-to-end), but a mocked `OperatorService`
 * whose only role is to receive the fire-and-forget `resumeTurn` call —
 * spinning up the full operator loop here would require Anthropic + workflow
 * fixtures that are out of scope for an HTTP-route test.
 */

/**
 * Seed an operator turn with phase `awaiting_user` and create a single
 * pending question row on it. Returns the IDs needed by the route tests.
 */
async function seedPendingQuestion(opts?: {
  options?: string[];
  multiselect?: boolean;
}): Promise<{
  channelId: string;
  turnId: string;
  questionId: string;
  channelService: ChannelService;
  questionService: OperatorQuestionService;
}> {
  const db = getDb();
  const now = Date.now();
  const channelId = ids.chatChannel();
  const agentId = channelId;
  const workflowId = ids.workflow();
  const operatorId = ids.operatorAgent();
  const turnId = ids.operatorTurn();

  db.insert(chatChannels).values({
    id: channelId,
    serverId: TEST_SERVER_ID,
    type: 'chat',
    name: 'Q',
    createdAt: new Date(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any).run();

  db.insert(agentEntities).values({
    id: agentId,
    serverId: TEST_SERVER_ID,
    name: 'A',
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any).run();

  db.insert(agentWorkflows).values({
    id: workflowId,
    agentId,
    version: 1,
    definition: JSON.stringify({ nodes: [], edges: [] }),
    createdAt: now,
    updatedAt: now,
  }).run();

  db.insert(operatorAgents).values({
    id: operatorId,
    channelId,
    workflowId,
    model: 'claude-opus-4-7',
    thinkingBudget: 4096,
    createdAt: now,
    updatedAt: now,
  }).run();

  // Turn must already be in `awaiting_user` for resumeTurn semantics, but
  // the HTTP route itself does not inspect the phase — the question
  // service is the only writer to operator_user_questions. We still set
  // phase=awaiting_user to mirror reality.
  db.insert(operatorTurns).values({
    id: turnId,
    operatorId,
    channelId,
    userMessageId: ids.msg(),
    phase: 'awaiting_user',
    status: 'running',
    startedAt: now,
  }).run();

  const channelService = new ChannelService(db);
  const questionService = new OperatorQuestionService(db, channelService);
  const q = await questionService.createQuestion({
    turnId,
    channelId,
    question: 'pick one',
    options: opts?.options,
    multiselect: opts?.multiselect ?? false,
    blocking: true,
  });

  return { channelId, turnId, questionId: q.id, channelService, questionService };
}

interface QuestionAppFixture {
  app: Hono<{ Variables: Variables }>;
  questionService: OperatorQuestionService;
  resumeTurnMock: ReturnType<typeof vi.fn>;
}

function makeQuestionApp(
  questionService: OperatorQuestionService,
  allow: boolean = true,
  userId: string = 'user_1',
): QuestionAppFixture {
  const db = getDb();
  const approvalService = new OperatorApprovalService(db);
  const resumeTurnMock = vi.fn().mockResolvedValue(undefined);
  const operatorService = {
    resumeTurn: resumeTurnMock,
    resumeTurnAfterApproval: vi.fn().mockResolvedValue(undefined),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as unknown as OperatorService;
  const wrapped = new Hono<{ Variables: Variables }>();
  wrapped.use('*', async (c, next) => {
    c.set('userId', userId);
    c.set('userName', 'User');
    c.set('userEmail', null);
    c.set('isOwner', false);
    await next();
  });
  wrapped.route(
    '',
    createOperatorRoutes({
      config: makeConfig(allow ? 'none' : 'token'),
      roleService: makeRoleService(allow),
      approvalService,
      operatorService,
      questionService,
    }),
  );
  return { app: wrapped, questionService, resumeTurnMock };
}

describe('operator routes — question resolution', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('POST /operator/questions/:id/answer marks the row answered and triggers resumeTurn', async () => {
    const seeded = await seedPendingQuestion({ options: ['a', 'b'] });
    const { app, resumeTurnMock } = makeQuestionApp(seeded.questionService, true, 'user_alice');

    const res = await app.request(`/operator/questions/${seeded.questionId}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'a' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.question.id).toBe(seeded.questionId);
    expect(body.question.status).toBe('answered');
    expect(body.question.answer).toBe('a');

    // Source-of-truth row matches the response.
    const row = seeded.questionService.getById(seeded.questionId);
    expect(row?.status).toBe('answered');
    expect(row?.answer).toBe('a');
    expect(row?.resolvedAt).not.toBeNull();

    // resumeTurn was invoked with the turnId and the original answer.
    expect(resumeTurnMock).toHaveBeenCalledWith(seeded.turnId, { answer: 'a' });
  });

  it('returns 400 with validation details when body is missing answer', async () => {
    const seeded = await seedPendingQuestion();
    const { app, resumeTurnMock } = makeQuestionApp(seeded.questionService);

    const res = await app.request(`/operator/questions/${seeded.questionId}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/invalid body/i);
    expect(body.details).toBeDefined();
    expect(resumeTurnMock).not.toHaveBeenCalled();

    // Row remains pending.
    expect(seeded.questionService.getById(seeded.questionId)?.status).toBe('pending');
  });

  it('returns 400 when the answer is not in the option set', async () => {
    const seeded = await seedPendingQuestion({ options: ['a', 'b'] });
    const { app, resumeTurnMock } = makeQuestionApp(seeded.questionService);

    const res = await app.request(`/operator/questions/${seeded.questionId}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'c' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/not in option set/i);
    expect(resumeTurnMock).not.toHaveBeenCalled();
    expect(seeded.questionService.getById(seeded.questionId)?.status).toBe('pending');
  });

  it('returns 400 when answer shape does not match the multiselect flag', async () => {
    // multiselect=true expects an array; submitting a string violates the
    // shape invariant and the service throws a plain Error → 400.
    const seeded = await seedPendingQuestion({ multiselect: true, options: ['a', 'b'] });
    const { app, resumeTurnMock } = makeQuestionApp(seeded.questionService);

    const res = await app.request(`/operator/questions/${seeded.questionId}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'a' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/multiselect/i);
    expect(resumeTurnMock).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown question id', async () => {
    const seeded = await seedPendingQuestion();
    const { app, resumeTurnMock } = makeQuestionApp(seeded.questionService);

    const res = await app.request('/operator/questions/qu_nonexistent/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'x' }),
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/not found/i);
    expect(resumeTurnMock).not.toHaveBeenCalled();
  });

  it('returns 409 when the question has already been answered', async () => {
    const seeded = await seedPendingQuestion({ options: ['a', 'b'] });
    const { app, resumeTurnMock } = makeQuestionApp(seeded.questionService, true, 'user_alice');

    // First answer wins.
    await seeded.questionService.answerQuestion(seeded.questionId, 'a', 'user_alice');

    const res = await app.request(`/operator/questions/${seeded.questionId}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'b' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/already resolved/i);
    // resumeTurn should not have been triggered by the duplicate POST.
    expect(resumeTurnMock).not.toHaveBeenCalled();
  });

  it('returns 409 when the question has expired', async () => {
    const seeded = await seedPendingQuestion({ options: ['a', 'b'] });
    const db = getDb();
    // Force the row into `expired` directly — exercises the
    // QuestionExpiredError → 409 mapping without needing a custom clock.
    db.update(operatorUserQuestions)
      .set({ status: 'expired' })
      .where(eq(operatorUserQuestions.id, seeded.questionId))
      .run();

    const { app, resumeTurnMock } = makeQuestionApp(seeded.questionService);
    const res = await app.request(`/operator/questions/${seeded.questionId}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'a' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    // The service distinguishes `expired` from `answered` — both map to 409,
    // but the message text differs. We assert the broad family here.
    expect(body.error).toMatch(/already resolved|expired/i);
    expect(resumeTurnMock).not.toHaveBeenCalled();
  });

  it('returns 403 when caller lacks interact_agent on the channel', async () => {
    const seeded = await seedPendingQuestion({ options: ['a', 'b'] });
    const { app, resumeTurnMock } = makeQuestionApp(seeded.questionService, false, 'user_intruder');

    const res = await app.request(`/operator/questions/${seeded.questionId}/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'a' }),
    });
    expect(res.status).toBe(403);
    // Row remains pending — deny check runs before the answer transition.
    expect(seeded.questionService.getById(seeded.questionId)?.status).toBe('pending');
    expect(resumeTurnMock).not.toHaveBeenCalled();
  });

  it('returns 503 when the question subsystem is unwired', async () => {
    // Build a route module with questionService omitted to verify the
    // explicit-503 fallback (vs. a silent 404). Use a dummy questionId
    // since the route short-circuits before any DB read.
    const db = getDb();
    const approvalService = new OperatorApprovalService(db);
    const operatorService = {
      resumeTurn: vi.fn(),
      resumeTurnAfterApproval: vi.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as unknown as OperatorService;
    const wrapped = new Hono<{ Variables: Variables }>();
    wrapped.use('*', async (c, next) => {
      c.set('userId', 'user_1');
      c.set('userName', 'User');
      c.set('userEmail', null);
      c.set('isOwner', false);
      await next();
    });
    wrapped.route(
      '',
      createOperatorRoutes({
        config: makeConfig('none'),
        roleService: makeRoleService(true),
        approvalService,
        operatorService,
        // questionService deliberately omitted.
      }),
    );

    const res = await wrapped.request('/operator/questions/qu_x/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: 'a' }),
    });
    expect(res.status).toBe(503);
  });
});

/**
 * M8 D14 — `PATCH /operator/summaries/:id`.
 *
 * Mirrors the question-answer suite above: real DB + real
 * `OperatorMemoryService` (so the row update + chat-message metadata patch
 * are exercised end-to-end), but a mocked `OperatorService` whose role here
 * is purely a placeholder — editing a summary does not transition any
 * in-flight turn, so resumeTurn is never called on this path.
 */

/**
 * Seed a chat channel + a single `operator_summaries` row with a backing
 * pinned chat-message. Returns everything the route tests need plus the
 * `OperatorMemoryService` instance so callers can assert the post-state.
 *
 * The summary row is inserted directly rather than going through
 * `maybeCompact`, which would require driving the full turn/budget trigger
 * machinery — out of scope for an HTTP-route test.
 */
function seedSummary(opts?: { editedByUser?: boolean }): {
  channelId: string;
  summaryId: string;
  messageId: string;
  channelService: ChannelService;
  memory: OperatorMemoryService;
} {
  const db = getDb();
  const now = Date.now();
  const channelId = ids.chatChannel();
  const agentId = channelId;
  const workflowId = ids.workflow();
  const operatorId = ids.operatorAgent();
  const summaryId = ids.operatorSummary();

  db.insert(chatChannels).values({
    id: channelId,
    serverId: TEST_SERVER_ID,
    type: 'chat',
    name: 'S',
    createdAt: new Date(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any).run();

  db.insert(agentEntities).values({
    id: agentId,
    serverId: TEST_SERVER_ID,
    name: 'A',
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any).run();

  db.insert(agentWorkflows).values({
    id: workflowId,
    agentId,
    version: 1,
    definition: JSON.stringify({ nodes: [], edges: [] }),
    createdAt: now,
    updatedAt: now,
  }).run();

  db.insert(operatorAgents).values({
    id: operatorId,
    channelId,
    workflowId,
    model: 'claude-opus-4-7',
    thinkingBudget: 4096,
    createdAt: now,
    updatedAt: now,
  }).run();

  const channelService = new ChannelService(db);

  // Post the pinned card so its messageId exists for the FK-style invariant
  // (operator_summaries.message_id has no FK at the schema level, but
  // markEditedByUser tries to patch the message — so the row must exist).
  const cardMessage = channelService.addConversationMessage(
    channelId,
    'system',
    'Summary: original auto-generated text.',
    {
      cardKind: 'operator_summary',
      summarySnapshot: JSON.stringify({
        id: summaryId,
        summaryText: 'original auto-generated text.',
        coversUntilSeq: 100,
        editedByUser: opts?.editedByUser ?? false,
      }),
      senderId: 'system:operator',
      senderName: 'Operator',
    },
  );

  db.insert(operatorSummaries).values({
    id: summaryId,
    channelId,
    messageId: cardMessage.id,
    coversUntilSeq: 100,
    summaryText: 'original auto-generated text.',
    generatedAt: now,
    supersededBy: null,
    editedByUser: opts?.editedByUser ? 1 : 0,
  }).run();

  const memory = new OperatorMemoryService(
    db,
    channelService,
    {
      // Unused on the PATCH path — markEditedByUser does not call out to
      // the summarizer. Provide a throwing stub so any accidental use is
      // loud rather than silent.
      summarize: async () => {
        throw new Error('summarizer should not be invoked from PATCH route');
      },
    },
    new ServerEventBus(),
  );

  return { channelId, summaryId, messageId: cardMessage.id, channelService, memory };
}

interface SummaryAppFixture {
  app: Hono<{ Variables: Variables }>;
  memory: OperatorMemoryService;
}

function makeSummaryApp(
  memory: OperatorMemoryService,
  allow: boolean = true,
  userId: string = 'user_1',
): SummaryAppFixture {
  const db = getDb();
  const approvalService = new OperatorApprovalService(db);
  const operatorService = {
    resumeTurn: vi.fn(),
    resumeTurnAfterApproval: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as unknown as OperatorService;
  const wrapped = new Hono<{ Variables: Variables }>();
  wrapped.use('*', async (c, next) => {
    c.set('userId', userId);
    c.set('userName', 'User');
    c.set('userEmail', null);
    c.set('isOwner', false);
    await next();
  });
  wrapped.route(
    '',
    createOperatorRoutes({
      config: makeConfig(allow ? 'none' : 'token'),
      roleService: makeRoleService(allow),
      approvalService,
      operatorService,
      memory,
    }),
  );
  return { app: wrapped, memory };
}

describe('operator routes — summary edit', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('PATCH /operator/summaries/:id overwrites the text, flips editedByUser=true, and patches the pinned card metadata', async () => {
    const seeded = seedSummary();
    const { app } = makeSummaryApp(seeded.memory, true, 'user_alice');

    const res = await app.request(`/operator/summaries/${seeded.summaryId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summaryText: 'manually rewritten by Alice' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.summary.id).toBe(seeded.summaryId);
    expect(body.summary.summaryText).toBe('manually rewritten by Alice');
    expect(body.summary.editedByUser).toBe(true);

    // Row-level invariants — the service is the source of truth.
    const row = seeded.memory.getById(seeded.summaryId);
    expect(row?.summaryText).toBe('manually rewritten by Alice');
    expect(row?.editedByUser).toBe(true);

    // The pinned card's metadata snapshot must reflect the new text so
    // every connected client re-renders the edited version. We read the
    // raw conversation row to assert this.
    const db = getDb();
    const { messages, conversations } = await import('../../db/schema.js');
    const conv = db
      .select()
      .from(conversations)
      .where(eq(conversations.agentId, seeded.channelId))
      .get();
    expect(conv).toBeDefined();
    const cardRow = db
      .select()
      .from(messages)
      .where(eq(messages.id, seeded.messageId))
      .get();
    expect(cardRow).toBeDefined();
    const metadata = JSON.parse(cardRow!.metadata ?? '{}') as {
      cardKind?: string;
      summarySnapshot?: string;
    };
    expect(metadata.cardKind).toBe('operator_summary');
    expect(typeof metadata.summarySnapshot).toBe('string');
    const snapshot = JSON.parse(metadata.summarySnapshot!) as {
      id: string;
      summaryText: string;
      coversUntilSeq: number;
      editedByUser: boolean;
    };
    expect(snapshot).toEqual({
      id: seeded.summaryId,
      summaryText: 'manually rewritten by Alice',
      coversUntilSeq: 100,
      editedByUser: true,
    });
  });

  it('returns 400 with validation details when summaryText is empty', async () => {
    const seeded = seedSummary();
    const { app } = makeSummaryApp(seeded.memory);

    const res = await app.request(`/operator/summaries/${seeded.summaryId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summaryText: '' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/invalid body/i);
    expect(body.details).toBeDefined();

    // Row remains in its original state.
    const row = seeded.memory.getById(seeded.summaryId);
    expect(row?.summaryText).toBe('original auto-generated text.');
    expect(row?.editedByUser).toBe(false);
  });

  it('returns 400 when summaryText exceeds the 10 000-char cap', async () => {
    const seeded = seedSummary();
    const { app } = makeSummaryApp(seeded.memory);

    const huge = 'x'.repeat(10_001);
    const res = await app.request(`/operator/summaries/${seeded.summaryId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summaryText: huge }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/invalid body/i);
    expect(seeded.memory.getById(seeded.summaryId)?.summaryText).toBe(
      'original auto-generated text.',
    );
  });

  it('returns 404 for an unknown summary id', async () => {
    const seeded = seedSummary();
    const { app } = makeSummaryApp(seeded.memory);

    const res = await app.request('/operator/summaries/sm_nonexistent', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summaryText: 'hi' }),
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/not found/i);
  });

  it('returns 403 when caller lacks interact_agent on the channel', async () => {
    const seeded = seedSummary();
    const { app } = makeSummaryApp(seeded.memory, false, 'user_intruder');

    const res = await app.request(`/operator/summaries/${seeded.summaryId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summaryText: 'sneaky edit' }),
    });
    expect(res.status).toBe(403);
    // Row must remain in its original state — the deny path runs before
    // markEditedByUser fires.
    const row = seeded.memory.getById(seeded.summaryId);
    expect(row?.summaryText).toBe('original auto-generated text.');
    expect(row?.editedByUser).toBe(false);
  });

  it('returns 503 when the memory subsystem is unwired', async () => {
    // Build a route module with memory omitted to verify the explicit-503
    // fallback (vs. a silent 404). Mirrors the questionService-unwired
    // case above.
    const db = getDb();
    const approvalService = new OperatorApprovalService(db);
    const operatorService = {
      resumeTurn: vi.fn(),
      resumeTurnAfterApproval: vi.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as unknown as OperatorService;
    const wrapped = new Hono<{ Variables: Variables }>();
    wrapped.use('*', async (c, next) => {
      c.set('userId', 'user_1');
      c.set('userName', 'User');
      c.set('userEmail', null);
      c.set('isOwner', false);
      await next();
    });
    wrapped.route(
      '',
      createOperatorRoutes({
        config: makeConfig('none'),
        roleService: makeRoleService(true),
        approvalService,
        operatorService,
        // memory deliberately omitted.
      }),
    );

    const res = await wrapped.request('/operator/summaries/sm_x', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summaryText: 'hi' }),
    });
    expect(res.status).toBe(503);
  });
});
