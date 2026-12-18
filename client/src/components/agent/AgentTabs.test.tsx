// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AgentTabs } from './AgentTabs';
import { AgentTabDirtyProvider } from './AgentTabDirtyContext';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));

const setCurrentPageMock = vi.fn();
vi.mock('@/stores/appStore', () => ({
  useAppStore: Object.assign(
    (sel: any) => sel({ setMobileDrawerOpen: () => {} }),
    { getState: () => ({ setCurrentPage: setCurrentPageMock }) },
  ),
}));

const agent: any = { id: 'a1', name: 'Test' };

function clearBody() {
  while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
}

function mount(opts: { isAnyDirty: boolean; dirtyTabs?: Set<string> }) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onChange = vi.fn();
  const onBack = vi.fn();
  act(() => {
    root.render(
      <AgentTabDirtyProvider
        isAnyDirty={opts.isAnyDirty}
        dirtyTabs={opts.dirtyTabs ?? new Set()}
        setDirty={() => {}}
      >
        <AgentTabs agent={agent} isAdmin={true} active="graph" onChange={onChange} onBack={onBack} />
      </AgentTabDirtyProvider>
    );
  });
  return { container, root, onChange, onBack };
}

describe('AgentTabs', () => {
  let m: ReturnType<typeof mount> | null = null;
  beforeEach(() => { setCurrentPageMock.mockReset(); });
  afterEach(() => { if (m) { act(() => m!.root.unmount()); clearBody(); } m = null; });

  it('renders the three tabs', () => {
    m = mount({ isAnyDirty: false });
    const labels = Array.from(m.container.querySelectorAll('nav button')).map(b => b.textContent);
    expect(labels.some(l => l?.startsWith('tabGraph')))  .toBe(true);
    expect(labels.some(l => l?.startsWith('tabPrompt'))).toBe(true);
    expect(labels.some(l => l?.startsWith('tabHistory'))).toBe(true);
  });

  it('calls onChange when a different tab is clicked (no dirty)', () => {
    m = mount({ isAnyDirty: false });
    const promptBtn = Array.from(m.container.querySelectorAll<HTMLButtonElement>('nav button'))
      .find(b => b.textContent?.startsWith('tabPrompt'))!;
    act(() => { promptBtn.click(); });
    expect(m.onChange).toHaveBeenCalledWith('prompt');
  });

  it('confirms before switching tabs when dirty', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    m = mount({ isAnyDirty: true, dirtyTabs: new Set(['graph']) });
    const promptBtn = Array.from(m.container.querySelectorAll<HTMLButtonElement>('nav button'))
      .find(b => b.textContent?.startsWith('tabPrompt'))!;
    act(() => { promptBtn.click(); });
    expect(confirmSpy).toHaveBeenCalled();
    expect(m.onChange).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('renders the unsaved dot on dirty tab', () => {
    m = mount({ isAnyDirty: true, dirtyTabs: new Set(['prompt']) });
    const promptBtn = Array.from(m.container.querySelectorAll('nav button'))
      .find(b => b.textContent?.startsWith('tabPrompt'))!;
    expect(promptBtn.textContent).toContain('●');
  });

  // Regression: the back arrow used to hardcode setCurrentPage('agents'), which
  // in the desktop tab shell stacked the legacy full-page agents list on top of
  // the tabs — showing a back arrow that shell has no use for and swallowing
  // clicks on the Todo/Jobs tabs. Leaving the editor is the host's decision now.
  it('back button calls onBack and never navigates by itself', () => {
    m = mount({ isAnyDirty: false });
    const backBtn = m.container.querySelector('button[aria-label="Back to agents"]') as HTMLButtonElement;
    act(() => { backBtn.click(); });
    expect(m.onBack).toHaveBeenCalledTimes(1);
    expect(setCurrentPageMock).not.toHaveBeenCalled();
  });

  it('back button confirms when dirty and stays put on cancel', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    m = mount({ isAnyDirty: true, dirtyTabs: new Set(['graph']) });
    const backBtn = m.container.querySelector('button[aria-label="Back to agents"]') as HTMLButtonElement;
    act(() => { backBtn.click(); });
    expect(confirmSpy).toHaveBeenCalled();
    expect(m.onBack).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('settings button confirms when dirty', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    m = mount({ isAnyDirty: true, dirtyTabs: new Set(['graph']) });
    const settingsBtn = m.container.querySelector('button[aria-label="Agent settings"]') as HTMLButtonElement;
    act(() => { settingsBtn.click(); });
    expect(confirmSpy).toHaveBeenCalled();
    expect(setCurrentPageMock).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
