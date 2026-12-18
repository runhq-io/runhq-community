// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useChannelStore } from '@runhq/ui';
import { TaskChannelsSection } from './TaskChannelsSection';

beforeEach(() => {
  useChannelStore.setState({
    channels: new Map<string, any>([
      ['c1', { id: 'c1', name: 'Roadmap', type: 'todo', projectId: 'p1' }],
      ['c2', { id: 'c2', name: 'Bugs', type: 'todo', projectId: 'p1' }],
      ['cChat', { id: 'cChat', name: 'general', type: 'chat', projectId: 'p1' }],
      ['cLegacy', { id: 'cLegacy', name: 'todo', type: 'chat', projectId: 'p1' }],
    ]),
    createChannel: vi.fn().mockResolvedValue('c3'),
    updateChannel: vi.fn().mockResolvedValue(true),
    deleteChannel: vi.fn().mockResolvedValue(true),
  } as any);
});

describe('TaskChannelsSection', () => {
  it('lists the project\'s todo channels (not chat channels)', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin />);
    expect(screen.getByText('Roadmap')).toBeTruthy();
    expect(screen.getByText('Bugs')).toBeTruthy();
    // Legacy todo channel (type=chat, name=todo) must appear — same predicate as Todo tab
    expect(screen.getByText('todo')).toBeTruthy();
    // Non-todo chat channels must NOT appear
    expect(screen.queryByText('general')).toBeNull();
  });

  it('shows source options with Sentry/Discord/Slack disabled (Coming soon)', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin />);
    fireEvent.click(screen.getByTestId('add-task-channel'));
    expect((screen.getByTestId('source-manual') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('source-widget') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('source-sentry') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('source-discord') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('source-slack') as HTMLButtonElement).disabled).toBe(true);
  });

  it('creates a todo channel immediately on Manual source pick with a source-derived name (no name prompt)', async () => {
    render(<TaskChannelsSection projectId="p1" isAdmin />);
    fireEvent.click(screen.getByTestId('add-task-channel'));
    // No name input exists anymore.
    expect(screen.queryByTestId('new-channel-name')).toBeNull();
    fireEvent.click(screen.getByTestId('source-manual'));
    const createChannel = useChannelStore.getState().createChannel as any;
    expect(createChannel).toHaveBeenCalledWith(expect.objectContaining({ name: 'Manual', projectId: 'p1', type: 'todo' }));
  });

  it('Widget source pick creates the channel and opens its config; name dedupes against existing', async () => {
    const onConfigure = vi.fn();
    useChannelStore.setState({
      channels: new Map<string, any>([
        ['w1', { id: 'w1', name: 'Widget', type: 'todo', projectId: 'p1' }],
      ]),
      createChannel: vi.fn().mockResolvedValue('w2'),
    } as any);
    render(<TaskChannelsSection projectId="p1" isAdmin onConfigure={onConfigure} />);
    fireEvent.click(screen.getByTestId('add-task-channel'));
    fireEvent.click(screen.getByTestId('source-widget'));
    const createChannel = useChannelStore.getState().createChannel as any;
    expect(createChannel).toHaveBeenCalledWith(expect.objectContaining({ name: 'Widget 2', projectId: 'p1', type: 'todo' }));
    // onConfigure fires with the new channel id once creation resolves.
    await waitFor(() => expect(onConfigure).toHaveBeenCalledWith('w2'));
  });

  it('renames a channel via updateChannel', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin />);
    fireEvent.click(screen.getByTestId('rename-channel-c1'));
    const input = screen.getByTestId('rename-input-c1') as HTMLInputElement;
    expect(input.value).toBe('Roadmap'); // seeded with current name
    fireEvent.change(input, { target: { value: 'Roadmap v2' } });
    fireEvent.click(screen.getByTestId('rename-save-c1'));
    const updateChannel = useChannelStore.getState().updateChannel as any;
    expect(updateChannel).toHaveBeenCalledWith('c1', { name: 'Roadmap v2' });
  });

  it('does not call updateChannel when the name is unchanged', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin />);
    fireEvent.click(screen.getByTestId('rename-channel-c1'));
    fireEvent.click(screen.getByTestId('rename-save-c1')); // unchanged
    expect((useChannelStore.getState().updateChannel as any)).not.toHaveBeenCalled();
  });

  it('deletes a channel via deleteChannel only after confirm', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin />);
    fireEvent.click(screen.getByTestId('delete-channel-c2'));
    const deleteChannel = useChannelStore.getState().deleteChannel as any;
    expect(deleteChannel).not.toHaveBeenCalled(); // confirm not yet clicked
    fireEvent.click(screen.getByTestId('delete-confirm-c2'));
    expect(deleteChannel).toHaveBeenCalledWith('c2');
  });

  it('cancel on delete confirm does not call deleteChannel', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin />);
    fireEvent.click(screen.getByTestId('delete-channel-c2'));
    fireEvent.click(screen.getByTestId('delete-cancel-c2'));
    expect((useChannelStore.getState().deleteChannel as any)).not.toHaveBeenCalled();
  });

  it('hides rename/delete controls for non-admins', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin={false} />);
    expect(screen.queryByTestId('rename-channel-c1')).toBeNull();
    expect(screen.queryByTestId('delete-channel-c1')).toBeNull();
  });

  it('shows a configure gear per channel that calls onConfigure with the channel id', () => {
    const onConfigure = vi.fn();
    render(<TaskChannelsSection projectId="p1" isAdmin onConfigure={onConfigure} />);
    fireEvent.click(screen.getByTestId('configure-channel-c1'));
    expect(onConfigure).toHaveBeenCalledWith('c1');
  });

  it('omits the configure gear when no onConfigure handler is provided', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin />);
    expect(screen.queryByTestId('configure-channel-c1')).toBeNull();
  });

  it('hides the configure gear for non-admins', () => {
    render(<TaskChannelsSection projectId="p1" isAdmin={false} onConfigure={vi.fn()} />);
    expect(screen.queryByTestId('configure-channel-c1')).toBeNull();
  });
});
