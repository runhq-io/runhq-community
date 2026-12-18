// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { AgentHistoryTab } from './AgentHistoryTab';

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

const listMock = vi.fn();
const selectJobMock = vi.fn();

(window as any).server = { jobs: { list: listMock } };

vi.mock('@runhq/ui', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('@runhq/ui')),
  useJobStore: Object.assign(
    (sel: any) => sel({ jobs: new Map() }),
    { getState: () => ({ selectJob: selectJobMock }) },
  ),
}));

const agent: any = { id: 'a1' };

function clearBody() {
  while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
}

async function mount() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<AgentHistoryTab agent={agent} />); });
  await act(async () => { await Promise.resolve(); });
  return { container, root };
}

describe('AgentHistoryTab', () => {
  beforeEach(() => { listMock.mockReset(); selectJobMock.mockReset(); });
  let m: { container: HTMLElement; root: Root } | null = null;
  afterEach(() => { if (m) { act(() => m!.root.unmount()); clearBody(); } m = null; });

  it('shows total empty state when no jobs', async () => {
    listMock.mockResolvedValue([]);
    m = await mount();
    expect(m.container.textContent).toContain('historyEmptyState');
    expect(listMock).toHaveBeenCalledWith({ agentId: 'a1' });
  });

  it('renders past section with completed jobs', async () => {
    listMock.mockResolvedValue([
      { id: 'j1', agentId: 'a1', name: 'first',  status: 'completed', createdAt: 1000, completedAt: 2000, startedAt: 1000 },
      { id: 'j2', agentId: 'a1', name: 'second', status: 'failed',    createdAt: 2000 },
    ]);
    m = await mount();
    expect(m.container.textContent).toContain('historyPastSection');
    expect(m.container.textContent).toContain('first');
    expect(m.container.textContent).toContain('second');
  });

  it('caps past list at 100 and shows truncated note', async () => {
    listMock.mockResolvedValue(
      Array.from({ length: 150 }, (_, i) => ({
        id: `j${i}`, agentId: 'a1', name: `job ${i}`, status: 'completed', createdAt: 1000 + i,
      }))
    );
    m = await mount();
    expect(m.container.textContent).toContain('historyTruncated');
  });

  it('clicking a row selects the job', async () => {
    listMock.mockResolvedValue([
      { id: 'j1', agentId: 'a1', name: 'one', status: 'completed', createdAt: 1000 },
    ]);
    m = await mount();
    const btn = Array.from(m.container.querySelectorAll('button')).find(b => b.textContent?.includes('one'))!;
    act(() => { btn.click(); });
    expect(selectJobMock).toHaveBeenCalledWith('j1');
  });
});
