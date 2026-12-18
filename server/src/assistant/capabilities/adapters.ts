/**
 * Today's tools as capabilities, byte-for-byte (spec, migration step 1). An
 * adapted server tool keeps its own validation and outsider handling inside
 * `run` (it has no schemas yet); an adapted browser tool keeps running in the
 * browser, or on the server through the unattended executor when nobody is
 * there — AssistantService routes it exactly as before.
 */
import { ASSISTANT_UNATTENDED_TOOL_NAMES, type AssistantToolDefinition } from '@runhq/server-protocol';
import type { ServerTool } from '../modules/types.js';
import type { AgentGroupId, Capability } from './types.js';

export function fromServerTool(tool: ServerTool, group: AgentGroupId, opts: { hidden?: boolean } = {}): Capability {
  const name = tool.definition.name;
  return {
    id: `${group}.${name}`,
    name,
    group,
    kind: tool.definition.annotations.readOnlyHint ? 'read' : 'action',
    definition: tool.definition,
    guards: [],
    unattended: tool.attendedOnly ? 'never' : 'allowed',
    hidden: opts.hidden === true,
    input: null,
    output: null,
    outputSchema: null,
    withhold: null,
    execution: { where: 'host', run: tool.run },
  };
}

export function fromClientTool(def: AssistantToolDefinition): Capability {
  return {
    id: `workspace.${def.name}`,
    name: def.name,
    group: 'workspace',
    kind: def.annotations.readOnlyHint ? 'ui' : 'action',
    definition: def,
    guards: [],
    unattended: ASSISTANT_UNATTENDED_TOOL_NAMES.has(def.name) ? 'allowed' : 'never',
    hidden: false,
    input: null,
    output: null,
    outputSchema: null,
    withhold: null,
    execution: { where: 'browser' },
  };
}
