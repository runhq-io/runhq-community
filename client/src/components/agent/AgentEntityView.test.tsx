// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { AgentEntityView } from './AgentEntityView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: any) => {
      if (opts && typeof opts === 'object') {
        return Object.entries(opts).reduce(
          (acc: string, [k, v]) => acc.replace(`{{${k}}}`, String(v)),
          key,
        );
      }
      return key;
    },
  }),
}));
vi.mock('./AgentGraphTab',       () => ({ AgentGraphTab:       () => <div data-testid="graph-tab">graph</div> }));
vi.mock('./AgentPromptTab',      () => ({ AgentPromptTab:      () => <div data-testid="prompt-tab">prompt</div> }));
vi.mock('./AgentHistoryTab',     () => ({ AgentHistoryTab:     () => <div data-testid="history-tab">history</div> }));
vi.mock('./AgentEditorChatPanel',() => ({ AgentEditorChatPanel: () => <div data-testid="editor-chat-panel">chat</div> }));
vi.mock('@/hooks/useAgentEditorChannel', () => ({
  useAgentEditorChannel: () => ({
    channelId: null,
    chatPinned: false,
    chatDrawerOpen: false,
    setChatPinned: () => {},
    setChatDrawerOpen: () => {},
    clearThread: async () => {},
  }),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('@/stores/appStore', () => ({
  useAppStore: Object.assign(
    (sel: any) => sel({ setMobileDrawerOpen: () => {} }),
    { getState: () => ({ setCurrentPage: () => {} }) },
  ),
}));

const agent: any = { id: 'a1', name: 'Test Agent' };

function clearBody() {
  while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
}

function renderAt(initialEntries: string[], shown: any = agent) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <MemoryRouter initialEntries={initialEntries}>
        <AgentEntityView agent={shown} isAdmin={true} onBack={() => {}} />
      </MemoryRouter>
    );
  });
  return { container, root };
}

describe('AgentEntityView', () => {
  let mounted: { container: HTMLElement; root: Root } | null = null;
  afterEach(() => { if (mounted) { act(() => mounted!.root.unmount()); clearBody(); } mounted = null; });

  it('defaults to graph tab when no ?tab=', () => {
    mounted = renderAt(['/agent/a1']);
    expect(mounted.container.querySelector('[data-testid=graph-tab]')).not.toBeNull();
  });

  it('renders prompt tab when ?tab=prompt', () => {
    mounted = renderAt(['/agent/a1?tab=prompt']);
    expect(mounted.container.querySelector('[data-testid=prompt-tab]')).not.toBeNull();
  });

  it('falls back to graph for invalid ?tab=', () => {
    mounted = renderAt(['/agent/a1?tab=bogus']);
    expect(mounted.container.querySelector('[data-testid=graph-tab]')).not.toBeNull();
  });

  it('opens a support agent on its prompt, which is what its chat runs on', () => {
    mounted = renderAt(['/agent/s1'], { id: 's1', name: 'Suha', starterTemplate: 'support' });
    expect(mounted.container.querySelector('[data-testid=prompt-tab]')).not.toBeNull();
  });

  it('still opens a support agent on the tab the URL names', () => {
    mounted = renderAt(['/agent/s1?tab=graph'], { id: 's1', name: 'Suha', starterTemplate: 'support' });
    expect(mounted.container.querySelector('[data-testid=graph-tab]')).not.toBeNull();
  });

  it('switches tab when a tab button is clicked', () => {
    mounted = renderAt(['/agent/a1']);
    const buttons = Array.from(mounted.container.querySelectorAll<HTMLButtonElement>('nav button'));
    const promptBtn = buttons.find(b => b.textContent?.startsWith('tabPrompt'));
    expect(promptBtn).toBeDefined();
    act(() => { promptBtn!.click(); });
    expect(mounted!.container.querySelector('[data-testid=prompt-tab]')).not.toBeNull();
  });
});
