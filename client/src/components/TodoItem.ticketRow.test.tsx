// @vitest-environment jsdom
/**
 * A ticket row answers, at a glance and always in the same place: is an agent
 * on it (the pill at the right edge), where is it (the stage, in words when the
 * list is not grouped by stage), and who filed it (a colleague, the public, or
 * an automation).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useChannelStore, useJobStore, useProjectStore } from '@runhq/ui';
import { TodoItem } from './TodoItem';

const noop = () => {};
const base: any = {
  id: 't1', channelId: 'c1', title: 'Fix login', status: 'pending', jobId: null,
  upvotes: 0, isArchived: false, createdAt: Date.now(), updatedAt: Date.now(),
  createdBy: 'u1', createdByType: 'member', sourceType: 'native',
};
const props: any = {
  isAdmin: false, isOwner: false,
  stage: { stage: 'waiting', envId: null }, agent: 'none',
  onUpvote: noop, onClick: noop, onAssign: noop, onDelete: noop, onArchive: noop,
};

beforeEach(() => {
  useJobStore.setState({ jobs: new Map() });
  useChannelStore.setState({ channels: new Map([['c1', { id: 'c1', projectId: 'p1', type: 'todo', name: 'todo' } as any]]) });
  useProjectStore.setState({
    projects: new Map([['p1', {
      id: 'p1', name: 'P',
      deployConfig: { environments: [{ id: 'stg', name: 'staging' }, { id: 'prd', name: 'production' }] },
    } as any]]),
  });
});

describe('TodoItem: the agent pill', () => {
  it('says "No agent" on a ticket nobody is on, and offers no start to a non-admin', () => {
    render(<TodoItem todo={base} {...props} />);
    const pill = screen.getByTestId('ticket-agent');
    expect(pill.getAttribute('data-agent')).toBe('none');
    expect(pill.textContent).toContain('No agent');
    expect(pill.tagName).toBe('SPAN');
  });

  it('lets an admin start an agent from the pill', () => {
    const onAssign = vi.fn();
    render(<TodoItem todo={base} {...props} isAdmin onAssign={onAssign} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start agent' }));
    expect(onAssign).toHaveBeenCalledTimes(1);
  });

  it('offers no start on a shipped ticket', () => {
    render(<TodoItem todo={{ ...base, status: 'deployed:prd' }} {...props} isAdmin stage={{ stage: 'deployed', envId: 'prd' }} />);
    expect(screen.queryByRole('button', { name: 'Start agent' })).toBeNull();
  });

  it('opens the job from a working agent\'s pill', () => {
    const onSelectJob = vi.fn();
    render(
      <TodoItem
        todo={{ ...base, jobId: 'j1' }} {...props}
        agent="working" stage={{ stage: 'working', envId: null }} onSelectJob={onSelectJob}
      />,
    );
    const pill = screen.getByTestId('ticket-agent');
    expect(pill.textContent).toContain('Working');
    fireEvent.click(pill);
    expect(onSelectJob).toHaveBeenCalledWith('j1');
  });

  it('says "Needs you" when the agent is blocked on a person', () => {
    render(<TodoItem todo={{ ...base, jobId: 'j1' }} {...props} agent="needs_you" stage={{ stage: 'working', envId: null }} />);
    expect(screen.getByTestId('ticket-agent').textContent).toContain('Needs you');
  });
});

describe('TodoItem: the stage', () => {
  it('names the environment a shipped ticket is live on', () => {
    render(<TodoItem todo={{ ...base, status: 'deployed:stg' }} {...props} stage={{ stage: 'deployed', envId: 'stg' }} />);
    expect(screen.getByTestId('ticket-stage').textContent).toBe('On staging');
  });

  it('leaves the stage to the group heading when the list is grouped by stage', () => {
    render(<TodoItem todo={base} {...props} showStage={false} />);
    expect(screen.queryByTestId('ticket-stage')).toBeNull();
  });
});

describe('TodoItem: who filed it', () => {
  it('names a colleague', () => {
    render(<TodoItem todo={base} {...props} creatorDisplayName="Charm" creatorIsMember />);
    expect(screen.getByTitle('Filed by Charm').textContent).toBe('Charm');
  });

  it('marks a public ticket by the visitor\'s name', () => {
    render(<TodoItem todo={{ ...base, createdBy: 'v1', createdByType: 'external', sourceType: 'widget', createdByName: 'Dana' }} {...props} />);
    expect(screen.getByTitle('Public ticket from Dana').textContent).toBe('Dana');
  });

  it('calls a nameless tool-filed ticket "Automation"', () => {
    render(<TodoItem todo={{ ...base, createdBy: null, createdByType: 'system', sourceType: 'errors' }} {...props} />);
    expect(screen.getByTitle('Filed by Automation').textContent).toBe('Automation');
  });
});

describe('TodoItem: "No agent" only where one is wanted', () => {
  it('says nothing about agents on finished work', () => {
    render(<TodoItem todo={{ ...base, status: 'merged' }} {...props} stage={{ stage: 'merged', envId: null }} />);
    expect(screen.queryByTestId('ticket-agent')).toBeNull();
  });

  it('says "No agent" on a ticket whose agent stopped before finishing', () => {
    render(<TodoItem todo={{ ...base, status: 'in_progress' }} {...props} stage={{ stage: 'stalled', envId: null }} />);
    expect(screen.getByTestId('ticket-agent').textContent).toContain('No agent');
  });
});
