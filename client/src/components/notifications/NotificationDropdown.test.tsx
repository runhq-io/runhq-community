// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { NotificationWire } from '@runhq/server-protocol';
import { useNotificationsStore } from '@runhq/ui';
import { NotificationDropdown } from './NotificationDropdown';

const real = useNotificationsStore.getState();
const clearInbox = vi.fn(async () => {});
const notif = (id: string, server_id: string): NotificationWire => ({
  id, user_id: 'u', server_id, server_name: server_id, project_id: 'p', project_name: 'P',
  task_id: null, task_title: id, channel_id: null, job_id: null, event_type: 'completed',
  read_at: null, archived_at: null, created_at: '2026-12-09T00:00:00.000Z',
});

beforeEach(() => {
  useNotificationsStore.setState({ refresh: vi.fn(async () => {}), clearInbox, items: [notif('a', 's1'), notif('b', 's2')] });
});
afterEach(() => {
  vi.clearAllMocks();
  useNotificationsStore.setState(real, true);
});

/** The bell the inbox is placed against: it stays hidden until placed. */
const bell = () => {
  const el = document.createElement('button');
  document.body.appendChild(el);
  return { current: el };
};

const open = () => {
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <NotificationDropdown anchorRef={bell()} onClose={onClose} server={{ id: 's1', name: 'umbrella' }} />
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
  return { onClose, confirm: screen.getByRole('alertdialog') };
};

describe('the inbox Clear all', () => {
  it("asks first, and clears the server's notifications in view", () => {
    const { confirm, onClose } = open();
    expect(within(confirm).getByText('Clear all notifications from umbrella?')).toBeTruthy();
    fireEvent.mouseDown(within(confirm).getByRole('button', { name: 'Clear' }));
    expect(onClose).not.toHaveBeenCalled();  // a click in the confirm is not outside the inbox
    fireEvent.click(within(confirm).getByRole('button', { name: 'Clear' }));
    expect(clearInbox).toHaveBeenCalledWith({ serverId: 's1' });
  });

  it('under All servers, clears everything', () => {
    render(
      <MemoryRouter>
        <NotificationDropdown anchorRef={bell()} onClose={() => {}} server={{ id: 's1', name: 'umbrella' }} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('tab', { name: /All servers/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Clear' }));
    expect(clearInbox).toHaveBeenCalledWith({ serverId: null });
  });

  it('Escape cancels the confirm, not the inbox', () => {
    const { onClose } = open();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(clearInbox).not.toHaveBeenCalled();
  });
});
