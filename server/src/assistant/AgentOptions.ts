/**
 * AgentOptions — which of the server's agents a chat can run on, and the
 * engine for a chat's stored choice.
 *
 * There is no built-in assistant. A chat is answered by one of the server's
 * own `AgentEntity`s, and being summoned through the chat is what grants it
 * the operator layer (the product map, the modules, every read and action
 * tool). So every agent has identical capabilities here; what an agent
 * contributes is who it is — name, character, its own system prompt (the
 * persona), its model — and HOW it runs: an agent on a coder template
 * (`claude-code*`, `codex`) runs on that CLI, anything else on the metered
 * API loop. Nothing in this file may branch on a particular agent.
 *
 * A chat stores an agent id (`chat_channels.assistant_agent_id`); null means
 * the server's default agent: the job agent, else the first in the list. Resolving happens per
 * turn because the world moves under a stored choice: the agent can be
 * deleted, the CLI can log out. Either way the turn still runs and the reply
 * opens with a one-line `note` saying who answered and how, so a fallback is
 * never silent:
 *
 *  - a deleted agent → the default agent answers;
 *  - a coder whose CLI is not logged in → the SAME agent answers, through
 *    the API — the persona is the agent's, only the transport changed.
 *
 * On a plan without RunHQ AI (RunHQ Free) the API loop is not there to run
 * on — it is RunHQ's metered model — so the transport falls the other way:
 *
 *  - an API agent → the SAME agent answers on the coder the owner signed in
 *    on this computer;
 *  - a coder whose CLI is not logged in → the same agent on the other coder,
 *    when that one is;
 *  - neither coder signed in → nobody can answer: `NoModelProviderError`, the
 *    state `InfoResponse.serverAi` names.
 *
 * A server with no agents at all cannot answer a chat: `NoChatAgentError`.
 */

import type { AgentEntity, AssistantAgentOption } from '@runhq/server-protocol';
import type { CoderKind } from '../services/headlessCoder.js';
import { coderKindFor, isCoderTemplate } from '../services/coderResolver.js';
import { NoModelProviderError } from '../services/modelProvider/ModelProvider.js';
import type { AssistantEngine } from './engines/AssistantEngine.js';

/** What a chat turn needs to know about the agent it runs as. */
export type ChatAgent = Pick<AgentEntity, 'id' | 'name' | 'character' | 'systemPrompt' | 'model' | 'starterTemplate'>;

export interface AgentOptionsDeps {
  /** The server's agents (`agentEntityService.list(serverId)`); ordered here, not by the caller. */
  agents: () => AgentEntity[];
  /** The job agent, which answers a chat that has no agent of its own; absent or gone, the first agent does. */
  defaultAgentId?: () => string | null;
  /** Whether a coder CLI is signed in on this workspace (`coderResolver.isLoggedIn`: its credential file, or the RunHQ pool for Claude). */
  loggedIn: (kind: CoderKind) => boolean;
  /** The API engine for one turn, as `agent`; built per turn so model calls carry the requester's token. */
  api: (authToken: string | null, agent: ChatAgent) => AssistantEngine;
  /** A coder CLI engine for one turn, as `agent`. */
  coder: (kind: CoderKind, agent: ChatAgent) => AssistantEngine;
  /**
   * Whether the API engine has RunHQ AI to run on (`ModelRouter.usesHosted`):
   * false once the owner's plan is known to have none. Absent: it does.
   */
  usesHostedAi?: () => boolean;
  /**
   * The coder the owner signed in on this computer, which answers when the
   * API engine cannot (`ModelRouter.signedInCoder`: the CLI's own credential,
   * not the RunHQ pool). Read only while `usesHostedAi()` is false.
   */
  signedInCoder?: () => CoderKind | null;
}

export interface ResolvedAgent {
  engine: AssistantEngine;
  /** The agent that answers — the default when the stored choice fell back. */
  agent: ChatAgent;
  /** The picker row for `agent` (its declared engine, even when the turn ran elsewhere). */
  option: AssistantAgentOption;
  /** Why someone or something other than the chat's choice answered; null when the choice ran as declared. */
  note: string | null;
}

/** The server has no agents, so nobody can answer a chat. */
export class NoChatAgentError extends Error {
  constructor() {
    super('This server has no agents yet — add one under Server settings › Agents.');
    this.name = 'NoChatAgentError';
  }
}

/** What a CLI is called to a person, for the not-logged-in note. */
const CLI_NAME: Record<CoderKind, string> = { claude: 'Claude Code', codex: 'Codex' };

export class AgentOptions {
  constructor(private readonly deps: AgentOptionsDeps) {}

  /** Every agent, in the order the server keeps them, with the default flagged. */
  list(): AssistantAgentOption[] {
    const agents = this.ordered();
    const fallback = this.defaultOf(agents);
    return agents.map((a) => this.toOption(a, a === fallback));
  }

