import { z } from 'zod';

// Secret-variable name convention (env-var style, SCREAMING_SNAKE_CASE; may start
// with an underscore). Mirrors SECRET_NAME_RE in EnvSecretsStore on the server.
const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

export const httpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

// Matches a `{{...}}` template placeholder anywhere in a string.
const TEMPLATE_REF_RE = /\{\{[^}]+\}\}/;

/**
 * A URL field that may contain `{{...}}` template placeholders (e.g.
 * `{{secret.WP_URL}}/wp-json/wp/v2/posts` or `{{wnode_x.endpoint}}`), resolved
 * at run time from ctx/secrets. When the string contains NO placeholder it must
 * be a valid absolute URL; when it does, we accept it as-is — a templated string
 * cannot be statically validated, and the http executor resolves it and runs the
 * result through the SSRF guard at run time. Without this, `z.string().url()`
 * rejected every secret-templated endpoint, pushing design agents off the http
 * node onto fragile terminal `curl`.
 */
const templatedUrlSchema = z.string().min(1).refine(
  s => TEMPLATE_REF_RE.test(s) || z.string().url().safeParse(s).success,
  { message: 'must be a valid URL or contain a {{...}} template reference' },
);

export const positionSchema = z.object({ x: z.number(), y: z.number() });

/**
 * Sentinel position the server stamps on agent-added nodes that lack a
 * `position` field. Treated by the client as "this node needs layout":
 * `hasUnpositionedNodes()` in `client/src/components/workflow/autoLayout.ts`
 * triggers dagre auto-layout when any node sits at this coordinate. The
 * server defaults to this in `server/src/workflow/modifyWorkflow.ts`. Keep
 * the two in lockstep — there is no schema-level flag backstopping this.
 */
export const DEFAULT_AGENT_NODE_POSITION = { x: 320, y: 240 } as const;

export const provenanceSchema = {
  addedBy: z.enum(['human', 'agent']).optional(),
  addedInRunId: z.string().min(1).optional(),
} as const;

export const workflowFlagsSchema = z.object({
  allowAgentModification: z.boolean().optional(),
});

export const triggerDataSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('job-started'),    label: z.string().optional() }),
  z.object({ kind: z.literal('cron'),           schedule: z.string().min(1).max(120), timezone: z.string().optional() }),
  z.object({ kind: z.literal('webhook'),        secretToken: z.string().min(32) }),
  z.object({ kind: z.literal('widget-message'), label: z.string().optional() }),
  z.object({ kind: z.literal('chat-message'),   label: z.string().optional() }),
]);

const baseFields = {
  id: z.string().min(1),
  position: positionSchema,
};

export const workflowNodeSchema = z.discriminatedUnion('type', [
  z.object({ ...baseFields, ...provenanceSchema, type: z.literal('trigger'),  data: triggerDataSchema }),
  z.object({ ...baseFields, ...provenanceSchema, type: z.literal('terminal'), data: z.object({ command: z.string(), cwd: z.string().optional(), terminalId: z.string().min(1).max(64).optional(), instructions: z.string().max(8_000).optional(), label: z.string().max(200).optional(), captureOutput: z.boolean().optional(), secrets: z.array(z.string().regex(SECRET_NAME_RE, 'secret name must match [A-Z_][A-Z0-9_]*')).optional(), liveCoder: z.object({ kind: z.enum(['claude', 'codex']), chatPrompt: z.string().max(64_000).optional() }).optional() }) }),
  z.object({ ...baseFields, ...provenanceSchema, type: z.literal('http'),     data: z.object({ method: httpMethodSchema, url: templatedUrlSchema, headers: z.record(z.string(), z.string()).optional(), body: z.unknown().optional(), instructions: z.string().max(8_000).optional(), label: z.string().max(200).optional(), failOnHttpError: z.boolean().optional() }) }),
  z.object({ ...baseFields, ...provenanceSchema, type: z.literal('file'),     data: z.object({ op: z.enum(['read','write','append','delete','list']), path: z.string().min(1), content: z.string().optional(), instructions: z.string().max(8_000).optional(), label: z.string().max(200).optional() }) }),
  // chat: pure-reasoning node. No work tools — just thinks, optionally calls
  // ask_user / modify_workflow, and routes. Replaces the awkward "terminal
  // node that never touches the terminal" pattern for content-generation /
  // coordinator steps. `instructions` is required (no instructions = nothing
  // for the node to do).
  z.object({ ...baseFields, ...provenanceSchema, type: z.literal('chat'),     data: z.object({ instructions: z.string().min(1).max(8_000), label: z.string().max(200).optional() }) }),
  // worktree: provisions an isolated git worktree + branch for the job and
  // records it (gitBranch/gitWorktreePath) so downstream Terminal nodes run
  // inside it. `baseBranch` and `branchName` support `{{$job.*}}` templating;
  // both optional (default: project's GitHub default branch + a ticket-keyed
  // branch). See server/src/workflow/executors/worktree.ts.
  z.object({ ...baseFields, ...provenanceSchema, type: z.literal('worktree'), data: z.object({ baseBranch: z.string().max(200).optional(), branchName: z.string().max(200).optional(), label: z.string().max(200).optional() }) }),
  z.object({ ...baseFields, ...provenanceSchema, type: z.literal('live-coder'), data: z.object({ kind: z.enum(['claude', 'codex']), command: z.string().max(8_000).optional(), terminalId: z.string().min(1).max(64).optional(), label: z.string().max(200).optional() }) }),
  z.object({ ...baseFields, ...provenanceSchema, type: z.literal('end'),      data: z.object({ label: z.string().max(200).optional() }) }),
]);

export const workflowEdgeSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1),
  target: z.string().min(1),
  ...provenanceSchema,
  data: z.object({
    description: z.string().max(2_000).optional(),
    isDefault: z.boolean().optional(),
    condition: z.string().max(2_000).optional(),
    // legacy — accepted but ignored
    branch: z.enum(['true', 'false']).optional(),
  }).optional(),
});

export const workflowDefinitionSchema = z.object({
  nodes: z.array(workflowNodeSchema).max(30),     // resource cap (V1)
  edges: z.array(workflowEdgeSchema),
  flags: workflowFlagsSchema.optional(),
}).superRefine((def, ctx) => {
  const ids = new Set(def.nodes.map(n => n.id));
  for (const e of def.edges) {
    if (!ids.has(e.source)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `edge source ${e.source} missing node` });
    if (!ids.has(e.target)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `edge target ${e.target} missing node` });
  }
});
