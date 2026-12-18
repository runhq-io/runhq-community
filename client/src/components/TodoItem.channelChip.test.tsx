// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { TodoItem } from './TodoItem';

const baseTodo: any = {
  id: 't1', channelId: 'c1', title: 'Fix login', status: 'pending',
  upvotes: 0, isArchived: false, createdAt: Date.now(), updatedAt: Date.now(),
};
const noop = () => {};
const commonProps: any = {
  isAdmin: false, isOwner: false,
  stage: { stage: 'waiting', envId: null }, agent: 'none',
  onUpvote: noop, onClick: noop, onAssign: noop, onDelete: noop, onArchive: noop,
};

describe('TodoItem channel chip', () => {
  it('does not render a chip when channelName is absent', () => {
    render(<TodoItem todo={baseTodo} {...commonProps} />);
    expect(screen.queryByTestId('todo-channel-chip')).toBeNull();
  });

  it('renders the channel chip and fires onChannelClick', () => {
    const onChannelClick = vi.fn();
    render(<TodoItem todo={baseTodo} {...commonProps} channelName="Bugs" onChannelClick={onChannelClick} />);
    const chip = screen.getByTestId('todo-channel-chip');
    expect(chip.textContent).toContain('Bugs');
    fireEvent.click(chip);
    expect(onChannelClick).toHaveBeenCalledWith('c1');
  });
});