  /**
   * May a chat be pointed at this id? Null (the default) always; any agent
   * whether or not its CLI is logged in — the choice is the user's, and a
   * login later makes it run there without touching the chat.
   */
  isSelectable(id: string | null): boolean {
    if (id === null) return true;
    return this.ordered().some((a) => a.id === id);
  }

  /** The engine for a chat's stored choice; see the file comment for the fallbacks. */
  resolve(agentId: string | null, authToken: string | null): ResolvedAgent {
    const agents = this.ordered();
    if (agents.length === 0) throw new NoChatAgentError();
    const fallback = this.defaultOf(agents);
    if (agentId === null) return this.run(fallback, true, authToken, []);
    const chosen = agents.find((a) => a.id === agentId);
    if (!chosen) {
      return this.run(fallback, true, authToken, [`The agent this chat used no longer exists, so ${fallback.name} answered.`]);
    }
    return this.run(chosen, chosen === fallback, authToken, []);
  }

  private defaultOf(agents: AgentEntity[]): AgentEntity {
    const id = this.deps.defaultAgentId?.();
    return agents.find((a) => a.id === id) ?? agents[0];
  }

  /**
   * Build the turn's engine for `entity`. `notes` is what resolve already has
   * to say (a deleted agent); a transport fallback adds its own line, so a
   * deleted agent whose default is a logged-out coder reads both.
   */
  private run(entity: AgentEntity, isDefault: boolean, authToken: string | null, notes: string[]): ResolvedAgent {
    const agent = toChatAgent(entity);
    const option = this.toOption(entity, isDefault);
    const note = () => (notes.length ? notes.join(' ') : null);
    if (option.engine !== 'api' && this.deps.loggedIn(option.engine)) {
      return { engine: this.deps.coder(option.engine, agent), agent, option, note: note() };
    }
    if (this.usesHostedAi()) {
      if (option.engine !== 'api') {
        // The transport falls back, the agent does not: the same name, persona
        // and model answer through the API.
        notes.push(`${agent.name} runs on ${CLI_NAME[option.engine]}, which is not logged in on this workspace, so it answered through the API.`);
      }
      return { engine: this.deps.api(authToken, agent), agent, option, note: note() };
    }
    // No RunHQ AI on the owner's plan: the same agent, on the coder the owner
    // signed in here — or nobody, and the reply names the sign-in that fixes it.
    const coder = this.deps.signedInCoder?.() ?? null;
    if (!coder) throw new NoModelProviderError();
    notes.push(option.engine === 'api'
      ? `${agent.name} answered on ${CLI_NAME[coder]}: this workspace's plan has no RunHQ AI.`
      : `${agent.name} runs on ${CLI_NAME[option.engine]}, which is not logged in on this workspace, so it answered on ${CLI_NAME[coder]}.`);
    // The agent's model is an id of its own engine's vendor (the API loop and
    // Claude Code speak Anthropic's; Codex its own). Across vendors it names
    // nothing, so the coder answers on its default model.
    const sameVendor = (option.engine === 'codex') === (coder === 'codex');
    return { engine: this.deps.coder(coder, sameVendor ? agent : { ...agent, model: null }), agent, option, note: note() };
  }

  private usesHostedAi(): boolean {
    return this.deps.usesHostedAi?.() ?? true;
  }

  /**
   * The server's agents in picker order: `sortOrder`, then name. The store
   * orders by sortOrder alone, so ties would otherwise follow insertion —
   * and the FIRST row is the default agent, which must not depend on that.
   */
  private ordered(): AgentEntity[] {
    return [...this.deps.agents()].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  }

  private toOption(a: AgentEntity, isDefault: boolean): AssistantAgentOption {
    const engine = engineFor(a.starterTemplate);
    // The API engine is there while RunHQ AI is; without it an API agent
    // answers on whichever coder the owner signed in.
    const available = engine === 'api'
      ? this.usesHostedAi() || (this.deps.signedInCoder?.() ?? null) !== null
      : this.deps.loggedIn(engine);
    return {
      id: a.id,
      name: a.name,
      character: a.character ?? null,
      engine,
      model: a.model ?? null,
      available,
      ...(available ? {} : { unavailableReason: 'not_logged_in' as const }),
      isDefault,
    };
  }
}

/** A coder template runs on its CLI; every other agent runs on the API loop. */
function engineFor(starterTemplate: AgentEntity['starterTemplate']): AssistantAgentOption['engine'] {
  return isCoderTemplate(starterTemplate) ? coderKindFor(starterTemplate) : 'api';
}

function toChatAgent(a: AgentEntity): ChatAgent {
  return {
    id: a.id,
    name: a.name,
    character: a.character ?? null,
    systemPrompt: a.systemPrompt ?? null,
    model: a.model ?? null,
    starterTemplate: a.starterTemplate ?? null,
  };
}
