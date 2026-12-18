// @vitest-environment jsdom
/**
 * A `chat_mention` notification is about a ROOM: clicking it opens the chat
 * dock on the room (same server) and navigates to the room's deep link, which
 * the routing layer resolves to the project's remembered tool + the dock.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { useChannelStore, useChatDockStore, useConnectionStore } from '@runhq/ui';
import { openNotificationTarget } from './openNotificationTarget';

beforeEach(() => {
  useChatDockStore.getState().clearAll();
  useConnectionStore.setState({ serverId: 's1' } as any);
  useChannelStore.setState({ channels: new Map([['c1', { id: 'c1', projectId: 'p1', type: 'chat', name: 'general' } as any]]) } as any);
});

describe('openNotificationTarget — chat_mention', () => {
  it('opens the dock on the room and navigates to its deep link on the same server', () => {
    const paths: string[] = [];
    openNotificationTarget(
      { server_id: 's1', channel_id: 'c1', job_id: null, project_id: 'p1', event_type: 'chat_mention' },
      (p) => paths.push(p),
    );
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c1' } });
    expect(paths).toEqual(['/server/s1/project/p1/chat/c1']);
  });

  it('resolves the project from the channel store when the notification has none', () => {
    const paths: string[] = [];
    openNotificationTarget(
      { server_id: 's1', channel_id: 'c1', job_id: null, project_id: '', event_type: 'chat_mention' },
      (p) => paths.push(p),
    );
    expect(paths).toEqual(['/server/s1/project/p1/chat/c1']);
  });

  it('on another server only navigates — that server\'s shell opens the dock from the URL', () => {
    const paths: string[] = [];
    openNotificationTarget(
      { server_id: 's2', channel_id: 'c7', job_id: null, project_id: 'p7', event_type: 'chat_mention' },
      (p) => paths.push(p),
    );
    expect(useChatDockStore.getState().open).toBe(false);
    expect(paths).toEqual(['/server/s2/project/p7/chat/c7']);
  });
});
