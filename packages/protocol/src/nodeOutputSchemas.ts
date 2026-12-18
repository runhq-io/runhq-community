// Output contracts each workflow node type publishes into the run ctx.
//
// These are documentation-and-discovery surfaces, not runtime validators.
// For HTTP body, Agent message, Terminal stdout, and webhook trigger
// payloads the meaningful structure is dynamic — only known per-call. The
// schemas describe the *envelope* each executor returns under
// `ctx[nodeId]`. UIs use them to render the "Outputs" and "Available
// variables" sections in the node inspector and to teach authors how to
// reference upstream values via `{{nodeId.field}}` templating.

import type { TriggerData, WorkflowNodeType } from './workflow.js';

export interface NodeOutputField {
  /** Field name (e.g. 'body', 'status'). For nested types, dot notation. */
  name: string;
  /** Display-only TypeScript-flavoured label (not enforced at runtime). */
  type: string;
  /** Short human description shown in the inspector chip tooltip. */
  description: string;
}

export interface NodeOutputSchema {
  /** One-line summary of what this node publishes. */
  summary: string;
  /** Top-level fields available downstream via `{{nodeId.field}}`. */
  fields: NodeOutputField[];
  /** True when additional top-level fields may be produced dynamically. */
  allowsDynamicFields?: boolean;
}

/**
 * Output schemas for every node type *except* `trigger`. Trigger payload
 * varies by `data.kind` — resolve via {@link triggerOutputForKind}.
 */
export const NODE_OUTPUT_SCHEMAS: Record<Exclude<WorkflowNodeType, 'trigger'>, NodeOutputSchema> = {
  http: {
    summary: 'HTTP response. Body is parsed JSON when content-type is application/json, else raw text.',
    fields: [
      { name: 'status', type: 'number', description: 'HTTP status code (e.g. 200).' },
      { name: 'headers', type: 'Record<string,string>', description: 'Response headers, lower-cased keys.' },
      { name: 'body', type: 'unknown', description: 'Parsed JSON body, or raw text when not JSON. Inner shape is dynamic.' },
    ],
  },
  terminal: {
    summary: 'Process exit code, captured streams, and duration.',
    fields: [
      { name: 'exitCode', type: 'number', description: 'Process exit code (0 = success).' },
      { name: 'stdout', type: 'string', description: 'Captured standard output.' },
      { name: 'stderr', type: 'string', description: 'Captured standard error.' },
      { name: 'durationMs', type: 'number', description: 'Wall-clock duration in milliseconds.' },
    ],
  },
  file: {
    summary: 'File operation result. Populated fields depend on `op`.',
    fields: [
      { name: 'content', type: 'string | undefined', description: 'File contents (read op only).' },
      { name: 'bytesWritten', type: 'number | undefined', description: 'Bytes written (write/append op).' },
      { name: 'entries', type: 'string[] | undefined', description: 'Directory entries (list op).' },
      { name: 'deleted', type: 'boolean | undefined', description: 'True when delete op succeeded.' },
    ],
  },
  chat: {
    summary: 'Pure-reasoning node output. If final text is JSON, parsed fields are exposed for downstream nodes.',
    allowsDynamicFields: true,
    fields: [
      { name: 'message', type: 'string', description: 'Final assistant text produced by the chat node\'s reasoning.' },
      { name: 'output', type: 'unknown | undefined', description: 'Parsed JSON value when the message is valid JSON; undefined for plain text.' },
      { name: 'tokensConsumed', type: 'number', description: 'Total LLM tokens consumed by the node.' },
    ],
  },
  worktree: {
    summary: 'Isolated git worktree + branch provisioned for the job. Downstream Terminal nodes run inside it.',
    fields: [
      { name: 'branch', type: 'string', description: 'The created branch (e.g. session/<jobId>/ticket-<id>).' },
      { name: 'worktreePath', type: 'string', description: 'Absolute path to the isolated worktree checkout.' },
      { name: 'baseBranch', type: 'string', description: 'The branch the worktree was forked from.' },
    ],
  },
  'live-coder': {
    summary: 'Delivers the incoming chat/live-session message to the live coder (claude/codex) in its PTY: injects keystrokes if it is already running, else runs the resume command.',
    fields: [
      { name: 'sessionId', type: 'string', description: 'The PTY session the message was delivered to.' },
      { name: 'branch', type: "'injected' | 'resumed'", description: 'injected = typed into the live TUI; resumed = ran the resume command (coder was not running).' },
      { name: 'delivered', type: 'boolean', description: 'Always true once the message was delivered.' },
    ],
  },
  end: {
    summary: 'Terminal sink. Visiting an end node finishes the run; the engine emits `workflow.run.finished` (status: completed) immediately after this step.',
    fields: [
      { name: 'label', type: 'string | undefined', description: 'Optional label authored on the end node (e.g. "Success", "Cancelled").' },
    ],
  },
};

