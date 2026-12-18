import type { MultimodalUserInput } from '@runhq/server-protocol';
import type { WorkflowService } from '../workflow/service.js';
import type { OperatorService } from './OperatorService.js';
import type { ToolLoopRunner } from '../services/ToolLoopRunner.js';

/**
 * Sender identity carried through the legacy AgentRunner path. Mirrors the
 * shape produced by `resolveSenderInfo` in `routes/deps.ts`.
 */
export interface SenderInfo {
  senderId: string;
  senderName: string;
  senderEmail?: string;
}

export interface RouteChatMessageDeps {
  workflowService: WorkflowService;
  operatorService?: OperatorService;
  legacyAgentRunner?: ToolLoopRunner;
}

/**
 * Decide whether a chat message on `channelId` should be handled by the
 * Operator (M5+) or the legacy `ToolLoopRunner`.
 *
 * Operator path is selected when **both** of the following are true:
 *   1. The channel has a workflow bound (via `agent_workflows.agent_id =
 *      channelId`). Channels without a workflow keep the legacy contract.
 *   2. The deps include an `operatorService` instance. When the server
 *      booted without `ANTHROPIC_API_KEY` the operator is unavailable and
 *      we fall back to the legacy runner so chat still works.
 */
export function shouldRouteThroughOperator(
  channelId: string,
  deps: Pick<RouteChatMessageDeps, 'workflowService' | 'operatorService'>,
): boolean {
  if (!deps.operatorService) return false;
  return deps.workflowService.getForAgent(channelId) !== null;
}

export interface RouteChatMessageArgs {
  channelId: string;
  callerId: string;
  /** ID of the persisted user message — caller persists first, then routes. */
  userMessageId: string;
  userInput: MultimodalUserInput;
  /** Legacy-path-only fields; ignored on the Operator path. */
  legacy: {
    authToken?: string;
    agentId: string;
    jobId?: string;
    senderInfo?: SenderInfo;
  };
}

export interface RouteChatMessageResult {
  /** Which runner handled the dispatch. */
  routedTo: 'operator' | 'legacy';
}

/**
 * Dispatch a single chat message to the appropriate runner.
 *
 * Operator path: returns once `OperatorService.startTurn` resolves (the
 * service itself owns the turn lifecycle and posts phase / assistant
 * messages along the way). Errors propagate to the caller — `startTurn`
 * never throws under normal operation; it returns `{ status: 'failed' }`.
 *
 * Legacy path: invokes `legacyAgentRunner.run` and returns immediately. The
 * runner is fire-and-forget by contract (matches the existing call sites
 * in `routes/agents.ts`).
 */
export async function routeChatMessage(
  args: RouteChatMessageArgs,
  deps: RouteChatMessageDeps,
): Promise<RouteChatMessageResult> {
  if (shouldRouteThroughOperator(args.channelId, deps)) {
    await deps.operatorService!.startTurn({
      channelId: args.channelId,
      callerId: args.callerId,
      userMessageId: args.userMessageId,
      userInput: args.userInput,
    });
    return { routedTo: 'operator' };
  }
  if (!deps.legacyAgentRunner) {
    throw new Error('routeChatMessage: no operator and no legacy runner available');
  }
  // Fire-and-forget — matches the existing legacy call shape; errors are
  // logged inside the runner.
  void deps.legacyAgentRunner
    .run(
      args.legacy.agentId,
      args.userInput.text,
      args.legacy.authToken,
      args.legacy.senderInfo,
      { jobId: args.legacy.jobId },
    )
    .catch((err: unknown) => {
      console.error('[operatorRouter] legacy runner error:', err);
    });
  return { routedTo: 'legacy' };
}
