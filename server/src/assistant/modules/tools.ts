/**
 * The tools module — what RunHQ can do at all, and which of it this user has
 * to hand.
 *
 * Every other module answers a question about a project's state. This one
 * answers a question about the PRODUCT: "is there a tool for X", "what can
 * RunHQ do", "how do I see my revenue". Before it existed the model had only
 * the product map and its own memory to answer from, so a tool that shipped
 * last week did not exist as far as the chat was concerned, and a tool that
 * was renamed still went by its old name. The catalog
 * (`packages/protocol/src/tools/`) is the single source of truth for what the
 * product has; this module hands it to the model, so the answer moves when
 * the catalog does and nothing has to be remembered.
 *
 * Readiness here is not about setup — no integration is missing, nothing is
 * broken. It is about REACH: which of the offered tools the asking user has
 * on their own strip for this project, and which are still waiting in the
 * library. The distinction matters because "RunHQ has no revenue view" and
 * "you have not added Revenue yet" are different sentences with different
 * fixes, and only the second one is usually true.
 *
 * Two things this module is careful about:
 *
 *   • It reads the CALLER'S OWN layout (`TabLayoutService`, keyed by user),
 *     never a project-wide one — there is no such thing. Everything it says
 *     and everything `enable_tool` does is that one person's arrangement, so
 *     the model must never phrase it as a change to the project or the team.
 *   • The missing list is CAPPED. A readiness that listed one step per
 *     not-enabled tool would grow with the catalog until it crowded out the
 *     ten modules beside it; the summary carries the total, the steps carry
 *     the first few, and `list_tools` is there for the whole thing.
 */

import {
  OFFERED_TOOL_IDS,
  READ_TOOL,
  TOOLS,
  enabledTools,
  searchTools,
  storedLayoutTools,
  type MissingStep,
  type ModuleReadiness,
  type ToolId,
} from '@runhq/server-protocol';
import type { ModuleDeps } from './index.js';
import type { AssistantModule, ServerTool, ToolContext } from './types.js';

/**
 * How many not-enabled tools become `missing` steps. The rest are counted in
 * the summary: six is what a reply can act on, and a 300-tool catalog must
 * not be able to flood the prompt just by existing.
 */
const MAX_MISSING_STEPS = 6;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** The tool names in a list, in catalog order, for a sentence. */
function labels(ids: readonly ToolId[]): string {
  return ids.map((id) => TOOLS[id].label).join(', ');
}

/**
 * The tools on a user's strip — re-exported so this module's callers keep
 * reading it from here.
 *
 * It was written in this file first, for the one question the chat agent
 * asks: which of the offered tools has this person actually got. The
 * dashboards then needed the same answer from the same list, so the rule
 * moved to the catalog itself (`packages/protocol/src/tools/catalog.ts`)
 * rather than being copied onto the other side of the wire. Its semantics are
 * unchanged, and they are asserted there.
 */
export { enabledTools };

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

/** Adding one tool to this user's strip — the step `enable_tool` performs. */
const enableStep = (projectId: string, id: ToolId): MissingStep => ({
  what: `Enable the ${TOOLS[id].label} tool`,
  where: { kind: 'tool_library', projectId, tool: id },
  how: TOOLS[id].summary,
  tool: 'enable_tool',
});

/**
 * `ready` when this user can already reach everything the product offers;
 * `partial` when something is still in the library. Never `not_configured`:
 * there is nothing to configure — a tool is either on the strip or one click
 * from being there.
 */
