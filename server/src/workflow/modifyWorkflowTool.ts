/**
 * modifyWorkflowTool
 *
 * Shared handler and tool definition for the `modify_workflow` tool.
 *
 * Previously the handler lived exclusively inside `ServerToolExecutor` which
 * is only used by the `agent` node's `ToolAgentLoop`. The four other
 * agentic-mode executors (terminal / http / file) run via
 * `stateAgentLoop` with a per-executor `workTools` list that did NOT include
 * `modify_workflow`, so users who added "call modify_workflow" instructions to
 * those nodes saw the LLM type the literal string into bash and receive
 * "bash: modify_workflow: command not found".
 *
 * This module extracts:
 *   - `handleModifyWorkflow` — the server-side handler, shared by all
 *     agentic executors.
 *   - `buildModifyWorkflowTool` — returns the Tool definition (name +
 *     description + input_schema) for inclusion in a `stateAgentLoop`
 *     `workTools` array. The schema mirrors `packages/runtime/src/tools.ts`
 *     AGENT_TOOLS `modify_workflow` entry verbatim.
 *   - `hashApprovedScope` — deterministic hash binding a
 *     pendingApprovalToken to the (ops + thenTakeEdgeId) scope it was
 *     issued for. Exported so callers can verify the hash independently.
 */

import crypto from 'node:crypto';
import type { ToolResult, Tool } from '@runhq/server-runtime';
import type { ModifyOp } from '@runhq/server-protocol';
import { modifyWorkflowInputSchema } from '@runhq/server-protocol';
import { ids } from '@runhq/server-shared';
import { CAPS } from './resourceCaps.js';
import {
  classifyOpsForTarget,
  validateOps,
  applyOps,
  summarizeOps,
  formatFullTopology,
  type ValidateContext,
  type ApplyResult,
} from './modifyWorkflow.js';
import type { ModifyVisits, WorkflowEngineRef } from './executors/base.js';
import type { WorkflowService } from './service.js';
import type { AgentChatPoster } from './claudeTypes.js';
import type { WorkflowEditTarget } from './editTarget.js';
import { isJobTarget, isTemplateTarget } from './editTarget.js';
import type { ActiveLoopHandle } from '../workflow/engine.js';
import type { PendingApprovalStore } from './destructiveOpApproval.js';
import { findUnknownSecretRefs, findUnresolvedNodeRefs } from './designContext.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ModifyWorkflowHandlerDeps {
  /** Edit target — drives workflow load/save dispatch. */
  target: WorkflowEditTarget;
  workflowService: WorkflowService;
  /** Engine for job-mode visit tracking + approval-token storage. Omit for template mode. */
  engine?: WorkflowEngineRef;
  /** Chat surface for posting destructive-op confirmation prompts. */
  chatPoster?: AgentChatPoster;
  /** Active-loop handle for awaiting destructive-op confirmation reply. */
  awaiter?: Pick<ActiveLoopHandle, 'awaitNextUserMessage'>;
  /**
   * Typed destructive-op approval store. When present this is the PRIMARY
   * confirmation channel: the destructive path issues a token, posts the
   * confirmation chat message with a `choiceRequest` + the token in
   * metadata, and awaits an explicit approve/reject decision recorded via
   * `POST /api/workflow-approvals/:token`. When absent the handler falls
   * back to the legacy free-text `awaitNextUserMessage` reply +
   * agent-interpreted approval (headless / unit-test contexts).
   */
  approvalStore?: PendingApprovalStore;
  /** Session id — runId in job mode, agentEntityId in template mode. Used as caps key + token-binding key. */
  runId: string;
  currentNodeId: string;
  /** Agent template id (for cross-cutting concerns like saveForAgent propagation). */
  agentId: string | null;
  /** Channel id for posting to editor channels (template mode). */
  editorChannelId?: string;
  /**
   * Called immediately after a template workflow save succeeds. This lets
   * callers invalidate live canvases at the mutation point instead of waiting
   * for the whole agent turn to finish streaming.
   */
  onTemplateWorkflowApplied?: (agentEntityId: string, version: number) => void;
  /**
   * Called immediately after a job workflow fork save succeeds. Job-scoped
   * design runs do not have a WorkflowEngine instance, so they need this
   * persisted-definition invalidation path in addition to runtime events.
   */
  onJobWorkflowApplied?: (jobId: string, updatedAt: number) => void;
  /**
   * Existing Secret Variable NAMES for the project this workflow runs
   * against (names only — never values). When wired, every successful apply
   * cross-checks the definition's `{{secret.NAME}}` / terminal `secrets`
   * references against this list and
   * surfaces a `secretWarnings` payload for unknown names, so the agent
   * corrects an invented name in the SAME turn instead of the run failing
   * later on an unresolved secret. Resolved lazily (a `set_secret` call
   * earlier in the same turn must be visible). Failures to list are
   * swallowed — the warning is advisory and must never block an apply.
   */
  listSecretNames?: () => readonly string[];
}

// ---------------------------------------------------------------------------
// hashApprovedScope
//
// Deterministic hash of the approved scope (ops + routing decision). Including
// `thenTakeEdgeId` closes the loophole where an agent could swap routing
// between the first and second call without invalidating the token. Keys are
// sorted recursively so equivalent objects with different insertion orders hash
// identically.
// ---------------------------------------------------------------------------

export function hashApprovedScope(
  ops: ModifyOp[],
  thenTakeEdgeId: string | undefined,
): string {
  const sortKeys = (v: unknown): unknown => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v as Record<string, unknown>)
        .sort()
        .reduce((acc, k) => {
          (acc as Record<string, unknown>)[k] = sortKeys((v as Record<string, unknown>)[k]);
          return acc;
        }, {} as Record<string, unknown>);
    }
    if (Array.isArray(v)) return v.map(sortKeys);
    return v;
  };
  const canonical = JSON.stringify(sortKeys({ ops, thenTakeEdgeId: thenTakeEdgeId ?? null }));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// handleModifyWorkflow
