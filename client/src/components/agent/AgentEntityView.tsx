import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { AgentEntity } from '@runhq/server-protocol';
import { AgentTabs, type AgentTabId } from './AgentTabs';
import { AgentGraphTab } from './AgentGraphTab';
import { AgentPromptTab } from './AgentPromptTab';
import { AgentHistoryTab } from './AgentHistoryTab';
import { AgentTabDirtyProvider } from './AgentTabDirtyContext';
import { useAgentTabDirty } from './AgentTabDirtyContext';
import { AgentEditorChatPanel } from './AgentEditorChatPanel';
import { useAgentEditorChannel } from '@/hooks/useAgentEditorChannel';

interface Props {
  agent: AgentEntity;
  isAdmin: boolean;
  /** Leaves the editor. Owned by the host — see AgentTabs' `onBack`. */
  onBack: () => void;
}

const VALID_TABS: AgentTabId[] = ['graph', 'prompt', 'history'];

/**
 * The tab an agent opens on when the URL names none. A support agent's chat
 * runs on its prompt, never its graph, so that is what its owner came to edit.
 */
function homeTab(agent: AgentEntity): AgentTabId {
  return agent.starterTemplate === 'support' ? 'prompt' : 'graph';
}

function parseTab(raw: string | null, agent: AgentEntity): AgentTabId {
  return VALID_TABS.includes(raw as AgentTabId) ? (raw as AgentTabId) : homeTab(agent);
}

/** Inner component that can access AgentTabDirtyContext for canvasDirty. */
function AgentEntityViewInner({ agent, isAdmin, onBack }: Props) {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlTab = parseTab(searchParams.get('tab'), agent);
  const [tab, setTab] = useState<AgentTabId>(urlTab);

  // When agent.id changes, reset to its home tab unless the URL carries ?tab=
  useEffect(() => {
    setTab(parseTab(searchParams.get('tab'), agent));
    // intentionally ignore searchParams in deps — only react to agent change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id]);

  const onChange = useCallback((next: AgentTabId) => {
    setTab(next);
    const params = new URLSearchParams(searchParams);
    params.set('tab', next);
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams]);

  // --- Editor chat ---
  const {
    channelId,
    chatPinned,
    chatDrawerOpen,
    setChatPinned,
    setChatDrawerOpen,
    clearThread,
  } = useAgentEditorChannel(agent.id);

  const handleChatTabClick = useCallback(() => {
    if (chatPinned) return; // pinned panel is always visible; click is a no-op
    setChatDrawerOpen(prev => !prev);
  }, [chatPinned, setChatDrawerOpen]);

  // Track the current workflow version so we can pass it with editor-chat POST
  const [workflowVersion, setWorkflowVersion] = useState<number | null>(null);

  // Read dirty state from context (set by AgentGraphTab via useReportDirty)
  const { dirtyTabs } = useAgentTabDirty();
  const canvasDirty = dirtyTabs.has('graph');

  const chatPanel = channelId ? (
    <AgentEditorChatPanel
      agentEntityId={agent.id}
      channelId={channelId}
      chatPinned={chatPinned}
      chatDrawerOpen={chatDrawerOpen}
      canvasDirty={canvasDirty}
      expectedWorkflowVersion={workflowVersion}
      onChatPinToggle={setChatPinned}
      onClose={() => setChatDrawerOpen(false)}
      onClearThread={clearThread}
    />
  ) : null;

  const TabBody = useMemo(() => {
    switch (tab) {
      case 'graph':
        return (
          <AgentGraphTab
            agent={agent}
            onWorkflowVersionChange={setWorkflowVersion}
          />
        );
      case 'prompt':  return <AgentPromptTab agent={agent} />;
      case 'history': return <AgentHistoryTab agent={agent} />;
    }
  }, [tab, agent]);

  return (
    <div className="flex flex-col h-full">
      <AgentTabs
        agent={agent}
        isAdmin={isAdmin}
        active={tab}
        onChange={onChange}
        chatPinned={chatPinned}
        chatDrawerOpen={chatDrawerOpen}
        onChatTabClick={handleChatTabClick}
        onBack={onBack}
      />
      {/* Tab body + optional chat panel */}
      <div className="flex flex-1 min-h-0 relative">
        {/* Pinned chat panel — rendered as a fixed-width column on the left */}
        {chatPinned && chatPanel && (
          <div className="w-[360px] shrink-0 flex flex-col border-r border-slate-700">
            {chatPanel}
          </div>
        )}

        {/* Main tab content */}
        <div className="flex-1 min-w-0 min-h-0">{TabBody}</div>

        {/* Unpinned chat drawer — absolutely positioned overlay on the left */}
        {!chatPinned && chatDrawerOpen && chatPanel && (
          <div className="absolute inset-y-0 left-0 z-30 w-[360px]">
            {chatPanel}
          </div>
        )}
      </div>
    </div>
  );
}

export function AgentEntityView({ agent, isAdmin, onBack }: Props) {
  const [dirtyTabs, setDirtyTabsState] = useState<Set<string>>(() => new Set());
  const setDirty = useCallback((tabId: string, dirty: boolean) => {
    setDirtyTabsState(prev => {
      const has = prev.has(tabId);
      if (dirty && !has) { const next = new Set(prev); next.add(tabId); return next; }
      if (!dirty && has) { const next = new Set(prev); next.delete(tabId); return next; }
      return prev;
    });
  }, []);
  const isAnyDirty = dirtyTabs.size > 0;

  useEffect(() => {
    if (!isAnyDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [isAnyDirty]);

  return (
    <AgentTabDirtyProvider isAnyDirty={isAnyDirty} dirtyTabs={dirtyTabs} setDirty={setDirty}>
      <AgentEntityViewInner agent={agent} isAdmin={isAdmin} onBack={onBack} />
    </AgentTabDirtyProvider>
  );
}

export default AgentEntityView;
