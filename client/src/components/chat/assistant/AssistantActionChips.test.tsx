// @vitest-environment jsdom
/**
 * The chip strip answers one question: what did the agent DO to my project?
 *
 * A turn runs many reads to work out an answer; showing them here ("Listed 26
 * jobs · Listed 40 tasks · Read task …") buries the one line that matters and
 * tells the reader nothing they asked about. The trace above the reply already
 * shows that work.
 */
import React from 'react';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AssistantAction } from '@runhq/server-protocol';
import { useConnectionStore, useProjectStore } from '@runhq/ui';
import { isReportableAction } from '@runhq/ui';
import { AssistantActionChips } from './AssistantActionChips';

const read = (summary: string): AssistantAction => ({ tool: 'list_jobs', summary, ok: true, readOnly: true });
const did = (summary: string): AssistantAction => ({ tool: 'send_job_message', summary, ok: true });

beforeEach(() => {
  useConnectionStore.setState({ serverId: 's1' });
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', name: 'Webapp', serverId: 's1' } as never]]) });
});

afterEach(() => cleanup());

/** The chips, as the reader sees them: rendered inside the router the app has. */
const renderChips = (actions: AssistantAction[]) =>
  render(<MemoryRouter><AssistantActionChips actions={actions} /></MemoryRouter>);

/** The chips actually rendered, in order. */
const chips = () => screen.queryAllByRole('listitem').map((li) => li.textContent?.trim() ?? '');

describe('AssistantActionChips', () => {
  describe('a chip that names what it acted on is the way there', () => {
    const created: AssistantAction = {
      tool: 'create_task', summary: 'Created task "Fix login"', ok: true,
      target: { kind: 'task', projectId: 'p1', taskId: 't9' },
    };

    it('links to the task it created', () => {
      renderChips([created]);
      const link = screen.getByRole('link');
      expect(link.textContent).toContain('Created task "Fix login"');
      expect(link.getAttribute('href')).toBe('/server/s1/project/p1/tickets?todo=t9');
    });

    it('leaves a chip whose target no longer resolves as a plain chip', () => {
      useProjectStore.setState({ projects: new Map() });
      renderChips([created]);
      expect(screen.queryByRole('link')).toBeNull();
      expect(chips()).toEqual(['Created task "Fix login"']);
    });

    it('never links a FAILED action — it changed nothing to go to', () => {
      renderChips([{ ...created, ok: false, summary: 'Could not create the task', error: 'forbidden' }]);
      expect(screen.queryByRole('link')).toBeNull();
    });

    it('leaves an action recorded before targets existed as a plain chip', () => {
      renderChips([{ tool: 'create_task', summary: 'Created task "Fix login"', ok: true }]);
      expect(screen.queryByRole('link')).toBeNull();
    });
  });

  it('shows what changed and hides the reads that got there', () => {
    render(<AssistantActionChips actions={[
      read('Listed 26 jobs'), read('Listed 40 tasks'), read('Read task "refactor tool dashboard"'),
      did('Sent a message to job "refactor tool dashboard"'), { tool: 'navigate', summary: 'Opened the job', ok: true },
    ]} />);
    expect(chips()).toEqual(['Sent a message to job "refactor tool dashboard"', 'Opened the job']);
  });

  it('keeps a FAILED read: it is the honest reason the answer is thin', () => {
    render(<AssistantActionChips actions={[
      { tool: 'get_widget_status', summary: 'Could not read the widget setup', ok: false, readOnly: true, error: 'forbidden' },
    ]} />);
    expect(chips()).toEqual(['Could not read the widget setup']);
  });

  it('renders nothing when the turn only read — no empty strip under the reply', () => {
    const { container } = render(<AssistantActionChips actions={[read('Listed 26 jobs'), read('Listed 40 tasks')]} />);
    expect(container.innerHTML).toBe('');
  });

  it('treats an action recorded before `readOnly` existed as a change, not a read', () => {
    // Older replies carry no flag; dropping them would silently erase history.
    expect(isReportableAction({ tool: 'create_task', summary: 'Created task "Fix login"', ok: true })).toBe(true);
  });
});