// ---------------------------------------------------------------------------

/**
 * Server-side handler for the `modify_workflow` tool. Used by:
 *   - `ServerToolExecutor` (the agent node's full `ToolAgentLoop`)
 *   - The terminal/http/file executors' `stateAgentLoop` work-tool
 *     dispatch
 *
 * The same set of caps, validation passes, confirmation gate, and event emit
 * applies regardless of which executor surfaces the tool to the LLM.
 *
 * All successful responses return `{ success: true, output: string }` where
 * `output` is a JSON-stringified payload. `ToolAgentLoop.formatToolResult`
 * interpolates `output` into a template literal, so the agent sees structured
 * data (localRefs, takenEdgeId, awaitingDecision, …) rather than
 * "[object Object]".
 *
 * Pending-approval tokens are stored on the engine when available (so they
 * survive executor-instance boundaries within a run), falling back to a local
 * ephemeral Map for headless / test contexts where no engine is wired.
 */
export async function handleModifyWorkflow(
  rawInput: unknown,
  deps: ModifyWorkflowHandlerDeps,
): Promise<ToolResult> {
  const wrap = (out: unknown) => ({ success: true as const, output: JSON.stringify(out) });

  const parsed = modifyWorkflowInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    // The agent's input never even parsed, so `jw` isn't resolved yet — but
    // the observe contract still applies: surface the FULL current graph so
    // the agent self-corrects from observed reality. Resolve the def
    // read-only here, mirroring the handler's own target dispatch. Tolerate
    // a missing workflow → empty-graph render.
    const earlyDef = isJobTarget(deps.target)
      ? deps.workflowService.getJobWorkflow(deps.target.jobId)?.definition
      : deps.workflowService.getForAgent(deps.target.agentEntityId)?.definition;
    // Non-applied → loop-visible FAILURE (success:false), full structured
    // payload preserved in `error`. This is the syntactic-input-rejection
    // path: the tool input never parsed, so `jw` / the per-run streak store
    // are not yet resolved. We intentionally do NOT streak-count this class —
    // the consecutive-failure cap targets repeated SEMANTIC rejections of
    // well-formed batches (the production money-burn pattern); a malformed
    // tool call is already surfaced as is_error by `!result.success` and is a
    // distinct, rarer failure mode.
    return {
      success: false as const,
      error: JSON.stringify({
        applied: false,
        rejected: 'validation_error',
        message: parsed.error.message,
        topology: formatFullTopology(earlyDef ?? { nodes: [], edges: [] }),
      }),
    };
  }
  const input = parsed.data;

  // ---------------------------------------------------------------------------
  // 3a — Load workflow (target-dispatched)
  // ---------------------------------------------------------------------------

  const { target, runId, currentNodeId, agentId, workflowService, engine, chatPoster, awaiter, editorChannelId } = deps;

  const jobIdOrNull = isJobTarget(target) ? target.jobId : null;
  const templateAgentId = isTemplateTarget(target) ? target.agentEntityId : null;

  // Capture the master workflow's version at the START of THIS
  // handleModifyWorkflow call (before any ops are applied). This is the
  // correct optimistic-concurrency granularity: each modify_workflow
  // invocation reads the master once up front and, on the job-mode
  // propagation save below, asserts the master hasn't moved underneath it
  // since. A second concurrent run that bumped master between this read and
  // the save will trip the version-conflict guard, and we SKIP the master
  // mirror for this run (the job fork is already authoritative — the run
  // continues). If a single run makes multiple modify calls, each call
  // re-captures here, so each propagation is checked against the master
  // state as of that call.
  //
  // Scoped to job mode + a real agentId — that is the ONLY path that
  // performs the cross-run `saveForAgent(agentId, …)` propagation guarded
  // by expectedVersion. Template mode writes the master directly (its own
  // edit IS the authoritative write, no concurrent-fork race) and never
  // consumes this value, so we don't read it there.
  const masterAgentId = isJobTarget(target) ? target.agentEntityId : agentId;
  const masterVersionAtStart = (isJobTarget(target) && masterAgentId)
    ? workflowService.getForAgent(masterAgentId)?.version
    : undefined;

  const jw = isJobTarget(target)
    ? workflowService.getJobWorkflow(target.jobId)
    : workflowService.ensureDefaultForAgent(target.agentEntityId);

  if (!jw) {
    return { success: false, error: `modify_workflow: no workflow found for target ${JSON.stringify(target)}` };
  }

  // Observe half: every non-success return surfaces the FULL current
  // (pre-mutation) graph so the agent self-corrects from observed reality
  // instead of guessing node ids. `jw.definition` is the current def at this
  // point — no op has been applied yet.
  const currentTopology = (): string =>
    formatFullTopology(jw?.definition ?? { nodes: [], edges: [] });

  // Target-aware: an update_node-only refine of nodes the agent itself
  // authored in this per-job fork is build completion, not surgery — it
  // must not require the destructive chat-confirm surface (which the
  // normal agent-start ToolAgentLoop, where QuickTask refine answers land,
  // does not wire). See classifyOpsForTarget + the design spec.
  const classification = classifyOpsForTarget(input.ops, jw.definition, isJobTarget(target));

  // ---------------------------------------------------------------------------
  // 3b — Visit tracking (target-dispatched)
  // ---------------------------------------------------------------------------

  // Per-run modify-visit counters live on the engine (job mode) or on
  // _templateVisits (template mode), keyed by runId, so they survive across
  // node boundaries within a single run.
  const emptyVisits: ModifyVisits = Object.freeze({ addNodeCount: 0, callCount: 0, confirmationPromptCount: 0, consecutiveFailedModify: 0 });
  /** Read the LIVE per-run counters (engine in job mode, module map in template mode). */
  const readVisits = (): ModifyVisits => (isJobTarget(target)
    ? (engine?.getModifyVisits?.(runId) ?? emptyVisits)
    : (_templateVisits.get(runId) ?? emptyVisits));
  const visits = readVisits();

  const ctx: ValidateContext = {
    currentNodeId,
    runId,
    visitsSoFar: { ...visits },
    caps: {
      MAX_OPS_PER_MODIFY_CALL: CAPS.MAX_OPS_PER_MODIFY_CALL,
      MAX_MODIFY_CALLS_PER_RUN: CAPS.MAX_MODIFY_CALLS_PER_RUN,
      MAX_AGENT_ADDED_NODES_PER_RUN: CAPS.MAX_AGENT_ADDED_NODES_PER_RUN,
      MAX_CONFIRMATION_PROMPTS_PER_RUN: CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN,
    },
    idGen: {
      node: () => ids.workflowNode(),
      edge: () => ids.workflowEdge(),
    },
  };

  /** Increment a per-run modify-visit counter. Routes to engine (job) or _templateVisits (template). */
  const bump = (field: keyof ModifyVisits, delta: number): void => {
    if (isJobTarget(target)) {
      engine?.bumpModifyVisits?.(runId, field, delta);
    } else {
      const cur = _templateVisits.get(runId) ?? { addNodeCount: 0, callCount: 0, confirmationPromptCount: 0, consecutiveFailedModify: 0 };
      _templateVisits.set(runId, { ...cur, [field]: cur[field] + delta });
    }
  };

  // ---------------------------------------------------------------------------
  // Failure classification (CL6)
  // ---------------------------------------------------------------------------
  //
  // A non-applied REJECTION (validation_error / unsupported / quota /
  // rejected_by_user) is a genuine non-progress failure: it must be shaped as
  // a ToolResult `{ success:false, error }` so `ToolAgentLoop`'s
  // consecutive-same-tool-failure → `[REFLECTION:TOOL_FAILURE]` machinery
  // fires (it only counts `result.success === false`). The agent STILL gets
  // the full structured payload — now in `error` (a JSON string) rather than
  // `output` — so it can self-correct from the embedded `topology`/`message`.
  //
  // `awaitingDecision` is NOT a failure: it is a deliberate pause waiting for
  // the user's destructive-op confirmation. It keeps the `{ success:true }`
  // shape (so the loop does not treat the pause as a failed attempt) and
  // RESETS the consecutive-failure streak.

  /** Reset the consecutive-failure streak (live read so we cancel the exact current value). */
  const resetConsecutiveFailed = (): void => {
    const cur = readVisits().consecutiveFailedModify;
    if (cur !== 0) bump('consecutiveFailedModify', -cur);
  };

  /**
   * Shape a genuine non-applied rejection as a loop-visible FAILURE while
   * preserving the full structured payload in `error`. Increments the
   * consecutive-failure streak; once it would reach
   * `CAPS.MAX_CONSECUTIVE_FAILED_MODIFY`, returns a TERMINAL stop-and-ask
   * directive instead of the normal rejection (capping wasted spend on an
   * agent looping a broken batch).
   */
  const failWrap = (out: Record<string, unknown>): ToolResult => {
    bump('consecutiveFailedModify', 1);
    const streak = readVisits().consecutiveFailedModify;
    if (streak >= CAPS.MAX_CONSECUTIVE_FAILED_MODIFY) {
      return {
        success: false as const,
        error: JSON.stringify({
          applied: false,
          rejected: 'too_many_failed_attempts',
          message:
            `STOP: ${streak} consecutive failed modify_workflow attempts. ` +
            'Call inspect_workflow to see the exact current graph (real node ids), ' +
            'then either make one corrected call or ask the user — do NOT retry blindly.',
          topology: currentTopology(),
        }),
      };
    }
    return { success: false as const, error: JSON.stringify(out) };
  };

  // Three-pass up-front validation before any side effect.
  // See ServerToolExecutor.executeModifyWorkflow for the rationale on why all
  // three passes are required.
  const upfrontValidation = validateOps(input.ops, jw.definition, ctx);
  if (!upfrontValidation.ok) {
    return failWrap({ applied: false, rejected: 'validation_error', message: upfrontValidation.error, topology: currentTopology() });
  }
  try {
    const dry = applyOps(input.ops, jw.definition, ctx, input.thenTakeEdgeId);
    workflowService.validate(dry.def);
  } catch (err) {
    let message = (err as Error).message;
    // Zod's discriminated-union errors are dense — agents (sonnet in
    // particular) misread them as "this node type is not allowed" when in
    // reality the error is "data field missing/wrong shape for this type."
    // Surface a precise hint per type so the agent retries with the correct
    // payload instead of falling back to a different type.
    const hasChat = input.ops.some(o => o.kind === 'add_node' && (o as any).node?.type === 'chat');
    const hasTerminal = input.ops.some(o => o.kind === 'add_node' && (o as any).node?.type === 'terminal');
    const hasHttp = input.ops.some(o => o.kind === 'add_node' && (o as any).node?.type === 'http');
    const hasFile = input.ops.some(o => o.kind === 'add_node' && (o as any).node?.type === 'file');
    const hints: string[] = [];
    if (hasChat && /chat|instructions/i.test(message)) {
      hints.push('chat node REQUIRES `data.instructions` (string, 1-8000 chars). The `chat` type IS valid — do not switch types; re-submit with non-empty instructions.');
    }
    if (hasTerminal && /terminal|command/i.test(message)) {
      hints.push('terminal node REQUIRES `data.command` (string). Re-submit with a command.');
    }
    if (hasHttp && /(http|method|url)/i.test(message)) {
      hints.push('http node REQUIRES `data.method` and `data.url`. Re-submit with both.');
    }
    if (hasFile && /(file|op|path)/i.test(message)) {
      hints.push('file node REQUIRES `data.op` (read|write|append|delete|list) and `data.path`. Re-submit with both.');
    }
    if (hints.length > 0) {
      message = `${message}\n\nHINT: ${hints.join(' | ')}`;
    }
    return failWrap({ applied: false, rejected: 'validation_error', message, topology: currentTopology() });
  }

  // -------------------------------------------------------------------------
  // 3c — Destructive ops path — confirmation gate (target-dispatched)
  // -------------------------------------------------------------------------

  // Set when the typed approvalStore path recorded an explicit approve for
  // THIS call's exact ops/thenTakeEdgeId scope. When true, the apply path
  // below runs in-place (no token round-trip) and the legacy
  // token-revalidation block is skipped.
  let typedApprovalGranted = false;

  if (classification === 'destructive' && !input.pendingApprovalToken) {
    // First call: post a chat confirmation prompt and await the user's reply.
    //
    // CHECK CAPABILITY BEFORE ANY SIDE EFFECT. If we can't actually run the
    // confirmation flow end-to-end — because there's no chat surface to
    // ask the user, or no active loop to await the reply on — we must fail
    // up front without:
    //   - posting a chat message the user can't reply to,
    //   - burning a slot of the per-run confirmation quota,
    //   - or blocking forever on awaitNextUserMessage waiting for a
    //     reply that can never arrive (no chat surface).
    if (!chatPoster) {
      return failWrap({
        applied: false,
        rejected: 'unsupported',
        message: 'destructive modify_workflow requires a chat surface to confirm; none is wired for this run',
        topology: currentTopology(),
      });
    }

    // -----------------------------------------------------------------------
    // PRIMARY: typed approval channel.
    //
    // When an approvalStore is wired (production job runs), gate on an
    // EXPLICIT approve/reject decision recorded via
    // POST /api/workflow-approvals/:token instead of having the AGENT
    // classify a free-text "yes"/"no" reply. This collapses the legacy
    // two-call dance into a single call: we block here until the human
    // decides, then either fall straight through to apply (approve) or
    // return a structured rejection (reject). The scope-hash binding is
    // preserved implicitly — the SAME `input.ops` / `thenTakeEdgeId` are
    // applied in this very call, so there is no re-submit window for an
    // agent to swap the approved scope.
    //
    // Both surfaces use the typed channel. Job mode keys the pending
    // decision by `jobId` and posts via `chatPoster.post` (job-backed
    // channel). Template mode (the conversational template-editor surface,
    // `AgentConversationService`) keys by `agentEntityId` (stable per agent
    // — there is no run-scoped jobId) and posts via
    // `chatPoster.postToChannel` to the user's editor channel
    // (`editorChannelId`). The decision is recorded the same way for both:
    // POST /api/workflow-approvals/:token -> approvalStore.resolve. Without
    // this, destructive ops on the chat surface were structurally
    // impossible (no approvalStore reached the template branch, and the
    // legacy fallback needs an active-loop awaiter the chat surface never
    // wires) — the agent could diagnose graph surgery but never apply it.
    if (deps.approvalStore && (isJobTarget(target) || isTemplateTarget(target))) {
      // Template mode posts to the editor channel — bail upfront if no
      // channel is wired (mirrors the !chatPoster guard above), so we do
      // not issue a token / burn quota / block on a decision that can
      // never be delivered or answered.
      if (isTemplateTarget(target) && !editorChannelId) {
        return failWrap({
          applied: false,
          rejected: 'unsupported',
          message: 'destructive modify_workflow on the template-editor surface requires an editor channel to post the confirmation; none is wired for this run',
          topology: currentTopology(),
        });
      }

      if (visits.confirmationPromptCount >= CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN) {
        return failWrap({
          applied: false,
          rejected: 'confirmation_quota_exhausted',
          message: `too many confirmation prompts this run (max ${CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN})`,
          topology: currentTopology(),
        });
      }

      const summary = summarizeOps(input.ops, jw.definition);
      const scopeHash = hashApprovedScope(input.ops, input.thenTakeEdgeId);
      // Pending-decision key: job -> jobId; template -> agentEntityId.
      const approvalKey = isJobTarget(target) ? target.jobId : target.agentEntityId;
      const { token, decision } = deps.approvalStore.issue(approvalKey, { scopeHash });

      const confirmationMessage = `I want to update the workflow graph:\n\n${summary}\n\nWhy: ${input.reason}\n\nApprove or reject this change.`;
      const approvalMetadata = {
        workflowApproval: { token },
        choiceRequest: {
          question: confirmationMessage,
          options: ['Approve', 'Reject'],
          ...(input.reason ? { context: input.reason } : {}),
          allowCustom: true,
        },
      };
      // Deliver to whichever chat surface this target uses: job ->
      // chatPoster.post (job-backed channel); template ->
      // chatPoster.postToChannel (the user's editor channel). Both carry
      // the SAME message + metadata the client renders generically.
      const posted = isJobTarget(target)
        ? chatPoster.post({
            jobId: target.jobId,
            agentId,
            message: confirmationMessage,
            metadata: approvalMetadata,
          })
        : chatPoster.postToChannel({
            channelId: editorChannelId!,
            message: confirmationMessage,
            metadata: approvalMetadata,
          });

      if (!posted) {
        // Nothing delivered — release the pending entry so it doesn't
        // linger until its timeout, and fall through to the legacy
        // free-text path below (which performs its own capability checks
        // and will itself reject if the surface is unreachable).
        deps.approvalStore.resolve(token, 'reject', 'confirmation prompt not delivered');
      } else {
        bump('confirmationPromptCount', 1);
        // Blocks until the user records a decision via the typed endpoint,
        // or the store auto-rejects with 'timeout' after 5 minutes.
        const d = await decision;
        if (d.decision === 'reject') {
          return failWrap({
            applied: false,
            rejected: 'rejected_by_user',
            message: d.reason || 'rejected',
            topology: currentTopology(),
          });
        }
        // Approved. Fall straight through to the shared apply path below
        // (skipping BOTH the legacy free-text block and the
        // token-revalidation block). classification stays 'destructive'
        // but there's no token round-trip: the gate above IS the approval,
        // bound to this exact ops/thenTakeEdgeId scope.
        typedApprovalGranted = true;
      }
    }

    // Legacy free-text fallback runs only when the typed path was not taken.
    if (!typedApprovalGranted) {

    // In job mode, the awaiter comes from the engine's registered active loop.
    // In template mode, the awaiter is supplied directly via deps.awaiter.
    const handle = isJobTarget(target) ? engine?.getActiveLoop?.(target.jobId) : awaiter;
    if (!handle?.awaitNextUserMessage) {
      return failWrap({
        applied: false,
        rejected: 'unsupported',
        message: 'destructive modify_workflow requires an active loop that supports awaitNextUserMessage; none is registered',
        topology: currentTopology(),
      });
    }

    if (visits.confirmationPromptCount >= CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN) {
      return failWrap({
        applied: false,
        rejected: 'confirmation_quota_exhausted',
        message: `too many confirmation prompts this run (max ${CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN})`,
        topology: currentTopology(),
      });
    }

    const summary = summarizeOps(input.ops, jw.definition);
    const confirmationMessage = `I want to update the workflow graph:\n\n${summary}\n\nWhy: ${input.reason}\n\nReply with your decision. I will read your message and decide whether to proceed with the change.`;

    const posted = isJobTarget(target)
      ? chatPoster.post({ jobId: target.jobId, agentId, message: confirmationMessage })
      : (editorChannelId ? chatPoster.postToChannel({ channelId: editorChannelId, message: confirmationMessage }) : false);

    // chatPoster.post/postToChannel returns false when there is no backing
    // channel (headless runs have chatPoster wired but no channelId).
    // In that case nothing was actually delivered — bail BEFORE bumping
    // quota or awaiting a reply that can never arrive.
    if (!posted) {
      return failWrap({
        applied: false,
        rejected: 'unsupported',
        message: 'destructive modify_workflow requires a chat surface that can deliver the confirmation prompt; this job has no backing chat channel',
        topology: currentTopology(),
      });
    }
    bump('confirmationPromptCount', 1);

    try {
      // Blocks until the user replies in chat, or until the run is aborted.
      // There is no silent timeout — destructive-op confirmation is a real
      // user gate; falling through after N minutes would let the agent
      // proceed without an answer, which is the bug this contract prevents.
      const reply = await handle.awaitNextUserMessage(jobIdOrNull ?? templateAgentId!);
      const approvedHash = hashApprovedScope(input.ops, input.thenTakeEdgeId);
      const token = ids.workflowNode(); // stable random ID

      const approvalEntry = { opsHash: approvedHash, jobId: jobIdOrNull, runId };
      if (isJobTarget(target) && engine?.setPendingApproval) {
        engine.setPendingApproval(token, approvalEntry);
      } else {
        // Fallback: store locally. In template mode or when no engine is wired
        // (test contexts), approvals live in the module-level local map.
        _localPendingApprovals.set(token, approvalEntry);
      }
      // A deliberate pause waiting for the user — NOT a failed attempt.
      // Keep the success shape (so the loop does not register a failure)
      // and clear any prior consecutive-failure streak.
      resetConsecutiveFailed();
      return wrap({
        applied: false,
        awaitingDecision: true,
        userReply: reply,
        diffSummary: summary,
        pendingApprovalToken: token,
        topology: currentTopology(),
      });
    } catch (err) {
      // Only rejection paths now: run aborted, or another await already
      // pending. Both are terminal for this confirmation gate.
      const msg = (err as Error).message;
      return failWrap({ applied: false, rejected: 'unsupported', message: msg, topology: currentTopology() });
    }
    } // end legacy free-text fallback (!typedApprovalGranted)
  }

  // -------------------------------------------------------------------------
  // Destructive ops with a pendingApprovalToken — validate and consume
  // -------------------------------------------------------------------------

  if (classification === 'destructive' && input.pendingApprovalToken) {
    const entry = isJobTarget(target) && engine?.getPendingApproval
      ? engine.getPendingApproval(input.pendingApprovalToken)
      : _localPendingApprovals.get(input.pendingApprovalToken);

    if (!entry) {
      return failWrap({ applied: false, rejected: 'validation_error', message: 'unknown pendingApprovalToken', topology: currentTopology() });
    }
    if (entry.opsHash !== hashApprovedScope(input.ops, input.thenTakeEdgeId)) {
      return failWrap({
        applied: false,
        rejected: 'validation_error',
        message: 'approved-scope hash mismatch — ops or thenTakeEdgeId changed since the token was issued',
        topology: currentTopology(),
      });
    }
    if (entry.jobId !== jobIdOrNull || entry.runId !== runId) {
      return failWrap({ applied: false, rejected: 'validation_error', message: 'token issued for a different session', topology: currentTopology() });
    }
    // Consume the token — one-shot.
    if (isJobTarget(target) && engine?.deletePendingApproval) {
      engine.deletePendingApproval(input.pendingApprovalToken);
    } else {
      _localPendingApprovals.delete(input.pendingApprovalToken);
    }
    // Fall through to the apply path below.
  }

  // -------------------------------------------------------------------------
  // Apply path (additive ops, or destructive after token validation)
  // -------------------------------------------------------------------------

  // Re-validate after the gate: state may have changed between the first
  // call and the token re-submit.
  const validation = validateOps(input.ops, jw.definition, ctx);
  if (!validation.ok) {
    return failWrap({ applied: false, rejected: 'validation_error', message: validation.error, topology: currentTopology() });
  }

  // ---------------------------------------------------------------------------
  // 3d — Save path (target-dispatched)
  // ---------------------------------------------------------------------------

  let applied: ApplyResult;
  try {
    applied = applyOps(input.ops, jw.definition, ctx, input.thenTakeEdgeId);

    if (isJobTarget(target)) {
      const saved = workflowService.saveJobWorkflow(target.jobId, applied.def);
      try {
        deps.onJobWorkflowApplied?.(target.jobId, saved.updatedAt);
      } catch (err) {
        // Canvas invalidation is best-effort; the workflow fork save already
        // succeeded and refresh-on-reload still reads the persisted graph.
        console.warn('[modify_workflow] job workflow invalidation failed:', err);
      }
      // Promote to master so durable concerns take effect across future runs.
      //
      // Rationale: the agent-built graph IS the agent's persistent pipeline —
      // not a one-shot experiment. Without this propagation:
      //   * cron triggers configured by the agent never fire (the scheduler
      //     reads master via cronSyncClient.scheduleSync, which is only called
      //     in saveForAgent — never saveJobWorkflow);
      //   * every new job re-forks the original 2-node seed and re-builds
      //     from scratch, with no memory of past pipeline design;
      //   * users can't browse a stable "this is what my agent does" view —
      //     each job has its own ephemeral fork.
      //
      // Industry parallel: n8n / Zapier / Temporal all treat the workflow
      // definition as durable and runs as ephemeral. Editor edits = master
      // edits. RunHQ's modify_workflow is the agent acting as the editor.
      //
      // Safety:
      //   * destructive ops (delete_node, update_node on non-trigger, etc.)
      //     are already gated by the user-confirmation flow above — we only
      //     reach this code path after user approval (or for purely additive
      //     batches);
      //   * if the master save fails (e.g. validation, concurrency), we log
      //     and continue: the JOB has the correct fork and will execute.
      //     Surface the divergence in the log so operators can investigate.
      //   * concurrent jobs on the same agent: optimistic concurrency via a
      //     version check. We pass the master version captured at the start
      //     of this call as `expectedVersion`; if another run bumped master
      //     since, saveForAgent throws and we SKIP the master mirror for
      //     this run rather than clobbering the concurrent writer. The job
      //     fork is already saved and authoritative for THIS run — the run
      //     continues uninterrupted; the cross-run master sync is simply
      //     deferred to whichever writer wins.
      if (masterAgentId) {
        try {
          workflowService.saveForAgent(
            masterAgentId,
            applied.def,
            masterVersionAtStart !== undefined ? { expectedVersion: masterVersionAtStart } : undefined,
          );
        } catch (err) {
          console.warn(`[modify_workflow] master propagation skipped for agent ${masterAgentId}: concurrent modification (or save failure) — job fork is authoritative for this run, master mirror deferred:`, (err as Error).message);
        }
      }
    } else {
      // Template mode — save directly to the agent's master workflow.
      const saved = workflowService.saveForAgent(templateAgentId!, applied.def);
      try {
        deps.onTemplateWorkflowApplied?.(templateAgentId!, saved.version);
      } catch (err) {
        // Canvas invalidation is best-effort; the workflow save already
        // succeeded and the end-of-run refresh path is still a fallback.
        console.warn('[modify_workflow] template workflow invalidation failed:', err);
      }
    }
  } catch (err) {
    return failWrap({ applied: false, rejected: 'validation_error', message: (err as Error).message, topology: currentTopology() });
  }

  // Successful apply — real forward progress. Clear any consecutive-failure
  // streak so a later isolated rejection doesn't inherit a stale count.
  resetConsecutiveFailed();
  bump('callCount', 1);
  bump('addNodeCount', applied.addedNodeIds.length);

  if (isJobTarget(target)) {
    engine?.emitWorkflowEvent?.({
      type: 'workflow.graph.mutated',
      runId,
      jobId: target.jobId,
      byNodeId: currentNodeId,
      ops: input.ops,
      occurredAt: Date.now(),
    });
  }
  // Template-target live invalidation happens immediately after save via
  // onTemplateWorkflowApplied above. The AgentEditorChatService completion
  // broadcast remains a fallback for older callers and missed events.

  const topology = formatFullTopology(applied.def);

  // Advisory secret-reference check (never blocks an apply): an invented
  // `{{secret.NAME}}` is invisible until the run fails on an unresolved
  // secret — surface it NOW so the agent fixes the name in the same turn.
  let secretWarnings: Record<string, unknown> | undefined;
  if (deps.listSecretNames) {
    try {
      const known = deps.listSecretNames();
      const unknown = findUnknownSecretRefs(applied.def, known);
      if (unknown.length > 0) {
        secretWarnings = {
          unknownSecretRefs: unknown,
          existingSecretNames: [...known].sort(),
          hint:
            'These referenced Secret Variables do NOT exist yet, so the run will fail to resolve them. ' +
            'If an existing name above is the same credential, update the node to reference it. ' +
            'If the user already provided the value in chat, store it with set_secret. ' +
            'Otherwise tell the user to add the missing name(s) in Project Settings → Secret Variables before running.',
        };
      }
    } catch (err) {
      console.warn('[modify_workflow] secret-reference check skipped:', (err as Error).message);
    }
  }

  // Advisory cross-node reference check (never blocks an apply): the agent
  // routinely wired downstream nodes with a friendly nickname id
  // (`{{wnode_publish.body.id}}`) or the wrong field path (`{{httpNode.output.id}}`
  // — http exposes `.body`), which only surfaced at run time as
  // `templating: unresolved reference …` and sent the repair loop guessing.
  // Surface it NOW with the real field names so the agent fixes it this turn.
  let nodeRefWarnings: Record<string, unknown> | undefined;
  try {
    const bad = findUnresolvedNodeRefs(applied.def);
    if (bad.length > 0) {
      nodeRefWarnings = {
        unresolvedNodeRefs: bad,
        hint:
          'These {{nodeId.field}} references will fail at run time. Fix each: use the EXACT node id shown in the topology (never a nickname like "wnode_publish"), and the correct output field — http nodes expose {{node.body}}/{{node.status}}/{{node.headers}} (a created record id is {{node.body.id}}, NOT {{node.output.id}}); terminal nodes expose {{node.output}}/{{node.stdout}}; an agentic node (one with instructions) exposes whatever fields it provide_outputs, at the top level ({{node.fieldName}}, not {{node.output.fieldName}}).',
      };
    }
  } catch (err) {
    console.warn('[modify_workflow] node-reference check skipped:', (err as Error).message);
  }

  return wrap({
    applied: true,
    addedNodeIds: applied.addedNodeIds,
    addedEdgeIds: applied.addedEdgeIds,
    updatedNodeIds: applied.updatedNodeIds,
    deletedNodeIds: applied.deletedNodeIds,
    deletedEdgeIds: applied.deletedEdgeIds,
    localRefs: applied.localRefs,
    topology,
    ...(secretWarnings ? { secretWarnings } : {}),
    ...(nodeRefWarnings ? { nodeRefWarnings } : {}),
    ...(applied.takenEdgeId !== undefined ? { takenEdgeId: applied.takenEdgeId } : {}),
  });
}

