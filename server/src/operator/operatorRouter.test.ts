import { describe, it, expect, vi } from 'vitest';
import { shouldRouteThroughOperator, routeChatMessage } from './operatorRouter.js';
import type { WorkflowService } from '../workflow/service.js';
import type { OperatorService } from './OperatorService.js';
import type { ToolLoopRunner } from '../services/ToolLoopRunner.js';
import type { AgentWorkflow } from '@runhq/server-protocol';

function fakeWorkflowSvc(wfByChannel: Record<string, AgentWorkflow | null>): WorkflowService {
  return {
    getForAgent: (channelId: string) => wfByChannel[channelId] ?? null,
  } as unknown as WorkflowService;
}

const wf: AgentWorkflow = {
  id: 'wf_1',
  agentId: 'ch_with',
  version: 1,
  definition: { nodes: [], edges: [] },
  createdAt: 0,
  updatedAt: 0,
};

describe('shouldRouteThroughOperator', () => {
  it('returns true when the channel has a workflow and operator service is available', () => {
    const decision = shouldRouteThroughOperator('ch_with', {
      workflowService: fakeWorkflowSvc({ ch_with: wf }),
      operatorService: {} as OperatorService,
    });
    expect(decision).toBe(true);
  });

  it('returns false when the channel has no workflow', () => {
    const decision = shouldRouteThroughOperator('ch_without', {
      workflowService: fakeWorkflowSvc({}),
      operatorService: {} as OperatorService,
    });
    expect(decision).toBe(false);
  });

  it('returns false when the operator service is unavailable (legacy fallback)', () => {
    const decision = shouldRouteThroughOperator('ch_with', {
      workflowService: fakeWorkflowSvc({ ch_with: wf }),
      operatorService: undefined,
    });
    expect(decision).toBe(false);
  });
});

describe('routeChatMessage', () => {
  it('dispatches to operatorService.startTurn when workflow is present', async () => {
    const startTurn = vi.fn(async () => ({ turnId: 'ot_1', status: 'completed' as const }));
    const runner = { run: vi.fn() } as unknown as ToolLoopRunner;
    const result = await routeChatMessage(
      {
        channelId: 'ch_with',
        callerId: 'user_1',
        userMessageId: 'm_1',
        userInput: { text: 'hi' },
        legacy: { agentId: 'ch_with' },
      },
      {
        workflowService: fakeWorkflowSvc({ ch_with: wf }),
        operatorService: { startTurn } as unknown as OperatorService,
        legacyAgentRunner: runner,
      },
    );

    expect(result.routedTo).toBe('operator');
    expect(startTurn).toHaveBeenCalledWith({
      channelId: 'ch_with',
      callerId: 'user_1',
      userMessageId: 'm_1',
      userInput: { text: 'hi' },
    });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('dispatches to legacyAgentRunner.run when no workflow exists', async () => {
    const startTurn = vi.fn();
    const run = vi.fn().mockResolvedValue(undefined);
    await routeChatMessage(
      {
        channelId: 'ch_legacy',
        callerId: 'user_1',
        userMessageId: 'm_1',
        userInput: { text: 'hi' },
        legacy: { agentId: 'ch_legacy', authToken: 't', jobId: 'j_1' },
      },
      {
        workflowService: fakeWorkflowSvc({}),
        operatorService: { startTurn } as unknown as OperatorService,
        legacyAgentRunner: { run } as unknown as ToolLoopRunner,
      },
    );

    expect(startTurn).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('ch_legacy', 'hi', 't', undefined, { jobId: 'j_1' });
  });

  it('falls back to legacy when operatorService is unavailable even with workflow', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const result = await routeChatMessage(
      {
        channelId: 'ch_with',
        callerId: 'user_1',
        userMessageId: 'm_1',
        userInput: { text: 'hi' },
        legacy: { agentId: 'ch_with' },
      },
      {
        workflowService: fakeWorkflowSvc({ ch_with: wf }),
        operatorService: undefined,
        legacyAgentRunner: { run } as unknown as ToolLoopRunner,
      },
    );
    expect(result.routedTo).toBe('legacy');
    expect(run).toHaveBeenCalledOnce();
  });

  it('throws when neither operator nor legacy runner is available', async () => {
    await expect(
      routeChatMessage(
        {
          channelId: 'ch_legacy',
          callerId: 'user_1',
          userMessageId: 'm_1',
          userInput: { text: 'hi' },
          legacy: { agentId: 'ch_legacy' },
        },
        {
          workflowService: fakeWorkflowSvc({}),
        },
      ),
    ).rejects.toThrow(/no operator and no legacy runner/);
  });
});
