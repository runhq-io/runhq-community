/**
 * useAssistantClientTools — runs the assistant's client tools in this tab.
 *
 * The workspace server sends `assistant:tool_call` to the ONE socket a turn
 * came from; this hook is that socket's side of the bridge: run the tool
 * (`assistantClientTools`), answer `assistant:tool_result`. Mounted once by
 * the shell — not by the dock's assistant view — so a `/agent` command typed
 * in a chat room (whose tools are asked of this same tab) is served even
 * while the dock shows that room, or is closed.
 */
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useConnectionStore } from '@runhq/ui';
import { runAssistantClientTool } from './assistantClientTools';

export function useAssistantClientTools(): void {
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const serverId = useConnectionStore((s) => s.serverId);
  const serverIdRef = useRef(serverId);
  serverIdRef.current = serverId;

  useEffect(() => {
    const api = window.server?.assistant;
    if (!api?.onToolCall) return;
    return api.onToolCall((call: { turnId: string; toolUseId: string; name: string; input: Record<string, unknown> }) => {
      const { turnId, toolUseId, name, input } = call;
      if (typeof turnId !== 'string' || typeof toolUseId !== 'string' || typeof name !== 'string') return;
      const sid = serverIdRef.current;
      const run = sid
        ? runAssistantClientTool(name, input ?? {}, { serverId: sid, navigate: (path) => navigateRef.current(path) })
        : Promise.resolve({ ok: false, result: { error: 'Not connected to a workspace' } });
      void run.then(({ ok, result }) => api.sendToolResult(turnId, toolUseId, ok, result));
    });
  }, []);
}
