/**
 * The server's agents as a chat sees them: which one a chat runs on, and whether
 * its coder CLI is signed in. Nobody chooses here; a chat with no agent of its
 * own runs on the server's default.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AssistantAgentOption } from '@runhq/server-protocol';

export const NO_AGENTS_HINT = 'No agents yet. Add one in Server settings › Agents';

/**
 * What a chat with no choice of its own runs on. The wire flags exactly one
 * option; a server that flags none (an older one) runs its first agent, so
 * the first listed stands in rather than nothing.
 */
export function defaultAgentOption(options: readonly AssistantAgentOption[]): AssistantAgentOption | null {
  return options.find((o) => o.isDefault) ?? options[0] ?? null;
}

/** The option a chat's agent (`null` = the default) resolves to; null when the list does not know it. */
export function selectedAgentOption(agentId: string | null, options: readonly AssistantAgentOption[]): AssistantAgentOption | null {
  return agentId ? options.find((o) => o.id === agentId) ?? null : defaultAgentOption(options);
}

export interface AssistantAgents {
  /** The server's agents, as sent (`[]` until the first answer, and after a failed one). */
  options: AssistantAgentOption[];
  /** Whether the server has answered at least once — before that an empty list means nothing. */
  loaded: boolean;
  /** Why the last list failed (offline, an older server without the route); null when it succeeded. */
  error: string | null;
  /** List again, after a sign-in, so "logged in" is current. */
  reload: () => Promise<void>;
}

export function useAssistantAgents(serverId: string | null): AssistantAgents {
  const [state, setState] = useState<Pick<AssistantAgents, 'options' | 'loaded' | 'error'>>({ options: [], loaded: false, error: null });
  // Answers land in the order they were asked only by luck: a stale one
  // (an earlier reload, or the previous server's) must not overwrite a
  // newer, so each request is numbered and only the latest may set state.
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const request = ++latest.current;
    let next: Pick<AssistantAgents, 'options' | 'loaded' | 'error'>;
    try {
      next = { options: await window.server.assistant.listAgents(), loaded: true, error: null };
    } catch (err) {
      // No list (offline, an older server without the route): say so; there
      // is no stand-in agent to offer.
      next = { options: [], loaded: true, error: err instanceof Error ? err.message : 'The agents could not be listed' };
    }
    if (request === latest.current) setState(next);
  }, []);

  useEffect(() => {
    void reload();
    // Unmount (or a server switch) retires whatever is in flight.
    return () => { latest.current++; };
  }, [reload, serverId]);

  return { ...state, reload };
}
