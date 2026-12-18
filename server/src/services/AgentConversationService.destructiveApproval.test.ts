/**
 * REAL-PATH, NO-MOCK integration test for chat-surface destructive-op
 * approval.
 *
 * Regression: when a user chats with a job via the
 * conversational template-editor surface (`AgentConversationService` ->
 * `startAgentRun` with `surface:'template-editor'`,
 * `target = { kind:'template', agentEntityId }`) and the agent issues a
 * DESTRUCTIVE `modify_workflow` op (delete_node / update_node / delete_edge),
 * the typed-approval PRIMARY path in `modifyWorkflowTool.ts` was gated
 * `deps.approvalStore && isJobTarget(target)` — so a template target could
 * NEVER reach it, and `AgentConversationService` passed neither
 * `approvalStore` nor `awaiter`, making destructive ops structurally
 * impossible via chat (handler returned `rejected:'unsupported'`).
 *
 * This test drives the SAME code path `AgentConversationService` uses
 * (`handleModifyWorkflow` with `target={kind:'template',agentEntityId}`, the
 * editor `chatPoster`, and the SHARED real `PendingApprovalStore`), and
 * resolves the block via the REAL approval mechanism: either
 * `approvalStore.resolve(token, ...)` directly OR the actual
 * `POST /api/workflow-approvals/:token` Hono route handler — the exact same
 * `resolve` the route calls. Nothing about the approval is mocked.
 *
 * The negative guard (no approvalStore -> `unsupported`) proves the test
 * genuinely exercises the gap that hid this bug.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from '../workflow/service.js';
import {
  handleModifyWorkflow,
  type ModifyWorkflowHandlerDeps,
} from '../workflow/modifyWorkflowTool.js';
import { PendingApprovalStore } from '../workflow/destructiveOpApproval.js';
import { pinDestructiveApprovalEnabled } from '../workflow/destructiveApprovalPolicy.testenv.js';
import { createWorkflowApprovalRoutes } from '../http/routes/workflow-approval.js';
import type { AgentChatPoster } from '../workflow/claudeTypes.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let workflowSvc: WorkflowService;
let agentId: string;
const EDITOR_CHANNEL = 'chan_editor_1';

/**
 * Workflow seeded with a DELETABLE DUPLICATE: two `job-started` triggers.
 * The agent's fix is to delete the duplicate trigger (`trigger_dup`) and its
 * edge — a DESTRUCTIVE batch (delete_node + delete_edge).
 */
const seedDef: WorkflowDefinition = {
  nodes: [
    { id: 'trigger_main', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'trigger_dup', type: 'trigger', position: { x: 0, y: 120 }, data: { kind: 'job-started' } },
    { id: 'gen', type: 'terminal', position: { x: 240, y: 0 }, data: { command: 'echo gen' } },
    { id: 'end', type: 'terminal', position: { x: 480, y: 0 }, data: { command: 'echo end' } },
  ],
  edges: [
    { id: 'e_main', source: 'trigger_main', target: 'gen' },
    { id: 'e_dup', source: 'trigger_dup', target: 'gen' },
    { id: 'e_chain', source: 'gen', target: 'end' },
  ],
};

/** The destructive batch the agent would issue to remove the duplicate. */
const DESTRUCTIVE_OPS = [
  { kind: 'delete_edge' as const, edgeId: 'e_dup' },
  { kind: 'delete_node' as const, nodeId: 'trigger_dup' },
];

interface CapturedPost {
  channelId?: string;
  jobId?: string;
  message: string;
  metadata?: Record<string, unknown>;
}

let captured: CapturedPost[];

/**
 * Real EditorChatPoster-shaped poster. Mirrors how
 * `AgentConversationService.runTurn` wires `EditorChatPoster` to the user's
 * editor channel: `post()` is a job-mode no-op; `postToChannel()` delivers to
 * the editor channel. We capture the posted message (incl. metadata) so the
 * test can read back the real `workflowApproval.token` the handler issued —
 * exactly what the client reads to render the Approve/Reject UI.
 *
 * NOTE: this is NOT a mock of the approval mechanism. It only records what
 * the handler posted to the user's channel (the chat surface). The approval
 * decision itself is recorded via the REAL PendingApprovalStore / route.
 */
