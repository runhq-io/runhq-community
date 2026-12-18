/**
 * Assistant modules — every RunHQ capability (tools, tasks, jobs, git, deploy,
 * automations, and whatever the edition adds) describes ITSELF to the model.
 *
 * A module is three things: a `describe` paragraph the system prompt shows
 * (what the module is and which tools read or drive it), a `readiness`
 * function that computes from REAL state what is set up, what is missing and
 * exactly where to complete it, and the server tools that read it. The model
 * reasons from those results — nothing here is a canned answer. When a
 * module cannot tell (a service it reads is down, the requester may not see it),
 * it says `unavailable` with the reason, and the model relays that instead
 * of guessing.
 *
 * Every server tool runs with a `ToolContext`: who asks (the caller, whose
 * permissions the workspace reads enforce), their own session token (whatever
 * an edition's module reads elsewhere is read AS THEM, never as the server),
 * the workspace reads and this server's id. A module's readiness gets the same
 * context plus the project it is asked about.
 */

import type { AssistantModuleId, AssistantToolDefinition, ModuleReadiness } from '@runhq/server-protocol';
import type { AssistantCaller, AssistantWorkspaceReads, ServerToolResult } from '../AssistantToolRegistry.js';

export interface ToolContext {
  caller: AssistantCaller;
  /** The requester's session token; null when the socket had none (auth mode `none`). */
  authToken: string | null;
  /**
   * The chat this turn is running in — a room turn's channel, null for a dock
   * turn (and for a tool run outside a turn). It is what lets a tool default
   * to "this chat" instead of making the model name a channel it was never
   * told the id of: the automations module arms a trigger on the chat the
   * conversation is happening in.
   */
  channelId: string | null;
  /**
   * Nobody is at the keyboard: a chat automation fired this turn
   * (`requester.clientId === null`). An `attendedOnly` tool never runs then;
   * a tool may also use it to word a result for a chat nobody is watching.
   */
  unattended: boolean;
  reads: AssistantWorkspaceReads;
  serverId: string;
}

/**
 * A tool that runs on this server: a read, or an action on state this server
 * owns, gated by the permission its route checks (the automations module's
 * triggers, the deploy module's one-environment edits). Every other action
 * runs in the browser and is declared in the protocol.
 */
export interface ServerTool {
  definition: AssistantToolDefinition;
  run: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ServerToolResult>;
  /**
   * The tool needs a person at the keyboard — approving, declining, re-aiming
   * (R12, R50). An unattended turn is never offered it and is refused it with
   * `UNATTENDED_TOOL_REFUSAL` if a resumed session replays the name — the
   * same two gates the client actions have (AssistantService.runUnattendedAction).
   */
  attendedOnly?: true;
}

export interface ModuleContext extends ToolContext {
  projectId: string;
}

export interface AssistantModule {
  id: AssistantModuleId;
  /** What the module is and which tools read or drive it — rendered into the system prompt. */
  describe: string;
  /** What is set up for this project, what is missing, and where to complete it. May throw; the caller reports it. */
  readiness: (ctx: ModuleContext) => Promise<ModuleReadiness>;
  tools: ServerTool[];
}

/** A module that cannot report — the reason is the whole summary and there is no step to offer. */
export const unavailable = (reason: string): ModuleReadiness => ({ state: 'unavailable', summary: reason, missing: [] });
