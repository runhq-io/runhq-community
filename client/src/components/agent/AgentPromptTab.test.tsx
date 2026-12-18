// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AgentPromptTab } from './AgentPromptTab';
import { AgentTabDirtyProvider } from './AgentTabDirtyContext';

const updateEntityMock = vi.fn().mockResolvedValue(undefined);
vi.mock('@runhq/ui', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@runhq/ui')),
  useAgentEntityStore: { getState: () => ({ updateEntity: updateEntityMock }) },
}));

const agent: any = { id: 'a1', name: 'A', systemPrompt: 'hello' };

function clearBody() {
  while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
}

function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const setDirty = vi.fn();
  act(() => {
    root.render(
      <AgentTabDirtyProvider isAnyDirty={false} dirtyTabs={new Set()} setDirty={setDirty}>
        <AgentPromptTab agent={agent} />
      </AgentTabDirtyProvider>
    );
  });
  return { container, root, setDirty };
}

function setTextareaValue(ta: HTMLTextAreaElement, v: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(ta, v);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('AgentPromptTab', () => {
  let m: ReturnType<typeof mount> | null = null;
  beforeEach(() => { updateEntityMock.mockClear(); });
  afterEach(() => { if (m) { act(() => m!.root.unmount()); clearBody(); } m = null; });

  it('Save button is disabled when value matches agent.systemPrompt', () => {
    m = mount();
    const btn = m.container.querySelector('button')!;
    expect((btn as HTMLButtonElement).disabled).toBe(true);
  });

  it('reports dirty when value diverges and saves trimmed value', async () => {
    m = mount();
    const ta = m.container.querySelector('textarea')!;
    act(() => { setTextareaValue(ta, '  edited  '); });
    expect(m.setDirty).toHaveBeenCalledWith('prompt', true);
    const btn = m.container.querySelector('button')! as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await act(async () => { btn.click(); });
    expect(updateEntityMock).toHaveBeenCalledWith('a1', { systemPrompt: 'edited' });
  });

  it('Cmd-S triggers save and calls preventDefault', async () => {
    m = mount();
    const ta = m.container.querySelector('textarea')!;
    act(() => { setTextareaValue(ta, 'edited'); });
    const ev = new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true });
    const preventDefault = vi.spyOn(ev, 'preventDefault');
    await act(async () => { window.dispatchEvent(ev); });
    expect(preventDefault).toHaveBeenCalled();
    expect(updateEntityMock).toHaveBeenCalled();
  });
});
