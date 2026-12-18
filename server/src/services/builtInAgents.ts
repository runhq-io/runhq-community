/**
 * The two agents every workspace has built in. Nobody chooses them: the widget
 * assigns tickets to the coder and its chat is answered by the support agent.
 *
 * The coder row is an identity (who a widget ticket is assigned to, as the
 * cloud API mirrors it), not a definition: whatever graph it stores, a job runs
 * the built-in coder built from the deployed templates (WorkflowService.forkForJob).
 *
 * What makes an agent one of these is what it runs (its template), never its
 * name: an owner may rename either, and older workspaces hold agents with other
 * names that already do the job.
 */
import type { AgentEntity } from '@runhq/server-protocol';
import type { AgentEntityService } from './AgentEntityService.js';
import type { ServerSettingsService } from './ServerSettingsService.js';

export const BUILT_IN_CODER_NAME = 'Claude Coder';
export const BUILT_IN_SUPPORT_NAME = 'Support';

const BUILT_IN_CODER_DESCRIPTION = 'Picks up coding tasks and ships the code.';
const BUILT_IN_SUPPORT_DESCRIPTION = 'Answers questions and triages feedback in the widget chat.';

/** Best fit first: Claude Code on the shared checkout, then its auto-PR variant, then Codex. */
const CODER_TEMPLATES_BY_PREFERENCE = ['claude-code', 'claude-code-widget', 'codex'] as const;

const bySortOrder = (agents: readonly AgentEntity[]): AgentEntity[] =>
  [...agents].sort((a, b) => a.sortOrder - b.sortOrder);

/** The agent jobs fall to when none is recorded: the first coder, by preference; null without one. */
export function pickCoderAgent(agents: readonly AgentEntity[]): AgentEntity | null {
  const ordered = bySortOrder(agents);
  for (const template of CODER_TEMPLATES_BY_PREFERENCE) {
    const found = ordered.find((a) => a.starterTemplate === template);
    if (found) return found;
  }
  return null;
}

/** The workspace's support agent: the first made from the Support template. */
export function pickSupportAgent(agents: readonly AgentEntity[]): AgentEntity | null {
  return bySortOrder(agents).find((a) => a.starterTemplate === 'support') ?? null;
}

export interface BuiltInAgentsDeps {
  serverId: string;
  agentEntityService: Pick<AgentEntityService, 'list' | 'get' | 'create'>;
  serverSettingsService: Pick<ServerSettingsService, 'getDefaultJobAgentId' | 'update'>;
}

/**
 * Make sure this workspace has both agents and that jobs have an agent on
 * record. Safe on every boot: an agent already recorded stays, whatever it is,
 * so a workspace that settled on its own job agent keeps it.
 *
 * Returns the agents it made, for the caller to announce, and whether anything
 * changed: the widget's mirror of the agents has to be pushed again if it did.
 */
export function ensureBuiltInAgents({ serverId, agentEntityService, serverSettingsService }: BuiltInAgentsDeps): { created: AgentEntity[]; changed: boolean } {
  const agents = agentEntityService.list(serverId);
  // Added after what is there: a workspace's own order is left alone.
  let nextSortOrder = agents.reduce((max, a) => Math.max(max, a.sortOrder + 1), 0);
  const created: AgentEntity[] = [];
  let changed = false;

  const storedJobAgentId = serverSettingsService.getDefaultJobAgentId(serverId);
  if (!storedJobAgentId || !agentEntityService.get(storedJobAgentId)) {
    let coder = pickCoderAgent(agents);
    if (!coder) {
      coder = agentEntityService.create({
        serverId,
        name: BUILT_IN_CODER_NAME,
        description: BUILT_IN_CODER_DESCRIPTION,
        character: 'bot',
        runtime: 'peonbot',
        template: 'claude-code',
        sortOrder: nextSortOrder++,
      }, 'system', 'System');
      created.push(coder);
    }
    serverSettingsService.update(serverId, { defaultJobAgentId: coder.id });
    changed = true;
  }

  if (!pickSupportAgent(agents)) {
    created.push(agentEntityService.create({
      serverId,
      name: BUILT_IN_SUPPORT_NAME,
      description: BUILT_IN_SUPPORT_DESCRIPTION,
      character: 'bot',
      runtime: 'peonbot',
      template: 'support',
      sortOrder: nextSortOrder++,
    }, 'system', 'System'));
    changed = true;
  }

  return { created, changed };
}