/**
 * Resolve a trigger node's output schema based on its kind. The shape
 * differs because each kind starts a run differently:
 *
 *  - `job-started`: no external payload; the engine seeds only `startedAt`.
 *  - `cron`: emits the cron `fireTime`.
 *  - `webhook`: forwards the inbound POST's body and headers verbatim
 *    (body shape is whatever the caller sent — can't be enumerated statically).
 */
export function triggerOutputForKind(kind: TriggerData['kind']): NodeOutputSchema {
  switch (kind) {
    case 'job-started':
      return {
        summary: 'Run started by job creation. No external payload.',
        fields: [
          { name: 'startedAt', type: 'number', description: 'Epoch ms when the job started.' },
        ],
      };
    case 'cron':
      return {
        summary: 'Run fired by the cron schedule.',
        fields: [
          { name: 'fireTime', type: 'string', description: 'ISO-8601 timestamp the cron fired at.' },
        ],
      };
    case 'webhook':
      return {
        summary: 'Run fired by an inbound webhook POST. Body shape is whatever the caller sent.',
        fields: [
          { name: 'body', type: 'unknown', description: 'Parsed JSON body sent by the caller. Inner shape is dynamic.' },
          { name: 'headers', type: 'Record<string,string>', description: 'Inbound request headers, lower-cased keys.' },
          { name: 'receivedAt', type: 'number', description: 'Epoch ms when the request arrived.' },
        ],
      };
    case 'widget-message':
      return {
        summary: 'Run fired when a staff widget message arrives for this coder job.',
        fields: [
          { name: 'message',        type: 'string',  description: 'The text of the incoming widget message.' },
          { name: 'conversationId', type: 'string',  description: 'Widget conversation ID the message belongs to.' },
          { name: 'actor',          type: 'unknown', description: 'Sender info: { externalUserId: string; name?: string | null }.' },
          { name: 'kind',           type: 'string',  description: 'Always "widget-message".' },
        ],
      };
    case 'chat-message':
      return {
        summary: 'Run fired when any user sends a message in the live chat / live session for this coder job.',
        fields: [
          { name: 'message',        type: 'string',  description: 'The text of the incoming chat message.' },
          { name: 'conversationId', type: 'string',  description: 'Widget conversation ID the message belongs to (when it originated from the live session).' },
          { name: 'actor',          type: 'unknown', description: 'Sender info: { externalUserId: string; name?: string | null }.' },
          { name: 'kind',           type: 'string',  description: 'Always "chat-message".' },
        ],
      };
  }
}

/** A well-known variable group exposed in every executor's `ctx`. */
export interface WellKnownVariableGroup {
  /** Variable prefix as used in templating (e.g. `$job`). */
  prefix: string;
  /** Short label shown above the field list. */
  label: string;
  /** One-line explanation of when/how the group is populated. */
  description: string;
  fields: NodeOutputField[];
}

/**
 * `$job` — task context resolved by the engine before the first step runs.
 * Mirrors the `JobContext` shape produced by `JobContextResolver`.
 * Optional fields are present only when the job has a backing task/channel.
 */
export const JOB_CONTEXT_VARIABLES: WellKnownVariableGroup = {
  prefix: '$job',
  label: 'Task context',
  description: 'Resolved per-run from the job and its task. Optional fields are present only when the job is linked to a task.',
  fields: [
    { name: 'jobId', type: 'string', description: 'Job (run context) identifier.' },
    { name: 'agentName', type: 'string', description: 'Display name of the agent owning the job.' },
    { name: 'taskId', type: 'string | undefined', description: 'Linked task ID, if any.' },
    { name: 'taskTitle', type: 'string | undefined', description: 'Linked task title.' },
    { name: 'taskDescription', type: 'string | undefined', description: 'Linked task description.' },
    { name: 'allTaskDetails', type: 'string | undefined', description: 'Full task body (markdown).' },
    { name: 'liveChatInstructions', type: 'string', description: "How the coder talks to the people on the ticket: the reporter via `runhq say` / `runhq milestone` for a widget ticket, its own reply for a member's." },
    { name: 'projectPath', type: 'string | undefined', description: 'Filesystem path of the active project.' },
    { name: 'gitWorktreePath', type: 'string | undefined', description: 'Isolated worktree the job runs in, when it has one.' },
    { name: 'channelId', type: 'string | undefined', description: 'Chat channel ID for side-effect scoping.' },
  ],
};

/**
 * `$coder` — populated ONLY for nodes that drive a coder CLI: a Live Coder node,
 * or a Terminal node tagged `liveCoder.kind`. Any other node referencing it fails
 * at run time, so the inspector only offers it where it actually resolves.
 */
export const CODER_CONTEXT_VARIABLES: WellKnownVariableGroup = {
  prefix: '$coder',
  label: 'Coder session',
  description: 'The resumable coder session pinned to this task. Codex only — Claude Code resumes by named session (`--resume task:{{$job.taskId}}`).',
  fields: [
    {
      name: 'sessionId',
      type: 'string',
      description: "Codex session id to resume, or '' on the first launch (start fresh).",
    },
  ],
};