export function toolsReadiness(projectId: string, enabled: readonly ToolId[]): ModuleReadiness {
  const available = OFFERED_TOOL_IDS.length;
  const notEnabled = OFFERED_TOOL_IDS.filter((id) => !enabled.includes(id));
  const facts = {
    enabled: enabled.length,
    available,
    // The readiness facts are scalars the model quotes, so the ids travel as
    // one comma-separated string (the same shape `sales` uses for its lines).
    notEnabled: notEnabled.join(', '),
  };

  if (notEnabled.length === 0) {
    return {
      state: 'ready',
      summary: `All ${plural(available, 'tool')} RunHQ offers are already on this user's tool strip for this project.`,
      missing: [],
      facts,
    };
  }

  const shown = notEnabled.slice(0, MAX_MISSING_STEPS);
  const rest = notEnabled.length - shown.length;
  return {
    state: 'partial',
    summary:
      `${enabled.length} of the ${available} tools RunHQ offers are on this user's strip for this project; ` +
      `${plural(notEnabled.length, 'tool')} can still be added from the tool library — ${labels(shown)}` +
      `${rest > 0 ? `, and ${rest} more (list_tools has them all)` : ''}. ` +
      'Adding one changes only this user\'s own arrangement.',
    missing: shown.map((id) => enableStep(projectId, id)),
    facts,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** One catalog entry as the model reads it — the card's words, plus whether this user has it. */
function toolRow(id: ToolId, enabled: boolean) {
  const tool = TOOLS[id];
  return {
    id: tool.id,
    label: tool.label,
    description: tool.description,
    summary: tool.summary,
    category: tool.category,
    keywords: tool.keywords,
    status: tool.status,
    // What must be connected before the tool has anything to show — a static
    // fact about the tool, not a check of this project (that is the other
    // modules' readiness).
    ...(tool.requires ? { requires: tool.requires } : {}),
    enabled,
  };
}

export function buildToolsModule(deps: ModuleDeps): AssistantModule {
  const tabLayoutService = deps.tabLayoutService;
  if (!tabLayoutService) throw new Error('buildToolsModule needs ModuleDeps.tabLayoutService — the caller\'s own persisted tool strip');

  /** This caller's strip for a project, resolved to live tool ids — what their browser shows. */
  const enabledFor = (ctx: ToolContext, projectId: string): ToolId[] =>
    storedLayoutTools(tabLayoutService.get(ctx.serverId, projectId, ctx.caller.userId));

  const listTools: ServerTool = {
    definition: {
      name: 'list_tools',
      label: 'Reading the tool library',
      annotations: READ_TOOL,
      description:
        'Every tool RunHQ offers for a project: its id, name, what it is for, the category it sits in, the words it answers to, anything it '
        + 'needs connected first, and whether the asking user already has it on their strip here. This is the read behind "what can RunHQ do", '
        + '"is there a tool for X" and "where do I see my revenue" — call it before saying a capability does not exist, and never name a tool '
        + 'that is not in what it returns. Pass `query` to rank the catalog by relevance ("stripe", "pull requests", "who is using it"); omit '
        + 'it for the whole list in the product\'s own order. A tool with `enabled: false` is one the user does not have yet: enable_tool adds '
        + 'it to their strip, or navigate to `tool_library` (with `tool` set) shows them its card.',
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          query: { type: 'string', description: 'What the user is looking for, in their words; omit to list everything.' },
        },
        required: ['projectId'],
      },
    },
    run: async (input, ctx) => {
      const projectId = str(input.projectId);
      if (!projectId) return { ok: false, result: { error: 'projectId is required' }, summary: 'Missing project id' };
      if (!ctx.reads.getProject(projectId)) return { ok: false, result: { error: 'No such project' }, summary: 'Unknown project' };

      const query = str(input.query);
      const enabled = new Set(enabledFor(ctx, projectId));
      // `searchTools` ranks the OFFERED catalog and keeps its order for an
      // empty query, so the unfiltered list is the product's own order.
      const ids = query ? searchTools(query) : [...OFFERED_TOOL_IDS];
      const tools = ids.map((id) => toolRow(id, enabled.has(id)));
      return {
        ok: true,
        result: { tools, enabledCount: enabled.size, availableCount: OFFERED_TOOL_IDS.length },
        summary: query ? `Read ${plural(tools.length, 'tool')} matching "${query}"` : `Read ${plural(tools.length, 'tool')}`,
      };
    },
  };

  return {
    id: 'tools',
    describe:
      // The names come from the catalog, not from this sentence: a prompt
      // that lists the tools by hand is a prompt that goes stale the first
      // time one is added or renamed — the very drift this module exists to
      // end.
      `Tools: the library of everything RunHQ can do for a project (${labels(OFFERED_TOOL_IDS)}), `
      + 'which of them the asking user has on their own tool strip here, and which are still waiting '
      + 'in the library. Read: list_tools — the authority on what exists; never name a tool it does not return. Action: enable_tool adds one '
      + 'to THIS user\'s strip for THIS project (their arrangement, not a server-wide or team change, and it connects nothing). '
      + 'navigate to `tool_library` opens the library itself, at one tool\'s card when `tool` is given.',
    readiness: async (ctx) => toolsReadiness(ctx.projectId, enabledFor(ctx, ctx.projectId)),
    tools: [listTools],
  };
}
