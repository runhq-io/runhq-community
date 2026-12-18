/**
 * The capability model (spec 2026-09-24): one declaration per thing the agent
 * can do. A capability is what the model is offered (`definition`), who may
 * reach it (`guards`), whether it may run with nobody watching
 * (`unattended`), what its result may contain (`output`, fail-closed for
 * unattended turns) and where it runs (`execution`: here, or in the browser
 * that asked).
 */
import type { z } from 'zod/v4';
import type { AssistantModuleId, AssistantToolDefinition } from '@runhq/server-protocol';
import type { ServerToolResult } from '../AssistantToolRegistry.js';
import type { ToolContext } from '../modules/types.js';

export type CapabilityKind = 'read' | 'action' | 'ui';

/** Today's module ids, plus the chats group and server-wide reads. Not product-catalog ids (spec, "Concepts"). */
export type AgentGroupId = AssistantModuleId | 'chats' | 'workspace';

export type UnattendedPolicy = 'allowed' | 'never';

export const REFUSAL_CODES = [
  'forbidden', 'owner_required', 'admin_required', 'credit_exhausted', 'feature_disabled',
  'not_connected', 'project_not_found', 'not_found', 'invalid_input', 'unavailable',
] as const;
export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** Why a call did not run. `message` is specific ("You cannot view this chat."); without it the refusal table words it. */
export interface Refusal {
  code: RefusalCode;
  message?: string;
}

/**
 * One named check with one implementation, shared with the feature's routes.
 * `dependsOnInput: false` guards are meant to also filter what the model is
 * offered (spec: Discovery); that filtering arrives with the first capability
 * that needs it. Every guard runs on every call.
 */
export interface Guard {
  name: string;
  dependsOnInput: boolean;
  check: (ctx: ToolContext, input: Record<string, unknown>) => Refusal | null;
}

export type JsonSchema = Record<string, unknown>;

export type CapabilityRun = (input: Record<string, unknown>, ctx: ToolContext) => Promise<ServerToolResult>;

export type Execution = { where: 'host'; run: CapabilityRun } | { where: 'browser' };

export interface Capability {
  /** `<group>.<name>` — internal identity. */
  id: string;
  /** Model-facing tool name; explicit, never derived from the id. */
  name: string;
  group: AgentGroupId;
  kind: CapabilityKind;
  /** Exactly what the model is offered. */
  definition: AssistantToolDefinition;
  guards: readonly Guard[];
  unattended: UnattendedPolicy;
  /** Not offered, still callable by name (a renamed tool a resumed CLI session replays). */
  hidden: boolean;
  /** Parses the call's input; null for adapted tools, which validate inside `run` as they always have. */
  input: z.ZodType | null;
  /** Parses an unattended result (strip unknown); null only for adapted tools. */
  output: z.ZodType | null;
  /** `output` as JSON Schema, with `outsider: true` on fields outsiders wrote. */
  outputSchema: JsonSchema | null;
  /** Row-level outsider policy for unattended results (spec, "Outsider text"). */
  withhold: ((result: unknown, ctx: ToolContext) => unknown) | null;
  execution: Execution;
}

export type NativeOutcome<T> = { ok: true; result: T; summary: string } | { ok: false; refusal: Refusal };

/** A group's paragraph in the prompt's MODULES block. */
export interface CapabilityGroup {
  id: AgentGroupId;
  describe: string;
}