/**
 * Fallback local approval store for test contexts and template-mode sessions
 * where no engine is injected. In job-mode production the engine is always
 * wired so this map stays empty for those calls.
 * Module-level so it doesn't leak between handler calls that share no engine.
 */
const _localPendingApprovals = new Map<string, { opsHash: string; jobId: string | null; runId: string }>();

/**
 * Per-session modify-visit counters for template-mode calls (no engine).
 * Keyed by runId (which in template mode is the agentEntityId or a session id).
 */
const _templateVisits = new Map<string, ModifyVisits>();

/**
 * Extract `takenEdgeId` from a `handleModifyWorkflow` ToolResult, when the
 * apply succeeded and the agent declared a routing intent via
 * `thenTakeEdgeId`. Returns undefined for additive-without-route,
 * awaiting-decision, rejected, or any other shape.
 *
 * Used by the three state-loop executors (terminal / http / file)
 * to surface the routing decision back to `stateAgentLoop` so the loop can
 * exit with the new edge as its final routing decision — bypassing the
 * separate `route` tool, whose enum was frozen to pre-mutation edges at
 * loop start.
 */
export function extractTakenEdgeId(result: ToolResult): string | undefined {
  if (!result.success || typeof result.output !== 'string') return undefined;
  try {
    const parsed = JSON.parse(result.output) as { applied?: boolean; takenEdgeId?: unknown };
    if (parsed.applied === true && typeof parsed.takenEdgeId === 'string') {
      return parsed.takenEdgeId;
    }
  } catch {
    // Not JSON or unexpected shape — no routing intent to surface.
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// buildModifyWorkflowTool
// ---------------------------------------------------------------------------

/**
 * Shared input schema for the `modify_workflow` tool. Identical regardless of
 * whether the tool targets a job's forked workflow or an agent's master
 * template — only the description string differs between the two variants.
 *
 * The schema is a verbatim copy of the entry in
 * `packages/runtime/src/tools.ts` AGENT_TOOLS. Both surfaces must stay in
 * sync — if you update one, update the other. The runtime package's
 * `ToolAgentLoop` path gets this definition through `AGENT_TOOLS`; the
 * `stateAgentLoop` path for terminal/http/file nodes uses this
 * function. Having a single source of truth here (rather than divergent
 * inline literals in each executor) makes drift easier to spot.
 */
const MODIFY_WORKFLOW_INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    ops: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        oneOf: [
          {
            properties: {
              kind: { const: 'add_node' },
              localRef: { type: 'string', description: 'Optional short name to reference this node from later ops in the same batch (e.g. "@my_node" as an edge source/target).' },
              node: {
                type: 'object',
                required: ['type', 'data'],
                properties: {
                  type: { type: 'string', enum: ['terminal', 'http', 'file', 'chat', 'trigger', 'end'], description: 'Node type. Required `data` fields per type: `terminal` { command: string, instructions?: string }; `http` { method: string, url: string (MUST be a syntactically valid URL with the real destination host INLINED — the host/base-URL is non-sensitive CONFIG, NOT a credential, so NEVER write `https://{{secret.HOST}}/…` (a secret in the host position throws an unresolved-reference at run time and the pipeline can never run); if the destination is genuinely unknown, use an OBVIOUS literal placeholder like "https://REPLACE-WITH-REAL-HOST/path", never a non-URL sentinel and never a `{{secret.…}}` in the host position), body?: any, headers?: object, instructions?: string }; `file` { op: "read"|"write"|"append", path: string, content?: string, instructions?: string }; `chat` { instructions: string (REQUIRED, 1-8000 chars), label?: string } — chat node MUST have non-empty instructions; `trigger` { kind: "job-started"|"cron"|"webhook"|"widget-message", schedule?: string, secretToken?: string }; `end` { label?: string }. SECRETS: never inline a token/password/key. Reference a project Secret Variable by NAME as `{{secret.NAME}}` inside the http url/headers/body or the terminal command — e.g. an http header `Authorization: "Bearer {{secret.GH_TOKEN}}"`, or a public endpoint with no auth at all. Secret NAMEs MUST be UPPER_SNAKE_CASE ([A-Z_][A-Z0-9_]*). REUSE an existing secret name when one is disclosed to you (e.g. in an <environment_context> block) and it is the same credential — a near-miss invented name fails the run on an unresolved secret; successful applies return `secretWarnings` listing referenced names that do not exist. There is no `auth`, `credentials`, or `pendingCredentialFields` field. When a referenced secret has not been provided yet, BUILD the node now referencing `{{secret.NAME}}` and TELL THE USER in chat to add a Secret Variable with that NAME in Project Settings (or the node’s Secret Variables panel) — never ask for the raw value in chat and never stall.' },
                  position: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
                  data: { type: 'object' },
                },
              },
            },
            required: ['kind', 'node'],
          },
          {
            properties: {
              kind: { const: 'add_edge' },
              localRef: { type: 'string' },
              edge: {
                type: 'object',
                required: ['source', 'target'],
                properties: {
                  source: { type: 'string', description: 'Existing node id, or "@localRef" of a node added in this batch.' },
                  target: { type: 'string' },
                  data: { type: 'object', properties: { description: { type: 'string' }, isDefault: { type: 'boolean' } } },
                },
              },
            },
            required: ['kind', 'edge'],
          },
          { properties: { kind: { const: 'update_node' }, nodeId: { type: 'string' }, patch: { type: 'object', description: 'Fields to merge into the existing node.data. CANONICAL SHAPE is flat: { kind: "cron", schedule: "0 9 * * *" } — NOT wrapped as { data: { kind: ... } }. Wrapped shape is auto-unwrapped for backward compat but emits a warning. The patched fields replace any same-named existing field; other fields are preserved.' } }, required: ['kind', 'nodeId', 'patch'] },
          { properties: { kind: { const: 'delete_node' }, nodeId: { type: 'string' } }, required: ['kind', 'nodeId'] },
          { properties: { kind: { const: 'delete_edge' }, edgeId: { type: 'string' } }, required: ['kind', 'edgeId'] },
        ],
      },
      description: 'Ordered list of graph operations to apply atomically.',
    },
    reason: { type: 'string', description: 'Short rationale, surfaced in the chat confirmation (if destructive) and in the run timeline.' },
    thenTakeEdgeId: { type: 'string', description: 'Optional. After applying, traverse this edge as the next step. Accepts a real edge id or "@localRef" of an edge added in this batch.' },
    pendingApprovalToken: { type: 'string', description: 'Echo back the token from a prior awaitingDecision response to apply a destructive batch. Required to bypass the chat-confirmation gate; the server hashes the approved scope (the SAME `ops` array AND the SAME `thenTakeEdgeId`) when issuing the token, so changing either field between the two calls invalidates it.' },
  },
  required: ['ops', 'reason'],
};

