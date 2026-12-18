import { describe, it, expect, vi } from 'vitest';
import type { ChatChannelMessage } from '@runhq/server-protocol';
import { ChatMentionNotifier } from './ChatMentionNotifier.js';

function msg(content: string, userId = 'author'): ChatChannelMessage {
  return { id: 'm1', channelId: 'ch1', userId, userName: 'Ada', content, createdAt: new Date().toISOString() };
}

const channel = { id: 'ch1', name: 'general', projectId: 'p1' };

function make(overrides: Partial<ConstructorParameters<typeof ChatMentionNotifier>[0]> = {}) {
  const send = vi.fn(async () => {});
  const notifier = new ChatMentionNotifier({
    send,
    canViewChannel: () => true,
    projectName: (id) => (id === 'p1' ? 'Widget' : null),
    ...overrides,
  });
  return { notifier, send };
}

describe('ChatMentionNotifier.recipientsFor', () => {
  it('returns every mentioned user except the author', () => {
    const { notifier } = make();
    expect(notifier.recipientsFor(msg('<@u1> <@author> <@u2>'))).toEqual(['u1', 'u2']);
  });

  it('drops users who cannot view the room (private channels never leak)', () => {
    const { notifier } = make({ canViewChannel: (userId) => userId === 'u1' });
    expect(notifier.recipientsFor(msg('<@u1> <@outsider>'))).toEqual(['u1']);
  });

  it('is empty for messages without mentions', () => {
    const { notifier } = make();
    expect(notifier.recipientsFor(msg('hello @everyone'))).toEqual([]);
  });
});

describe('ChatMentionNotifier.onMessage', () => {
  it('sends one notification per recipient with the room deep link and project name', () => {
    const { notifier, send } = make();
    notifier.onMessage(channel, msg('ping <@u1> and <@u2>'));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith({
      userId: 'u1',
      title: 'Ada mentioned you in #general',
      projectId: 'p1',
      projectName: 'Widget',
      channelId: 'ch1',
    });
  });

  it('sends nothing when nobody is mentioned', () => {
    const { notifier, send } = make();
    notifier.onMessage(channel, msg('no mentions here'));
    expect(send).not.toHaveBeenCalled();
  });

  it('tolerates a room without a project', () => {
    const { notifier, send } = make();
    notifier.onMessage({ id: 'ch1', name: 'general', projectId: null }, msg('<@u1>'));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ projectId: '', projectName: '' }));
  });

  it('swallows and logs a failing send instead of throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { notifier } = make({ send: vi.fn(async () => { throw new Error('BE down'); }) });
    expect(() => notifier.onMessage(channel, msg('<@u1>'))).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenCalledWith(
      '[ChatMentionNotifier] notification send failed',
      { userId: 'u1', channelId: 'ch1' },
      expect.any(Error),
    );
    warn.mockRestore();
  });
});