function makeEditorChatPoster(): AgentChatPoster {
  return {
    post(args: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }): boolean {
      // Job-mode no-op, exactly like EditorChatPoster.post.
      void args;
      return false;
    },
    postToChannel(args: { channelId: string; message: string; metadata?: Record<string, unknown> }): boolean {
      if (args.channelId !== EDITOR_CHANNEL) return false;
      captured.push({ channelId: args.channelId, message: args.message, metadata: args.metadata });
      return true;
    },
  };
}

/**
 * Build handler deps that mirror EXACTLY what `AgentConversationService`
 * passes through `startAgentRun` for the template-editor surface:
 *   - target = { kind:'template', agentEntityId }
 *   - editorChannelId = the user's editor channel (set by AgentRun from
 *     opts.channelId when target.kind === 'template')
 *   - chatPoster = the EditorChatPoster targeting that channel
 *   - approvalStore = the SHARED PendingApprovalStore (the fix threads this
 *     in; absent today)
 * No engine, no awaiter — exactly the template-surface shape.
 */
function makeTemplateDeps(approvalStore?: PendingApprovalStore): ModifyWorkflowHandlerDeps {
  return {
    target: { kind: 'template', agentEntityId: agentId },
    workflowService: workflowSvc,
    chatPoster: makeEditorChatPoster(),
    editorChannelId: EDITOR_CHANNEL,
    runId: agentId,
    currentNodeId: '',
    agentId,
    ...(approvalStore ? { approvalStore } : {}),
  };
}

function parseOut(result: { success: boolean; output?: unknown; error?: unknown }): Record<string, unknown> {
  if (result.success) {
    return typeof result.output === 'string'
      ? (JSON.parse(result.output) as Record<string, unknown>)
      : (result as unknown as Record<string, unknown>);
  }
  return typeof result.error === 'string'
    ? (JSON.parse(result.error) as Record<string, unknown>)
    : (result as unknown as Record<string, unknown>);
}

function currentTriggerCount(): number {
  const def = workflowSvc.getForAgent(agentId)?.definition;
  return (def?.nodes ?? []).filter(n => n.type === 'trigger').length;
}

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  workflowSvc = new WorkflowService(getDb());

  const db = getDb();
  agentId = ids.agentEntity();
  db.insert(agentEntities).values({
    id: agentId,
    serverId: 'srv_test',
    name: 'test-agent',
    sortOrder: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as never).run();

  workflowSvc.saveForAgent(agentId, seedDef);
  captured = [];
});

// ---------------------------------------------------------------------------
// NEGATIVE GUARD — the test that SHOULD have existed and would have caught
// the bug. With NO approvalStore (the pre-fix reality on the chat surface),
// a destructive op on a template target is structurally impossible.
// ---------------------------------------------------------------------------