/**
 * Returns the `modify_workflow` Tool definition for use in a `stateAgentLoop`
 * `workTools` array.
 *
 * Pass `{ targetKind: 'template' }` when building the tool for an agent that
 * edits its own master workflow template (e.g. the template-editor chat
 * agent). The default (`targetKind: 'job'` or no args) returns the
 * job-flavored description used by all existing callers.
 *
 * The `input_schema` is identical for both variants — only the `description`
 * differs, so callers that pass no arguments are entirely unaffected.
 */
export function buildModifyWorkflowTool(opts: { targetKind?: 'job' | 'template' } = {}): Tool {
  const targetKind = opts.targetKind ?? 'job';
  const description = targetKind === 'template'
    ? "Modify the agent's master workflow template. Changes are durable and take effect for every future run of this agent. Use this when the user asks for graph changes via chat. Destructive batches (update_node / delete_node / delete_edge) require a two-call flow: (1) submit without a pendingApprovalToken — the user is shown the diff and replies in chat; you receive { awaitingDecision: true, userReply, pendingApprovalToken }. (2) Read userReply; if approval, re-submit the SAME `ops` and `thenTakeEdgeId` with the token; if rejection, don't re-call. On success, the response includes `topology` showing the current graph; trust it for subsequent reasoning. New nodes/edges are stamped with addedBy='agent'."
    : "Modify the running job's workflow graph as an atomic batch. Use this when the existing graph cannot reach the main objective: add nodes/edges to extend, update/delete to revise. Destructive batches (update_node / delete_node / delete_edge) require a two-call flow: (1) submit the batch without a pendingApprovalToken — the user is shown the diff and replies in chat; you receive { awaitingDecision: true, userReply, pendingApprovalToken } back. (2) Read userReply. If you judge it as approval, re-submit the SAME `ops` array AND the SAME `thenTakeEdgeId` with `pendingApprovalToken` set to the returned token. The server hashes the approved scope (ops + thenTakeEdgeId) when issuing the token — any change to either between the two calls invalidates the token. If you judge the userReply as rejection, simply don't re-call; the run continues without the modification. On a successful apply, the response includes a `topology` field showing the current node + outgoing edges in the post-apply graph; trust that over the static workflow_topology block in the system prompt for any subsequent reasoning. The graph mutation is scoped to this job's forked workflow only; the master agent workflow is never touched. New nodes/edges are stamped with addedBy='agent' so the human reviewer can tell them apart.";

  return {
    name: 'modify_workflow',
    description,
    input_schema: MODIFY_WORKFLOW_INPUT_SCHEMA,
  };
}
