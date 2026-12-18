import { z } from 'zod';
import { positionSchema } from './workflowZod.js';

// Node shape the agent supplies in `add_node`. The `data` field is left as a
// generic record; the server validates against the canonical workflowNodeSchema
// after stamping the generated id + provenance fields, so per-type data
// shapes don't need to be repeated here.
const addNodePayloadSchema = z.object({
  type: z.enum(['trigger', 'terminal', 'http', 'file', 'chat', 'end']),
  position: positionSchema.optional(),
  data: z.record(z.string(), z.unknown()),
});

const addEdgePayloadSchema = z.object({
  source: z.string().min(1),
  target: z.string().min(1),
  data: z.object({
    description: z.string().max(2_000).optional(),
    isDefault: z.boolean().optional(),
  }).optional(),
});

export const modifyOpSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('add_node'),    localRef: z.string().min(1).max(40).optional(), node: addNodePayloadSchema }),
  z.object({ kind: z.literal('add_edge'),    localRef: z.string().min(1).max(40).optional(), edge: addEdgePayloadSchema }),
  z.object({ kind: z.literal('update_node'), nodeId: z.string().min(1), patch: z.record(z.string(), z.unknown()) }),
  z.object({ kind: z.literal('delete_node'), nodeId: z.string().min(1) }),
  z.object({ kind: z.literal('delete_edge'), edgeId: z.string().min(1) }),
]);

export type ModifyOp = z.infer<typeof modifyOpSchema>;

export const modifyWorkflowInputSchema = z.object({
  ops: z.array(modifyOpSchema).min(1),
  reason: z.string().min(1).max(2_000),
  thenTakeEdgeId: z.string().min(1).max(80).optional(),
  /**
   * Server-issued token from a prior `awaitingDecision` response. Must be
   * echoed back alongside the identical ops on the follow-up call to prove
   * the agent isn't silently modifying the ops the user approved.
   */
  pendingApprovalToken: z.string().min(1).max(120).optional(),
});

export type ModifyWorkflowInput = z.infer<typeof modifyWorkflowInputSchema>;

const modifyAppliedOutputSchema = z.object({
  applied: z.literal(true),
  addedNodeIds: z.array(z.string()),
  addedEdgeIds: z.array(z.string()),
  updatedNodeIds: z.array(z.string()),
  deletedNodeIds: z.array(z.string()),
  deletedEdgeIds: z.array(z.string()),
  localRefs: z.record(z.string(), z.string()),
  takenEdgeId: z.string().optional(),
  /**
   * Post-apply topology relative to the currently-executing node — surfaces
   * the new shape so the agent's next thought reasons about the mutated
   * graph, not the snapshot baked into the system prompt at loop creation.
   * Matches the format produced by `formatTopology` in server's
   * `modifyWorkflow.ts`.
   */
  topology: z.string(),
});

const modifyAwaitingOutputSchema = z.object({
  applied: z.literal(false),
  awaitingDecision: z.literal(true),
  userReply: z.string(),
  diffSummary: z.string(),
  /** Server-issued token the agent must echo back on the next call with identical ops. */
  pendingApprovalToken: z.string().min(1),
});

const modifyRejectedOutputSchema = z.object({
  applied: z.literal(false),
  rejected: z.enum([
    'validation_error',
    'cap_exceeded',
    'confirmation_quota_exhausted',
    'timeout',
    'unsupported',
  ]),
  message: z.string(),
});

export const modifyWorkflowOutputSchema = z.union([
  modifyAppliedOutputSchema,
  modifyAwaitingOutputSchema,
  modifyRejectedOutputSchema,
]);

export type ModifyWorkflowOutput = z.infer<typeof modifyWorkflowOutputSchema>;
