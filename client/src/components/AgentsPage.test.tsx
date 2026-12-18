// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import type { AgentEntity } from '@runhq/server-protocol';
import { AgentsPage } from './AgentsPage';
import { useAgentEntityStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';

// react-i18next mock: t() returns the key. Tests assert on the i18n keys themselves.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && 'name' in opts) return `${key}:${opts.name}`;
      return key;
    },
  }),
}));

// AgentSprite isn't relevant to behavior; render a stub.
vi.mock('./AgentSprite', () => ({
  AgentSprite: () => <div data-testid="agent-sprite" />,
}));

const baseAgent: AgentEntity = {
  id: 'a_1',
  serverId: 'srv',
  name: 'agent-one',
  description: 'desc',
  character: 'bot',
  systemPrompt: null,
  model: null,
  enabledTools: [],
  startingFolder: null,
  startingCommand: null,
  jobStartCommand: null,
  capabilities: null,
  memory: null,
  runtime: 'peonbot',
  config: null,
  autoStartTasks: true,
  executionMode: 'prompt',
  undeletable: false,
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  currentStatus: 'idle',
  activeJobCount: 0,
} as AgentEntity;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  useAgentEntityStore.setState({
    entities: new Map([
      ['a_1', baseAgent],
      ['a_2', { ...baseAgent, id: 'a_2', name: 'system-agent', undeletable: true }],
    ]),
  } as any);
  useAppStore.setState({ currentPage: 'agents' } as any);
});

function renderPage(overrides?: Partial<React.ComponentProps<typeof AgentsPage>>) {
  const onBack = vi.fn();
  const onCreateAgent = vi.fn();
  const onSelectAgent = vi.fn();
  render(
    <AgentsPage onBack={onBack} onCreateAgent={onCreateAgent} onSelectAgent={onSelectAgent} {...overrides} />,
  );
  return { onBack, onCreateAgent, onSelectAgent };
}

