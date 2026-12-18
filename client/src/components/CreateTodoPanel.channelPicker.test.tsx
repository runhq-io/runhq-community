// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CreateTodoPanel } from './CreateTodoPanel';

const noop = async () => true;

describe('CreateTodoPanel channel picker', () => {
  it('omits the picker when no channelOptions given', () => {
    render(<CreateTodoPanel onClose={noop as any} onCreate={noop} />);
    expect(screen.queryByTestId('create-todo-channel-select')).toBeNull();
  });

  it('renders the picker, defaults to defaultChannelId, and reports changes', () => {
    const onTargetChannelChange = vi.fn();
    render(
      <CreateTodoPanel
        onClose={noop as any}
        onCreate={noop}
        channelOptions={[{ id: 'c1', name: 'Roadmap' }, { id: 'c2', name: 'Bugs' }]}
        defaultChannelId="c2"
        onTargetChannelChange={onTargetChannelChange}
      />,
    );
    const select = screen.getByTestId('create-todo-channel-select') as HTMLSelectElement;
    expect(select.value).toBe('c2');
    expect(onTargetChannelChange).toHaveBeenCalledWith('c2'); // mount report
    fireEvent.change(select, { target: { value: 'c1' } });
    expect(onTargetChannelChange).toHaveBeenLastCalledWith('c1');
  });
});
