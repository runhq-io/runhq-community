import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { chatChannels } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { BroadcastingChannelService } from './BroadcastingChannelService.js';

/**
 * The broadcasting decorator is what makes operator messages stream live:
 * every conversation write must notify the sink (which production bridges
 * onto `agent:message` / `agent:message_updated`). These tests pin the two
 * invariants the WS bridge relies on — a post notifies with the persisted
 * message (real id), and an in-place metadata patch notifies with the
 * resolved channel id and the *merged* message.
 */
describe('BroadcastingChannelService', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });
  afterEach(() => closeDb());

  function seedChannel(): string {
    const db = getDb();
    const channelId = ids.chatChannel();
    db.insert(chatChannels)
      .values({ id: channelId, serverId: 'srv_test', type: 'chat', name: 'C', createdAt: new Date() })
      .run();
    return channelId;
  }

  it('broadcasts the persisted message (with real id) when a message is posted', () => {
    const onMessagePosted = vi.fn();
    const onMessageUpdated = vi.fn();
    const svc = new BroadcastingChannelService(getDb(), undefined, { onMessagePosted, onMessageUpdated });
    const channelId = seedChannel();

    const msg = svc.addConversationMessage(channelId, 'assistant', '', { toolName: 'graph_inspect' });

    expect(onMessagePosted).toHaveBeenCalledTimes(1);
    const [postedChannelId, postedMsg] = onMessagePosted.mock.calls[0]!;
    expect(postedChannelId).toBe(channelId);
    expect(postedMsg.id).toBe(msg.id);
    expect(postedMsg.seq).toBe(msg.seq);
    expect((postedMsg.metadata as { toolName?: string }).toolName).toBe('graph_inspect');
    expect(onMessageUpdated).not.toHaveBeenCalled();
  });

  it('broadcasts the merged message on an in-place metadata patch, resolving the channel id', () => {
    const onMessagePosted = vi.fn();
    const onMessageUpdated = vi.fn();
    const svc = new BroadcastingChannelService(getDb(), undefined, { onMessagePosted, onMessageUpdated });
    const channelId = seedChannel();
    const msg = svc.addConversationMessage(channelId, 'assistant', '', {
      operatorTool: { turnId: 't1', toolUseId: 'tu1', status: 'running' },
      toolName: 'graph_inspect',
    });

    const ok = svc.updateMessageMetadata(msg.id, {
      operatorTool: { turnId: 't1', toolUseId: 'tu1', status: 'ok' },
      toolResult: { success: true, summary: 'done' },
    });

    expect(ok).toBe(true);
    expect(onMessageUpdated).toHaveBeenCalledTimes(1);
    const [updatedChannelId, updatedMsg] = onMessageUpdated.mock.calls[0]!;
    expect(updatedChannelId).toBe(channelId);
    expect(updatedMsg.id).toBe(msg.id);
    // Merge semantics: prior keys (toolName) preserved, status flipped, result added.
    const md = updatedMsg.metadata as {
      toolName?: string;
      operatorTool?: { status?: string };
      toolResult?: { success?: boolean };
    };
    expect(md.toolName).toBe('graph_inspect');
    expect(md.operatorTool?.status).toBe('ok');
    expect(md.toolResult?.success).toBe(true);
  });

  it('does not broadcast an update when the message id is unknown', () => {
    const onMessageUpdated = vi.fn();
    const svc = new BroadcastingChannelService(getDb(), undefined, {
      onMessagePosted: vi.fn(),
      onMessageUpdated,
    });
    expect(svc.updateMessageMetadata('msg_nonexistent', { x: 1 })).toBe(false);
    expect(onMessageUpdated).not.toHaveBeenCalled();
  });
});
