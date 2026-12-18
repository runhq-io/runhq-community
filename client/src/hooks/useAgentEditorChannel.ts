import { useEffect, useState } from 'react';
import type React from 'react';

/**
 * URL helpers — same shape used by the workflow store. Routes REST traffic
 * to the active Fly server with the per-workspace bearer token.
 */
const buildUrl = (path: string): string =>
  (window as any).server?.connection?.buildUrl?.(path) ?? path;
const getHeaders = (contentType?: string): HeadersInit =>
  (window as any).server?.connection?.getHeaders?.(contentType) ?? {};

const PIN_KEY = (channelId: string): string => `runhq:chat-pinned:${channelId}`;

export interface EditorChannelState {
  channelId: string | null;
  chatPinned: boolean;
  chatDrawerOpen: boolean;
  setChatPinned: (pinned: boolean) => void;
  setChatDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  clearThread: () => Promise<void>;
}

/**
 * Resolves the editor-chat channel for the given agent entity and manages
 * the chat-drawer's open/pinned state (persisted to localStorage).
 */
export function useAgentEditorChannel(agentEntityId: string): EditorChannelState {
  const [channelId, setChannelId] = useState<string | null>(null);
  const [chatPinned, setChatPinnedRaw] = useState(false);
  const [chatDrawerOpen, setChatDrawerOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch(
        buildUrl(`/api/agent-entities/${agentEntityId}/editor-chat`),
        { headers: getHeaders() },
      );
      if (!res.ok) return;
      const { channelId: id } = (await res.json()) as { channelId: string };
      if (cancelled) return;
      setChannelId(id);
      const pinned = localStorage.getItem(PIN_KEY(id)) === '1';
      setChatPinnedRaw(pinned);
      if (pinned) setChatDrawerOpen(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [agentEntityId]);

  const setChatPinned = (pinned: boolean): void => {
    setChatPinnedRaw(pinned);
    if (channelId) {
      if (pinned) localStorage.setItem(PIN_KEY(channelId), '1');
      else localStorage.removeItem(PIN_KEY(channelId));
    }
    if (pinned) setChatDrawerOpen(true);
  };

  const clearThread = async (): Promise<void> => {
    await fetch(
      buildUrl(`/api/agent-entities/${agentEntityId}/editor-chat/messages`),
      { method: 'DELETE', headers: getHeaders() },
    );
  };

  return { channelId, chatPinned, chatDrawerOpen, setChatPinned, setChatDrawerOpen, clearThread };
}