describe('AgentsPage back button', () => {
  it('renders the back arrow and wires it to onBack when onBack is provided', () => {
    const { onBack } = renderPage();
    const back = screen.getByLabelText('Back');
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('hides the back arrow when onBack is omitted (top-level surface, e.g. desktop tab)', () => {
    render(<AgentsPage onCreateAgent={vi.fn()} onSelectAgent={vi.fn()} />);
    expect(screen.queryByLabelText('Back')).toBeNull();
  });
});

describe('AgentsPage rows', () => {
  it('renders one row per agent with an identity area, description textarea, and […] menu', () => {
    renderPage();
    // Graph button no longer exists anywhere.
    expect(screen.queryByText('actionGraph')).toBeNull();
    expect(screen.getByLabelText('Open agent-one graph')).toBeTruthy();
    expect(screen.getByLabelText('Open system-agent graph')).toBeTruthy();
    expect(screen.getAllByLabelText('invokeCriteriaPlaceholder').length).toBe(2);
    expect(screen.getAllByLabelText('actionMore').length).toBe(2);
  });

  it('clicking the identity area calls onSelectAgent for that agent', () => {
    const { onSelectAgent } = renderPage();
    fireEvent.click(screen.getByLabelText('Open agent-one graph'));
    expect(onSelectAgent).toHaveBeenCalledTimes(1);
    expect(onSelectAgent).toHaveBeenCalledWith('a_1');
  });

  it('Settings (in the […] menu) selects entity + sets page to agent-entity-settings', () => {
    const setCurrentPage = vi.spyOn(useAppStore.getState(), 'setCurrentPage');
    const selectAgentEntity = vi.spyOn(useAgentEntityStore.getState(), 'selectAgentEntity');
    renderPage();
    fireEvent.click(screen.getAllByLabelText('actionMore')[0]);
    fireEvent.click(screen.getByText('actionSettings'));
    expect(selectAgentEntity).toHaveBeenCalledWith('a_1');
    expect(setCurrentPage).toHaveBeenCalledWith('agent-entity-settings');
  });

  it('editing the description textarea persists via updateEntity on blur', async () => {
    const updateSpy = vi
      .spyOn(useAgentEntityStore.getState(), 'updateEntity')
      .mockResolvedValue(undefined);
    renderPage();
    const textarea = screen.getAllByLabelText('invokeCriteriaPlaceholder')[0] as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'runs the test suite' } });
    fireEvent.blur(textarea);
    expect(updateSpy).toHaveBeenCalledWith('a_1', { description: 'runs the test suite' });
  });

  it('does not call updateEntity when the description is unchanged on blur', () => {
    const updateSpy = vi
      .spyOn(useAgentEntityStore.getState(), 'updateEntity')
      .mockResolvedValue(undefined);
    renderPage();
    const textarea = screen.getAllByLabelText('invokeCriteriaPlaceholder')[0] as HTMLTextAreaElement;
    fireEvent.blur(textarea);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('[…] menu hides Delete for undeletable agents', () => {
    renderPage();
    const moreButtons = screen.getAllByLabelText('actionMore');
    // Index 1 == 'system-agent' (undeletable: true) per beforeEach
    fireEvent.click(moreButtons[1]);
    expect(screen.queryByText('actionDelete')).toBeNull();
    expect(screen.getByText('actionClone')).toBeTruthy();
  });

  it('[…] menu shows Clone and Delete for normal agents', () => {
    renderPage();
    const moreButtons = screen.getAllByLabelText('actionMore');
    fireEvent.click(moreButtons[0]);
    expect(screen.getByText('actionClone')).toBeTruthy();
    expect(screen.getByText('actionDelete')).toBeTruthy();
  });

  it('Delete menu item opens confirm modal; Cancel dismisses it', () => {
    renderPage();
    fireEvent.click(screen.getAllByLabelText('actionMore')[0]);
    fireEvent.click(screen.getByText('actionDelete'));
    expect(screen.getByText('confirmDeleteAgentShort:agent-one')).toBeTruthy();
    fireEvent.click(screen.getByText('cancel'));
    expect(screen.queryByText('confirmDeleteAgentShort:agent-one')).toBeNull();
  });

  it('renders a drag handle per row', () => {
    renderPage();
    expect(screen.getAllByTestId('agent-drag-handle').length).toBe(2);
  });

  it('dragging row 0 onto row 1 persists the new order via reorderEntities', () => {
    const reorderSpy = vi
      .spyOn(useAgentEntityStore.getState(), 'reorderEntities')
      .mockResolvedValue(undefined);
    renderPage();
    const handles = screen.getAllByTestId('agent-drag-handle');
    // The whole row is the drop target; grab the row container of the second agent.
    const targetRow = handles[1].parentElement as HTMLElement;
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: vi.fn() };
    fireEvent.dragStart(handles[0], { dataTransfer });
    fireEvent.dragOver(targetRow, { dataTransfer });
    fireEvent.drop(targetRow, { dataTransfer });
    // a_1 (sortOrder 0) and a_2 (sortOrder 0, insertion order) swap → ['a_2', 'a_1'].
    expect(reorderSpy).toHaveBeenCalledWith(['a_2', 'a_1']);
  });

  it('Clone calls cloneEntity then navigates to the new agent settings page', async () => {
    const cloneSpy = vi.spyOn(useAgentEntityStore.getState(), 'cloneEntity').mockResolvedValue('a_new');
    const setCurrentPage = vi.spyOn(useAppStore.getState(), 'setCurrentPage');
    const selectAgentEntity = vi.spyOn(useAgentEntityStore.getState(), 'selectAgentEntity');
    renderPage();
    fireEvent.click(screen.getAllByLabelText('actionMore')[0]);
    fireEvent.click(screen.getByText('actionClone'));
    // Let the promise resolve.
    await new Promise((r) => setTimeout(r, 0));
    expect(cloneSpy).toHaveBeenCalledWith('a_1');
    expect(selectAgentEntity).toHaveBeenCalledWith('a_new');
    expect(setCurrentPage).toHaveBeenCalledWith('agent-entity-settings');
  });
});
