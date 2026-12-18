// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { NotificationWire } from '@runhq/server-protocol';
import { useConnectionStore, useNotificationsStore } from '@runhq/ui';
import { isNotificationShown } from './shownNotifications';
import { useMarkShownNotificationsRead } from './useMarkShownNotificationsRead';

function notif(id: string, over: Partial<NotificationWire> = {}): NotificationWire {
  return {
    id, user_id: 'u', server_id: 's1', server_name: 'RunHQ', project_id: 'p1', project_name: 'App',
    task_id: null, task_title: id, channel_id: null, job_id: 'j1', event_type: 'need_help',
    read_at: null, archived_at: null, created_at: '2026-11-07T00:00:00.000Z', ...over,
  };
}

const JOB = { projectId: 'p1', tool: 'jobs', jobId: 'j1' };
const real = useNotificationsStore.getState();
const connection = useConnectionStore.getState();
const markManyRead = vi.fn(async () => {});
let focused: boolean;

beforeEach(() => {
  focused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  useConnectionStore.setState({ serverId: 's1' });
  useNotificationsStore.setState({ markManyRead });
});
afterEach(() => {
  vi.restoreAllMocks();
  markManyRead.mockClear();
  useNotificationsStore.setState(real, true);
  useConnectionStore.setState(connection, true);
});

describe('useMarkShownNotificationsRead', () => {
  it('REPRO: opening a job reads what the badge counted for it, and nothing else', () => {
    useNotificationsStore.setState({ items: [notif('mine'), notif('other', { job_id: 'j2' })] });
    renderHook(() => useMarkShownNotificationsRead(JOB));
    expect(markManyRead).toHaveBeenCalledTimes(1);
    expect(markManyRead).toHaveBeenCalledWith(['mine']);
  });

  it('leaves alone the same ids on another server', () => {
    useNotificationsStore.setState({ items: [notif('there', { server_id: 's2' })] });
    renderHook(() => useMarkShownNotificationsRead(JOB));
    expect(markManyRead).not.toHaveBeenCalled();
  });

  it('reads one arriving while the job is on screen', () => {
    useNotificationsStore.setState({ items: [] });
    renderHook(() => useMarkShownNotificationsRead(JOB));
    act(() => useNotificationsStore.setState({ items: [notif('late')] }));
    expect(markManyRead).toHaveBeenCalledTimes(1);
    expect(markManyRead).toHaveBeenCalledWith(['late']);
  });

  it('waits for the window to be back: a page behind another reads nothing', () => {
    focused = false;
    useNotificationsStore.setState({ items: [notif('a')] });
    renderHook(() => useMarkShownNotificationsRead(JOB));
    expect(markManyRead).not.toHaveBeenCalled();
    focused = true;
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(markManyRead).toHaveBeenCalledTimes(1);
    expect(markManyRead).toHaveBeenCalledWith(['a']);
  });

  it('does not ask again when a refused request leaves them unread', () => {
    useNotificationsStore.setState({ items: [notif('a')] });
    renderHook(() => useMarkShownNotificationsRead(JOB));
    act(() => useNotificationsStore.setState({ items: [notif('a')] }));
    expect(markManyRead).toHaveBeenCalledTimes(1);
  });
});

describe('isNotificationShown', () => {
  it('a job needs the Jobs tool on it, not just left selected behind another tool', () => {
    expect(isNotificationShown(notif('a'), JOB)).toBe(true);
    expect(isNotificationShown(notif('a'), { ...JOB, tool: 'deploy' })).toBe(false);
  });

  it.each([
    ['deploy_succeeded', 'deploy'],
    ['deploy_failed', 'deploy'],
    ['marketing_post_scheduled', 'marketing'],
    ['support_agent_down', 'users'],
  ] as const)('%s is read on its project’s %s tool, even with a job selected', (event_type, tool) => {
    const n = notif('a', { event_type, job_id: 'j1' });
    expect(isNotificationShown(n, { projectId: 'p1', tool })).toBe(true);
    expect(isNotificationShown(n, { projectId: 'p2', tool })).toBe(false);
    expect(isNotificationShown(n, JOB)).toBe(false);
  });

  it('a mention is read when the dock shows its room', () => {
    const n = notif('a', { event_type: 'chat_mention', channel_id: 'c1', job_id: null });
    expect(isNotificationShown(n, { dockChannelId: 'c1' })).toBe(true);
    expect(isNotificationShown(n, { dockChannelId: 'c2' })).toBe(false);
  });
});
