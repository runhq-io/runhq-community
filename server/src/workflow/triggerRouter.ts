import type { WorkflowEngine } from './engine.js';
import type { WorkflowService } from './service.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { LiveMessageOrigin } from './executors/liveCoderDelivery.js';

export class TriggerRouter {
  constructor(
    private engine: WorkflowEngine,
    private workflowSvc: WorkflowService,
  ) {}

  /**
   * Fire the job-started trigger (if configured) for the given job.
   * Called once immediately after a job is created, before any user message.
   * Returns the runId when the trigger is present; null when not configured.
   *
   * Note: cron/webhook/job-started triggers fire without a user request and
   * therefore have no authToken. Agent nodes in these workflows cannot call
   * per-user cloud APIs; a service-token strategy is a future follow-up.
   */
  async fireJobStarted(args: { jobId: string; agentId: string | null; authToken?: string; actingUserId: string | null }): Promise<string | null> {
    const jw = this.workflowSvc.forkForJob(args.jobId, args.agentId);
    const trigger = findTrigger(jw.definition, 'job-started');
    if (!trigger) return null;
    return this.engine.enqueue({
      jobId: args.jobId,
      agentId: args.agentId,
      triggerNodeId: trigger.id,
      triggerInput: { startedAt: Date.now() },
      authToken: args.authToken,
      actingUserId: args.actingUserId,
    });
  }

  /**
   * Manually invoke the workflow with a user-driven trigger event.
   * Tries job-started first (the canonical manual entry point); if the
   * workflow has been evolved so its only trigger is cron/webhook, falls
   * back to ANY trigger node so user chat doesn't dead-end.
   *
   * The fallback exists because agents commonly overwrite the original
   * job-started trigger with cron when making a task recurring, leaving
   * the workflow with no manual entry point. From the user's perspective,
   * "type in chat" should always do something — this enforces that.
   */
  async fireManual(args: { jobId: string; agentId: string | null; authToken?: string; triggerNodeId?: string; actingUserId: string | null }): Promise<string | null> {
    const jw = this.workflowSvc.forkForJob(args.jobId, args.agentId);
    let trigger: { id: string } | undefined;
    if (args.triggerNodeId) {
      // Caller named a specific entry point — the trigger node's "Run" button
      // in the editor passes the node it lives on. Fire exactly that node;
      // refuse (null → 400) if the id doesn't resolve to a trigger node rather
      // than silently firing a different trigger than the one the user clicked.
      trigger = jw.definition.nodes.find(n => n.id === args.triggerNodeId && n.type === 'trigger');
    } else {
      // Prefer job-started — the canonical "user pressed go" trigger.
      trigger = findTrigger(jw.definition, 'job-started');
      if (!trigger) {
        // Any trigger node is acceptable as a fallback entry point.
        // The engine treats the trigger node as the start; it runs
        // (no-op for cron) and proceeds to its downstream nodes.
        trigger = jw.definition.nodes.find(n => n.type === 'trigger');
      }
    }
    if (!trigger) return null;
    return this.engine.enqueue({
      jobId: args.jobId,
      agentId: args.agentId,
      triggerNodeId: trigger.id,
      triggerInput: { startedAt: Date.now(), manualInvocation: true },
      authToken: args.authToken,
      actingUserId: args.actingUserId,
    });
  }

  /**
   * Fire a cron trigger. The triggerNodeId is provided by /be when it dispatches
   * the cron-fire HTTP call.
   */
  async fireCron(args: {
    jobId: string;
    agentId: string | null;
    triggerNodeId: string;
    fireTime: string;
    authToken?: string;
  }): Promise<string> {
    return this.engine.enqueue({
      jobId: args.jobId,
      agentId: args.agentId,
      triggerNodeId: args.triggerNodeId,
      triggerInput: { fireTime: args.fireTime },
      authToken: args.authToken,
      actingUserId: null, // a schedule: RunHQ itself (runs no private job)
    });
  }

  /**
   * Fire a webhook trigger. The triggerNodeId is provided by the webhook
   * route after matching the URL secretToken to the right trigger node.
   */
  async fireWebhook(args: {
    jobId: string;
    agentId: string | null;
    triggerNodeId: string;
    body: unknown;
    headers: Record<string, string>;
    authToken?: string;
  }): Promise<string> {
    return this.engine.enqueue({
      jobId: args.jobId,
      agentId: args.agentId,
      triggerNodeId: args.triggerNodeId,
      triggerInput: { body: args.body, headers: args.headers },
      authToken: args.authToken,
      actingUserId: null, // a webhook: an outside caller, never a member (runs no private job)
    });
  }

  /**
   * Fire a widget-message trigger when a staff widget message arrives for this
   * coder job. Finds the `widget-message` trigger node in the graph and enqueues
   * a run with the message as first-class trigger input. Returns null if the
   * graph has no `widget-message` trigger configured.
   */
  async fireWidgetMessage(args: {
    jobId: string;
    agentId: string | null;
    message: string;
    /** Who sent it — decides how the coder is told to answer (see LiveMessageOrigin). */
    origin: LiveMessageOrigin;
    actor: { externalUserId: string; name?: string | null };
    conversationId: string;
    authToken?: string;
    /** The member it is from (a staff message driving a legacy graph); null for a customer or RunHQ itself. */
    actingUserId: string | null;
  }): Promise<string | null> {
    const jw = this.workflowSvc.forkForJob(args.jobId, args.agentId);
    const trigger = findTrigger(jw.definition, 'widget-message');
    if (!trigger) return null;
    return this.engine.enqueue({
      jobId: args.jobId,
      agentId: args.agentId,
      triggerNodeId: trigger.id,
      triggerInput: { message: args.message, origin: args.origin, actor: args.actor, conversationId: args.conversationId, kind: 'widget-message' },
      authToken: args.authToken,
      actingUserId: args.actingUserId,
    });
  }

  /**
   * Fire a chat-message trigger when ANY human message lands in the job's live
   * chat — whether it originated from a workspace member (WS chat:send) or from
   * the widget live session (inbound /internal/live-coder/message). This is the
   * broad, origin-agnostic counterpart to fireWidgetMessage: the live session
   * mirrors the live chat, so a single trigger drives the coder PTY from either
   * surface. `conversationId` is optional (absent for workspace-member origin).
   * Returns null if the graph has no `chat-message` trigger configured.
   */
  async fireChatMessage(args: {
    jobId: string;
    agentId: string | null;
    message: string;
    /** Who sent it — decides how the coder is told to answer (see LiveMessageOrigin). */
    origin: LiveMessageOrigin;
    actor: { externalUserId: string; name?: string | null };
    conversationId?: string;
    authToken?: string;
    /** The member it is from (origin 'member'); null for a customer or RunHQ itself (a follow-up). */
    actingUserId: string | null;
  }): Promise<string | null> {
    const jw = this.workflowSvc.forkForJob(args.jobId, args.agentId);
    const trigger = findTrigger(jw.definition, 'chat-message');
    if (!trigger) return null;
    return this.engine.enqueue({
      jobId: args.jobId,
      agentId: args.agentId,
      triggerNodeId: trigger.id,
      triggerInput: { message: args.message, origin: args.origin, actor: args.actor, conversationId: args.conversationId, kind: 'chat-message' },
      authToken: args.authToken,
      actingUserId: args.actingUserId,
    });
  }
}

function findTrigger(def: WorkflowDefinition, kind: 'job-started' | 'cron' | 'webhook' | 'widget-message' | 'chat-message') {
  return def.nodes.find(n =>
    n.type === 'trigger' && (n.data as { kind: string }).kind === kind
  );
}
