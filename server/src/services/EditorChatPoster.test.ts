import { describe, it, expect, vi } from 'vitest';
import { EditorChatPoster } from './EditorChatPoster.js';

describe('EditorChatPoster', () => {
  it('postToChannel writes a message and emits chat:message', () => {
    const writeMessage = vi.fn().mockReturnValue({ id: 'm1', channelId: 'c1', content: 'hi', userId: '__system__', createdAt: new Date() });
    const emit = vi.fn();
    const poster = new EditorChatPoster({
      channelId: 'c1',
      writeAssistantMessage: writeMessage,
      eventBus: { emit } as any,
    });
    const ok = poster.postToChannel({ channelId: 'c1', message: 'hi' });
    expect(ok).toBe(true);
    expect(writeMessage).toHaveBeenCalledWith({ channelId: 'c1', content: 'hi' });
    expect(emit).toHaveBeenCalledWith('chat:message', 'c1', expect.any(Object));
  });

  it('postToChannel returns false for a mismatched channel id', () => {
    const poster = new EditorChatPoster({
      channelId: 'c1',
      writeAssistantMessage: vi.fn(),
      eventBus: { emit: vi.fn() } as any,
    });
    expect(poster.postToChannel({ channelId: 'wrong', message: 'hi' })).toBe(false);
  });

  it('post (job-variant) returns false (no-op for editor poster)', () => {
    const poster = new EditorChatPoster({
      channelId: 'c1',
      writeAssistantMessage: vi.fn(),
      eventBus: { emit: vi.fn() } as any,
    });
    expect(poster.post({ jobId: 'j1', agentId: 'a1', message: 'x' })).toBe(false);
  });
});
