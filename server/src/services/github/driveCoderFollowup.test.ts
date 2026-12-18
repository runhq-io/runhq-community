import { describe, it, expect, vi } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { driveCoderFollowup } from './driveCoderFollowup.js';
import { RunCapacityError } from '../../workflow/resourceCaps.js';

/**
 * These tests pin the bug behind "Resolve conflicts in a job does nothing":
 * the instruction was written into the channel, but the coder is only driven
 * when a run reaches a live-coder node — which requires a `chat-message` (or
 * legacy `widget-message`) trigger in the job's graph. Older coder graphs lack
 * it, so `fire*Message` returns null (`dispatched: false`) and the message sits
 * unread. `driveCoderFollowup` must backfill the missing trigger and fire it,
 * so the follow-up actually reaches the coder for every coder graph.
 */

const CODER_GRAPH_NO_CHAT_TRIGGER = (): WorkflowDefinition =>
  ({
    nodes: [
      { id: 't1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      {
        id: 'term1',
        type: 'terminal',
        position: { x: 1, y: 0 },
        data: { terminalId: 'terminal_1', command: 'claude --dangerously-skip-permissions', liveCoder: { kind: 'claude' } },
      },
    ],
    edges: [{ id: 'e1', source: 't1', target: 'term1' }],
  }) as unknown as WorkflowDefinition;

const CODER_GRAPH_WITH_CHAT_TRIGGER = (): WorkflowDefinition => {
  const def = CODER_GRAPH_NO_CHAT_TRIGGER() as any;
  def.nodes.push({ id: 'cm', type: 'trigger', position: { x: 0, y: 1 }, data: { kind: 'chat-message' } });
  def.nodes.push({ id: 'lc', type: 'live-coder', position: { x: 1, y: 1 }, data: { kind: 'claude', terminalId: 'terminal_1', command: 'claude --resume', label: 'Live coder' } });
  def.edges.push({ id: 'e2', source: 'cm', target: 'lc' });
  return def as WorkflowDefinition;
};

const NON_CODER_GRAPH = (): WorkflowDefinition =>
  ({
    nodes: [{ id: 't1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }],
    edges: [],
  }) as unknown as WorkflowDefinition;

/** A fake WorkflowService whose forked definition is mutated by saveJobWorkflow. */
function fakeWorkflowSvc(initial: WorkflowDefinition) {
  let def = initial;
  return {
    forkForJob: (_jobId: string, _agentId: string | null) => ({ definition: def }),
    saveJobWorkflow: vi.fn((_jobId: string, d: WorkflowDefinition) => {
      def = d;
      return {} as any;
    }),
    _def: () => def,
  };
}

const hasChatTrigger = (def: WorkflowDefinition): boolean =>
  (def as any).nodes.some((n: any) => n?.type === 'trigger' && n?.data?.kind === 'chat-message');

const ARGS = {
  jobId: 'job_1',
  agentId: 'agent_1' as string | null,
  message: 'resolve the conflicts',
  origin: 'runhq' as const,
  actor: { externalUserId: 'u1', name: 'Admin' },
  conversationId: 'resolve-conflicts:1',
  logTag: 'resolve-conflicts',
};

describe('driveCoderFollowup', () => {
  it('backfills the chat-message trigger and fires it when the coder graph lacks one', async () => {
    const workflowSvc = fakeWorkflowSvc(CODER_GRAPH_NO_CHAT_TRIGGER());
    // Real trigger semantics: chat fires only when a chat-message trigger exists;
    // there is no widget-message trigger in this graph, so widget fire is null.
    const fireChatMessage = vi.fn(async (_a: { jobId: string; message: string }) =>
      hasChatTrigger(workflowSvc._def()) ? 'run_chat' : null,
    );
    const fireWidgetMessage = vi.fn(async (_a: { jobId: string; message: string }) => null);

    const runId = await driveCoderFollowup(
      { triggerRouter: { fireChatMessage, fireWidgetMessage }, workflowSvc },
      { ...ARGS, actingUserId: null },
    );

    expect(runId).toEqual({ runId: 'run_chat' });
    // The backfill was persisted (repairs live-chat for this job too)...
    expect(workflowSvc.saveJobWorkflow).toHaveBeenCalledTimes(1);
    expect(hasChatTrigger(workflowSvc._def())).toBe(true);
    // ...and the message was actually delivered via the chat-message trigger.
    expect(fireChatMessage).toHaveBeenCalled();
    expect(fireChatMessage.mock.calls.at(-1)?.[0]).toMatchObject({ jobId: 'job_1', message: 'resolve the conflicts', origin: 'runhq' });
  });

  it('fires the existing chat-message trigger directly, without backfilling', async () => {
    const workflowSvc = fakeWorkflowSvc(CODER_GRAPH_WITH_CHAT_TRIGGER());
    const fireChatMessage = vi.fn(async () => 'run_chat');
    const fireWidgetMessage = vi.fn(async () => null);

    const runId = await driveCoderFollowup(
      { triggerRouter: { fireChatMessage, fireWidgetMessage }, workflowSvc },
      { ...ARGS, actingUserId: null },
    );

    expect(runId).toEqual({ runId: 'run_chat' });
    expect(workflowSvc.saveJobWorkflow).not.toHaveBeenCalled();
    expect(fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('says the job cannot be driven, without backfilling, when it is not a coder graph', async () => {
    const workflowSvc = fakeWorkflowSvc(NON_CODER_GRAPH());
    const fireChatMessage = vi.fn(async () => null);
    const fireWidgetMessage = vi.fn(async () => null);

    const runId = await driveCoderFollowup(
      { triggerRouter: { fireChatMessage, fireWidgetMessage }, workflowSvc },
      { ...ARGS, actingUserId: null },
    );

    expect(runId).toEqual({ runId: null, notDriven: 'not_driveable' });
    expect(workflowSvc.saveJobWorkflow).not.toHaveBeenCalled();
  });

  it('does not backfill/retry when the first fire throws, and names capacity as capacity', async () => {
    const workflowSvc = fakeWorkflowSvc(CODER_GRAPH_WITH_CHAT_TRIGGER());
    const fireChatMessage = vi.fn(async () => {
      throw new RunCapacityError();
    });
    const fireWidgetMessage = vi.fn(async () => null);

    const runId = await driveCoderFollowup(
      { triggerRouter: { fireChatMessage, fireWidgetMessage }, workflowSvc },
      { ...ARGS, actingUserId: null },
    );

    expect(runId).toEqual({ runId: null, notDriven: 'capacity' });
    expect(workflowSvc.saveJobWorkflow).not.toHaveBeenCalled();
    expect(fireChatMessage).toHaveBeenCalledTimes(1);
  });

  it('calls any other failure to enqueue a failure, not capacity', async () => {
    const workflowSvc = fakeWorkflowSvc(CODER_GRAPH_WITH_CHAT_TRIGGER());
    const fireChatMessage = vi.fn(async () => { throw new Error('fork failed'); });
    const runId = await driveCoderFollowup(
      { triggerRouter: { fireChatMessage, fireWidgetMessage: vi.fn(async () => null) }, workflowSvc },
      { ...ARGS, actingUserId: null },
    );
    expect(runId).toEqual({ runId: null, notDriven: 'failed' });
  });
});