describe('chat-surface destructive approval — negative guard (proves the gap)', () => {
  // The gate is OFF by default in production (destructiveApprovalPolicy.ts);
  // pin it ON so this suite keeps proving the gate machinery works.
  pinDestructiveApprovalEnabled();

  it('template target with NO approvalStore: destructive op returns rejected:"unsupported" and never applies', async () => {
    expect(currentTriggerCount()).toBe(2);

    const result = await handleModifyWorkflow(
      { ops: DESTRUCTIVE_OPS, reason: 'remove the duplicate job-started trigger' },
      makeTemplateDeps(/* no approvalStore */),
    );

    const out = parseOut(result);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('unsupported');
    // Duplicate trigger still present — the bug: the agent can diagnose but
    // never apply the fix on the chat surface.
    expect(currentTriggerCount()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// THE GATE — real PendingApprovalStore, resolution via the REAL route /
// real resolve(). Approve => op applied; reject => not applied.
// ---------------------------------------------------------------------------

describe('chat-surface destructive approval — real approval mechanism (THE GATE)', () => {
  pinDestructiveApprovalEnabled();

  it('APPROVE via the real POST /api/workflow-approvals/:token route applies the destructive op to the real WorkflowService', async () => {
    const approvalStore = new PendingApprovalStore();
    // The SAME shared instance the HTTP route resolves against.
    const approvalRoutes = createWorkflowApprovalRoutes({ approvalStore });

    expect(currentTriggerCount()).toBe(2);

    // Fire the destructive modify_workflow on the template surface. It must
    // BLOCK on the real PendingApprovalStore decision promise.
    const handlerPromise = handleModifyWorkflow(
      { ops: DESTRUCTIVE_OPS, reason: 'remove the duplicate job-started trigger' },
      makeTemplateDeps(approvalStore),
    );

    // Wait until the handler has posted the confirmation prompt to the
    // user's editor channel (it issued a token and is now awaiting the
    // decision). No fake timers — poll the captured posts.
    const deadline = Date.now() + 5000;
    while (captured.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5));
    }

    // Assert the message was actually posted to the USER'S editor channel
    // with choiceRequest + workflowApproval.token (what the client renders).
    expect(captured).toHaveLength(1);
    const post = captured[0]!;
    expect(post.channelId).toBe(EDITOR_CHANNEL);
    const meta = post.metadata as
      | { workflowApproval?: { token?: string }; choiceRequest?: { options?: string[] } }
      | undefined;
    expect(meta?.choiceRequest?.options).toEqual(['Approve', 'Reject']);
    const token = meta?.workflowApproval?.token;
    expect(typeof token).toBe('string');
    expect(token!.length).toBeGreaterThan(0);

    // The op must NOT have applied yet — it is blocked on the human.
    expect(currentTriggerCount()).toBe(2);

    // Simulate the user clicking "Approve" through the REAL HTTP route — the
    // exact same handler + the exact same approvalStore.resolve the
    // production endpoint uses. NOTHING here is mocked.
    const res = await approvalRoutes.request(`/workflow-approvals/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    // The handler unblocks and applies the destructive batch.
    const result = await handlerPromise;
    const out = parseOut(result);
    expect(out.applied).toBe(true);
    expect(out.rejected).toBeUndefined();

    // The duplicate trigger is GONE from the real WorkflowService master def.
    const def = workflowSvc.getForAgent(agentId)!.definition;
    expect(def.nodes.find(n => n.id === 'trigger_dup')).toBeUndefined();
    expect(def.edges.find(e => e.id === 'e_dup')).toBeUndefined();
    expect(currentTriggerCount()).toBe(1);
  });

  it('REJECT via the real approvalStore.resolve (the same fn the route calls): op is NOT applied', async () => {
    const approvalStore = new PendingApprovalStore();

    expect(currentTriggerCount()).toBe(2);

    const handlerPromise = handleModifyWorkflow(
      { ops: DESTRUCTIVE_OPS, reason: 'remove the duplicate job-started trigger' },
      makeTemplateDeps(approvalStore),
    );

    const deadline = Date.now() + 5000;
    while (captured.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5));
    }
    expect(captured).toHaveLength(1);
    const token = (captured[0]!.metadata as { workflowApproval?: { token?: string } })
      ?.workflowApproval?.token;
    expect(typeof token).toBe('string');

    // Real rejection — the exact fn POST /api/workflow-approvals/:token calls.
    const accepted = approvalStore.resolve(token!, 'reject', 'keep both for now');
    expect(accepted).toBe(true);

    const result = await handlerPromise;
    const out = parseOut(result);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('rejected_by_user');

    // Nothing was deleted — the duplicate trigger survives a rejection.
    const def = workflowSvc.getForAgent(agentId)!.definition;
    expect(def.nodes.find(n => n.id === 'trigger_dup')).toBeDefined();
    expect(currentTriggerCount()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Production default: approval gate DISABLED. The very scenario the negative
// guard above calls "the gap" (template surface, no approvalStore) now
// SUCCEEDS — the agent applies the graph surgery directly, no prompt.
// ---------------------------------------------------------------------------

describe('chat-surface destructive op — approval-disabled bypass (production default)', () => {
  // No pin: real production default (destructiveApprovalPolicy OFF).
  it('template target with NO approvalStore: destructive op APPLIES directly (no prompt, no gap)', async () => {
    expect(currentTriggerCount()).toBe(2);

    const result = await handleModifyWorkflow(
      { ops: DESTRUCTIVE_OPS, reason: 'remove the duplicate job-started trigger' },
      makeTemplateDeps(/* no approvalStore */),
    );

    const out = parseOut(result);
    expect(out.applied).toBe(true);
    expect(out.rejected).toBeUndefined();
    expect(out.awaitingDecision).toBeUndefined();
    // Nothing posted to the editor channel — no confirmation prompt at all.
    expect(captured.length).toBe(0);
    // The duplicate trigger is gone — the agent did what it thought was right.
    const def = workflowSvc.getForAgent(agentId)!.definition;
    expect(def.nodes.find(n => n.id === 'trigger_dup')).toBeUndefined();
    expect(currentTriggerCount()).toBe(1);
  });
});
