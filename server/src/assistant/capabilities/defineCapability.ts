/**
 * A NATIVE capability: declared once beside the feature, with zod schemas the
 * model-facing input schema and the fail-closed output parse are derived from.
 * Everything that would make the tool API reject the request, or let an
 * undeclared field reach an unattended turn, is refused here at definition
 * time — a programming error, not a runtime surprise.
 */
import { z } from 'zod/v4';
import { ACTION_TOOL, READ_TOOL, type AssistantToolDefinition } from '@runhq/server-protocol';
import type { ToolContext } from '../modules/types.js';
import { assertClosedSchema, isOutsider, OutsiderFramingError } from './outsider.js';
import { refusalResult } from './refusals.js';
import type { AgentGroupId, Capability, Guard, JsonSchema, NativeOutcome, UnattendedPolicy } from './types.js';

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MIN_DESCRIPTION = 20;

export interface NativeCapabilitySpec<I extends z.ZodObject = z.ZodObject, O extends z.ZodType = z.ZodType> {
  name: string;
  group: AgentGroupId;
  kind: 'read' | 'action';
  label: string;
  description: string;
  input: I;
  output: O;
  /** Today's hand-written schema, verbatim, so a migrated tool's model-facing schema does not move. */
  inputJsonSchema?: AssistantToolDefinition['input_schema'];
  guards: readonly Guard[] | { none: string };
  unattended?: UnattendedPolicy;
  hidden?: boolean;
  withhold?: (result: z.output<O>, ctx: ToolContext) => z.output<O>;
  run: (input: z.output<I>, ctx: ToolContext) => Promise<NativeOutcome<z.output<O>>>;
}

function jsonSchemaOf(schema: z.ZodType, io: 'input' | 'output', id: string): JsonSchema {
  try {
    const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { io }) as JsonSchema;
    return rest;
  } catch (err) {
    throw new Error(`capability ${id}: the ${io} schema cannot be expressed as JSON Schema — ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function defineCapability<I extends z.ZodObject, O extends z.ZodType>(spec: NativeCapabilitySpec<I, O>): Capability {
  const id = `${spec.group}.${spec.name}`;
  if (!NAME.test(spec.name)) throw new Error(`capability ${id}: name must be snake_case, 1-64 chars, starting with a letter`);
  if (spec.description.trim().length < MIN_DESCRIPTION) throw new Error(`capability ${id}: description must tell the model what it is for (≥ ${MIN_DESCRIPTION} chars)`);

  const input = (spec.inputJsonSchema ?? jsonSchemaOf(spec.input, 'input', id)) as AssistantToolDefinition['input_schema'];
  if (input.type !== 'object') throw new Error(`capability ${id}: the input schema must be an object`);
  const outputSchema = jsonSchemaOf(spec.output, 'output', id);
  assertClosedSchema(outputSchema, `capability ${id}`);

  // Check if the root output schema marks the entire output as outsider
  if (isOutsider(outputSchema, outputSchema)) {
    throw new OutsiderFramingError(`capability ${id}: the output schema must not mark the root as outsider`);
  }

  const guards = Array.isArray(spec.guards) ? spec.guards : [];
  return {
    id,
    name: spec.name,
    group: spec.group,
    kind: spec.kind,
    definition: {
      name: spec.name,
      label: spec.label,
      description: spec.description,
      annotations: spec.kind === 'read' ? READ_TOOL : ACTION_TOOL,
      input_schema: input,
    },
    guards,
    unattended: spec.unattended ?? (spec.kind === 'read' ? 'allowed' : 'never'),
    hidden: spec.hidden === true,
    input: spec.input,
    output: spec.output,
    outputSchema,
    withhold: spec.withhold ? (result, ctx) => spec.withhold!(result as z.output<O>, ctx) : null,
    execution: {
      where: 'host',
      run: async (args, ctx) => {
        const out = await spec.run(args as z.output<I>, ctx);
        return out.ok ? { ok: true, result: out.result, summary: out.summary } : refusalResult(spec.label, out.refusal, ctx.unattended);
      },
    },
  };
}
