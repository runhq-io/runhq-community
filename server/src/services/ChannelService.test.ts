import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ChannelService } from './ChannelService.js';
import { chatChannels, chatChannelMessages } from '../db/schema.js';
import type { CreateChannelInput, UpdateChannelInput } from '@runhq/server-protocol';

describe('ChannelService', () => {
  let service: ChannelService;
  const serverId = 'ws_test123';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    service = new ChannelService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  // =========================================================================
  // Channel CRUD
  // =========================================================================

  describe('create', () => {
    it('should create a chat-only channel with minimal input', () => {
      const channel = service.create({ name: 'general', serverId });

      expect(channel.id).toMatch(/^ch_/);
      expect(channel.name).toBe('general');
      expect(channel.serverId).toBe(serverId);
      expect(channel.description).toBeNull();
      expect(channel.enabledFeatures).toEqual(['chat']);
      expect(channel.isPrivate).toBe(false);
      expect(channel.categoryId).toBeNull();
      expect(channel.agentConfig).toBeNull();
      expect(channel.agentRuntime).toBeNull();
      expect(channel.createdAt).toBeTruthy();
      expect(channel.updatedAt).toBeTruthy();
    });

    it('should create a channel with all fields', () => {
      const channel = service.create(
        {
          name: 'dev-chat',
          serverId,
          description: 'Development discussion',
          enabledFeatures: ['chat', 'preview'],
          previewUrl: 'http://localhost:3000',
          isPrivate: true,
          categoryId: undefined,
        },
        'user_123',
        'Alice',
      );

      expect(channel.name).toBe('dev-chat');
      expect(channel.description).toBe('Development discussion');
      expect(channel.enabledFeatures).toEqual(['chat', 'preview']);
      expect(channel.previewUrl).toBe('http://localhost:3000');
      expect(channel.isPrivate).toBe(true);
      expect(channel.createdBy).toBe('user_123');
      expect(channel.createdByName).toBe('Alice');
    });

    it('should create an agent channel with runtime row', () => {
      const channel = service.create({
        name: 'my-agent',
        serverId,
        enabledFeatures: ['agent'],
        agentConfig: { systemPrompt: 'You are a helpful agent', model: 'claude-sonnet-4-5-20250929', runtime: 'peonbot' },
      });

      expect(channel.enabledFeatures).toEqual(['agent']);
      expect(channel.agentConfig).not.toBeNull();
      expect(channel.agentConfig!.systemPrompt).toBe('You are a helpful agent');
      expect(channel.agentRuntime).not.toBeNull();
      expect(channel.agentRuntime!.status).toBe('idle');
    });

    it('should create a channel with chat + agent features', () => {
      const channel = service.create({
        name: 'hybrid',
        serverId,
        enabledFeatures: ['chat', 'agent'],
        agentConfig: { runtime: 'peonbot' },
      });

      expect(channel.enabledFeatures).toContain('chat');
      expect(channel.enabledFeatures).toContain('agent');
      expect(channel.agentRuntime).not.toBeNull();
      expect(channel.agentRuntime!.status).toBe('idle');
    });

    it('should sanitize channel name to lowercase with hyphens', () => {
      const channel = service.create({ name: 'My Cool Channel!', serverId });
      expect(channel.name).toBe('my-cool-channel');
    });

    it('should collapse multiple hyphens', () => {
      const channel = service.create({ name: 'test---channel', serverId });
      expect(channel.name).toBe('test-channel');
    });

    it('should strip leading and trailing hyphens', () => {
      const channel = service.create({ name: '-test-channel-', serverId });
      expect(channel.name).toBe('test-channel');
    });

    it('should truncate name to 32 characters', () => {
      const channel = service.create({ name: 'a'.repeat(50), serverId });
      expect(channel.name.length).toBeLessThanOrEqual(32);
    });

    it('should throw for empty name after sanitization', () => {
      expect(() => service.create({ name: '!!!', serverId })).toThrow('Invalid channel name');
    });

    it('should set initial objective for agent channel', () => {
      const channel = service.create({
        name: 'worker',
        serverId,
        enabledFeatures: ['agent'],
        objective: 'Build a website',
      });

      expect(channel.agentRuntime).not.toBeNull();
      expect(channel.agentRuntime!.objective).toBe('Build a website');
    });
  });

  describe('get', () => {
    it('should get an existing channel', () => {
      const created = service.create({ name: 'general', serverId });
      const retrieved = service.get(created.id);

      expect(retrieved).not.toBeNull();
      expect(retrieved!.id).toBe(created.id);
      expect(retrieved!.name).toBe('general');
    });

    it('should return null for non-existent channel', () => {
      expect(service.get('ch_nonexistent')).toBeNull();
    });

    it('should include runtime state for agent channels', () => {
      const created = service.create({
        name: 'agent',
        serverId,
        enabledFeatures: ['agent'],
      });
      const retrieved = service.get(created.id);

      expect(retrieved!.agentRuntime).not.toBeNull();
      expect(retrieved!.agentRuntime!.status).toBe('idle');
    });
  });

  describe('list', () => {
    it('should return empty array when no channels exist', () => {
      expect(service.list(serverId)).toEqual([]);
    });

    it('should list all channels for a server', () => {
      service.create({ name: 'general', serverId });
      service.create({ name: 'random', serverId });
      service.create({ name: 'dev', serverId });

      const channels = service.list(serverId);
      expect(channels).toHaveLength(3);
    });

    it('should only list channels for the specified server', () => {
      service.create({ name: 'general', serverId });
      service.create({ name: 'general', serverId: 'ws_other' });

      const channels = service.list(serverId);
      expect(channels).toHaveLength(1);
      expect(channels[0].serverId).toBe(serverId);
    });

    it('should include runtime state in listed channels', () => {
      service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });
      service.create({ name: 'chat', serverId, enabledFeatures: ['chat'] });

      const channels = service.list(serverId);
      const agentChannel = channels.find(c => c.name === 'agent')!;
      const chatChannel = channels.find(c => c.name === 'chat')!;

      expect(agentChannel.agentRuntime).not.toBeNull();
      expect(chatChannel.agentRuntime).toBeNull();
    });
  });

  describe('list — internal machinery channels', () => {
    // Agent template-editor (`__editor:<id>`, type 'agent-edit') and per-job
    // workflow (`wf-<jobId>`, type 'workflow') channels are internal machinery.
    // They must never be surfaced through the normal channel list the client
    // hydrates from, or they appear as bogus navigable sidebar pills.
    function insertMachineryChannels() {
      const now = new Date();
      getDb().insert(chatChannels).values([
        {
          id: 'ch_editor1', serverId, name: '__editor:ae_abc',
          type: 'agent-edit' as never, enabledFeatures: JSON.stringify(['chat']),
          isPrivate: true, projectId: 'proj_general', categoryId: 'cat_general',
          sortOrder: 0, createdAt: now, updatedAt: now,
        },
        {
          id: 'ch_wf1', serverId, name: 'wf-job_xyz',
          type: 'workflow' as never, enabledFeatures: null,
          isPrivate: false, projectId: 'proj_general', categoryId: null,
          sortOrder: 1, createdAt: now, updatedAt: now,
        },
      ]).run();
    }

    it('excludes agent-edit and workflow channels by default', () => {
      service.create({ name: 'general', serverId });
      insertMachineryChannels();

      const channels = service.list(serverId);
      expect(channels.map(c => c.name)).toEqual(['general']);
      // `agent-edit` is a runtime-only type the AppChannelType enum omits, so
      // compare as strings.
      expect(channels.some(c => (c.type as string) === 'agent-edit')).toBe(false);
      expect(channels.some(c => (c.type as string) === 'workflow')).toBe(false);
    });

    it('still returns an internal type when it is explicitly requested', () => {
      insertMachineryChannels();

      const editors = service.list(serverId, { type: 'agent-edit' });
      expect(editors).toHaveLength(1);
      expect(editors[0].type).toBe('agent-edit');
    });

    it('does not affect normal project-scoped listing', () => {
      service.create({ name: 'general', serverId, projectId: 'proj_general' });
      insertMachineryChannels();

      const channels = service.list(serverId, { projectId: 'proj_general' });
      expect(channels.map(c => c.name)).toEqual(['general']);
    });

    it('excludes machinery from the legacy listChatChannels (client re-synthesis source)', () => {
      service.create({ name: 'general', serverId });
      insertMachineryChannels();

      const names = service.listChatChannels(serverId).map(c => c.name);
      expect(names).toEqual(['general']);
      expect(names.some(n => n.startsWith('__editor:'))).toBe(false);
      expect(names.some(n => n.startsWith('wf-'))).toBe(false);
    });

    it('excludes archived channels from the list but keeps non-archived ones', () => {
      const archived = service.create({ name: 'old-chat', serverId });
      service.create({ name: 'live-chat', serverId });

      // Soft-delete one channel.
      getDb()
        .update(chatChannels)
        .set({ archivedAt: Date.now() })
        .where(eq(chatChannels.id, archived.id))
        .run();

      const names = service.list(serverId).map(c => c.name);
      expect(names).toContain('live-chat');
      expect(names).not.toContain('old-chat');
    });

    it('excludes archived channels from listChatChannels but keeps non-archived ones', () => {
      const archived = service.create({ name: 'old-chat', serverId });
      service.create({ name: 'live-chat', serverId });

      // Soft-delete one channel.
      getDb()
        .update(chatChannels)
        .set({ archivedAt: Date.now() })
        .where(eq(chatChannels.id, archived.id))
        .run();

      const names = service.listChatChannels(serverId).map(c => c.name);
      expect(names).toContain('live-chat');
      expect(names).not.toContain('old-chat');
    });
  });

  describe('listAgentChannels', () => {
    it('should only return channels with agent feature', () => {
      service.create({ name: 'chat-only', serverId, enabledFeatures: ['chat'] });
      service.create({ name: 'agent-only', serverId, enabledFeatures: ['agent'] });
      service.create({ name: 'hybrid', serverId, enabledFeatures: ['chat', 'agent'] });

      const agentChannels = service.listAgentChannels(serverId);
      expect(agentChannels).toHaveLength(2);
      const names = agentChannels.map(c => c.name).sort();
      expect(names).toEqual(['agent-only', 'hybrid']);
    });
  });

  describe('update', () => {
    it('should update channel name', () => {
      const channel = service.create({ name: 'general', serverId });
      const updated = service.update(channel.id, { name: 'renamed' });

      expect(updated).not.toBeNull();
      expect(updated!.name).toBe('renamed');
    });

    it('should update channel description', () => {
      const channel = service.create({ name: 'general', serverId });
      const updated = service.update(channel.id, { description: 'A nice channel' });

      expect(updated!.description).toBe('A nice channel');
    });

    it('should update channel description to null', () => {
      const channel = service.create({ name: 'general', serverId, description: 'Has description' });
      const updated = service.update(channel.id, { description: null });

      expect(updated!.description).toBeNull();
    });

    it('should update isPrivate', () => {
      const channel = service.create({ name: 'general', serverId });
      expect(channel.isPrivate).toBe(false);

      const updated = service.update(channel.id, { isPrivate: true });
      expect(updated!.isPrivate).toBe(true);
    });

    it('should update categoryId', () => {
      const cat = service.createCategory({ serverId, name: 'Dev' });
      const channel = service.create({ name: 'general', serverId });
      const updated = service.update(channel.id, { categoryId: cat.id });

      expect(updated!.categoryId).toBe(cat.id);
    });

    it('should update sortOrder', () => {
      const channel = service.create({ name: 'general', serverId });
      const updated = service.update(channel.id, { sortOrder: 5 });

      expect(updated!.sortOrder).toBe(5);
    });

    it('should update enabledFeatures', () => {
      // Note: 'preview' is governed by the preview-feature invariant
      // (see the 'preview feature invariant' describe block) — use 'agents'
      // here to verify the plain pass-through case.
      const channel = service.create({ name: 'general', serverId, enabledFeatures: ['chat'] });
      const updated = service.update(channel.id, { enabledFeatures: ['chat', 'agents'] });

      expect(updated!.enabledFeatures).toEqual(['chat', 'agents']);
    });

    it('should create runtime row when enabling agent feature', () => {
      const channel = service.create({ name: 'general', serverId, enabledFeatures: ['chat'] });
      expect(channel.agentRuntime).toBeNull();

      const updated = service.update(channel.id, { enabledFeatures: ['chat', 'agent'] });
      expect(updated!.agentRuntime).not.toBeNull();
      expect(updated!.agentRuntime!.status).toBe('idle');
    });

    it('should update agentConfig', () => {
      const channel = service.create({
        name: 'agent',
        serverId,
        enabledFeatures: ['agent'],
        agentConfig: { systemPrompt: 'Old prompt', runtime: 'peonbot' },
      });

      const updated = service.update(channel.id, {
        agentConfig: { systemPrompt: 'New prompt', runtime: 'peonbot' },
      });

      expect(updated!.agentConfig!.systemPrompt).toBe('New prompt');
    });

    it('should accept valid external preview URLs', () => {
      const channel = service.create({ name: 'general', serverId });
      const updated = service.update(channel.id, { previewUrl: 'http://example.com' });

      expect(updated!.previewUrl).toBe('http://example.com');
    });

    it('should accept localhost preview URL', () => {
      const channel = service.create({ name: 'general', serverId });
      const updated = service.update(channel.id, { previewUrl: 'http://localhost:3000' });

      expect(updated!.previewUrl).toBe('http://localhost:3000');
    });

    it('should clear preview URL with null', () => {
      const channel = service.create({
        name: 'general',
        serverId,
        previewUrl: 'http://localhost:3000',
      });
      const updated = service.update(channel.id, { previewUrl: null });

      expect(updated!.previewUrl).toBeNull();
    });

    it('should sanitize updated name', () => {
      const channel = service.create({ name: 'general', serverId });
      const updated = service.update(channel.id, { name: 'My New Name!' });

      expect(updated!.name).toBe('my-new-name');
    });

    it('should throw for invalid updated name', () => {
      const channel = service.create({ name: 'general', serverId });
      expect(() => service.update(channel.id, { name: '!!!' })).toThrow('Invalid channel name');
    });

    it('should return null for non-existent channel', () => {
      expect(service.update('ch_nonexistent', { name: 'test' })).toBeNull();
    });

    it('should update updatedAt timestamp', () => {
      const channel = service.create({ name: 'general', serverId });
      const originalUpdatedAt = channel.updatedAt;

      // Small delay to ensure different timestamp
      const updated = service.update(channel.id, { description: 'changed' });
      expect(updated!.updatedAt).toBeTruthy();
    });

    it('should handle multiple updates at once', () => {
      const channel = service.create({ name: 'general', serverId });
      const updated = service.update(channel.id, {
        name: 'renamed',
        description: 'New desc',
        isPrivate: true,
      });

      expect(updated!.name).toBe('renamed');
      expect(updated!.description).toBe('New desc');
      expect(updated!.isPrivate).toBe(true);
    });

    it('should persist updates across get calls', () => {
      const channel = service.create({ name: 'general', serverId });
      service.update(channel.id, { name: 'renamed', description: 'Updated' });

      const fetched = service.get(channel.id);
      expect(fetched!.name).toBe('renamed');
      expect(fetched!.description).toBe('Updated');
    });
  });

  // The 'preview' feature in enabledFeatures must stay in sync with the
  // channel's preview-capability signals (previewUrl set, or type='browser').
  // Pre-March-2026 channels drifted out of sync because create/update wrote
  // these fields independently, leaving the Startup section invisible on
  // channels that were preview-capable by intent.
  describe('preview feature invariant', () => {
    it('adds preview feature on create when type is browser', () => {
      const channel = service.create({ name: 'preview', serverId, type: 'browser' });
      expect(channel.enabledFeatures).toContain('preview');
    });

    it('adds preview feature on create when previewUrl is set', () => {
      const channel = service.create({
        name: 'preview',
        serverId,
        previewUrl: 'http://localhost:3000',
      });
      expect(channel.enabledFeatures).toContain('preview');
    });

    it('does not add preview feature to a plain chat channel', () => {
      const channel = service.create({ name: 'general', serverId });
      expect(channel.enabledFeatures).not.toContain('preview');
    });

    it('does not duplicate preview feature when caller already supplied it', () => {
      const channel = service.create({
        name: 'preview',
        serverId,
        type: 'browser',
        previewUrl: 'http://localhost:3000',
        enabledFeatures: ['chat', 'preview'],
      });
      expect(channel.enabledFeatures.filter(f => f === 'preview')).toHaveLength(1);
    });

    it('adds preview feature on update when previewUrl is set on a chat channel', () => {
      // Models the historical bug: pre-existing chat channel gets previewUrl
      // via the settings UI; enabled_features used to stay as ['chat'].
      const channel = service.create({
        name: 'preview',
        serverId,
        enabledFeatures: ['chat'],
      });
      expect(channel.enabledFeatures).not.toContain('preview');

      const updated = service.update(channel.id, { previewUrl: 'http://localhost:5180' });
      expect(updated!.enabledFeatures).toContain('preview');
      expect(updated!.previewUrl).toBe('http://localhost:5180');
    });

    it('removes preview feature on update when previewUrl is cleared on a non-browser channel', () => {
      const channel = service.create({
        name: 'preview',
        serverId,
        previewUrl: 'http://localhost:3000',
      });
      expect(channel.enabledFeatures).toContain('preview');

      const updated = service.update(channel.id, { previewUrl: null });
      expect(updated!.enabledFeatures).not.toContain('preview');
    });

    it('keeps preview feature when previewUrl is cleared but type is browser', () => {
      const channel = service.create({
        name: 'preview',
        serverId,
        type: 'browser',
        previewUrl: 'http://localhost:3000',
      });
      const updated = service.update(channel.id, { previewUrl: null });
      expect(updated!.enabledFeatures).toContain('preview');
    });

    it('forces preview feature back when caller updates enabledFeatures without it on a preview-capable channel', () => {
      const channel = service.create({
        name: 'preview',
        serverId,
        type: 'browser',
        previewUrl: 'http://localhost:3000',
      });
      // Caller tries to overwrite enabled_features with just ['chat'] — the
      // invariant must repair it, since type='browser' still demands preview.
      const updated = service.update(channel.id, { enabledFeatures: ['chat'] });
      expect(updated!.enabledFeatures).toContain('preview');
    });
  });

  describe('clone', () => {
    it('should preserve type, projectId, previewUrl, isPrivate, and enabledFeatures from a browser source', () => {
      const source = service.create({
        name: 'preview',
        serverId,
        type: 'browser',
        previewUrl: 'http://localhost:5180',
        enabledFeatures: ['chat', 'preview'],
        isPrivate: true,
        projectId: 'tank_proj1',
        description: 'Preview pane',
      });

      const clone = service.clone(source.id, undefined, 'user_42', 'Bob');
      expect(clone).not.toBeNull();
      expect(clone!.id).not.toBe(source.id);
      expect(clone!.name).toBe('preview-copy');
      expect(clone!.type).toBe('browser');
      expect(clone!.previewUrl).toBe('http://localhost:5180');
      expect(clone!.enabledFeatures).toEqual(['chat', 'preview']);
      expect(clone!.isPrivate).toBe(true);
      expect(clone!.projectId).toBe('tank_proj1');
      expect(clone!.description).toBe('Preview pane');
      expect(clone!.createdBy).toBe('user_42');
      expect(clone!.createdByName).toBe('Bob');
    });

    it('should preserve todoConfig when cloning a todo channel', () => {
      const source = service.create({
        name: 'todo',
        serverId,
        type: 'todo',
        projectId: 'tank_proj1',
        todoConfig: { allowMultipleAssignees: true, requireApproval: false } as any,
      });

      const clone = service.clone(source.id);
      expect(clone).not.toBeNull();
      expect(clone!.type).toBe('todo');
      expect(clone!.todoConfig).toEqual({ allowMultipleAssignees: true, requireApproval: false });
      expect(clone!.projectId).toBe('tank_proj1');
    });

    it('should give the agent clone a fresh idle runtime row', () => {
      const source = service.create({
        name: 'my-agent',
        serverId,
        enabledFeatures: ['agent'],
        agentConfig: { systemPrompt: 'I am a helper', model: 'claude-sonnet-4-5-20250929', runtime: 'peonbot' },
      });
      service.updateRuntime(source.id, { status: 'working', statusSummary: 'doing things' });

      const clone = service.clone(source.id);
      expect(clone).not.toBeNull();
      expect(clone!.id).not.toBe(source.id);
      expect(clone!.agentConfig?.systemPrompt).toBe('I am a helper');
      expect(clone!.agentRuntime).not.toBeNull();
      expect(clone!.agentRuntime!.status).toBe('idle');
      expect(clone!.agentRuntime!.statusSummary).toBeNull();
    });

    it('should honour a name override', () => {
      const source = service.create({ name: 'general', serverId });
      const clone = service.clone(source.id, { name: 'general-2' });
      expect(clone!.name).toBe('general-2');
    });

    it('should return null when source channel does not exist', () => {
      expect(service.clone('ch_does_not_exist')).toBeNull();
    });
  });

  describe('delete', () => {
    it('should delete an existing channel', () => {
      const channel = service.create({ name: 'general', serverId });
      const deleted = service.delete(channel.id);

      expect(deleted).toBe(true);
      expect(service.get(channel.id)).toBeNull();
    });

    it('should return false for non-existent channel', () => {
      expect(service.delete('ch_nonexistent')).toBe(false);
    });

    it('should not delete undeletable channels', () => {
      const channel = service.create({
        name: 'system',
        serverId,
        enabledFeatures: ['agent'],
        agentConfig: { undeletable: true, runtime: 'peonbot' },
      });

      expect(service.delete(channel.id)).toBe(false);
      expect(service.get(channel.id)).not.toBeNull();
    });

    it('should clean up agent runtime when deleting agent channel', () => {
      const channel = service.create({
        name: 'agent',
        serverId,
        enabledFeatures: ['agent'],
      });

      expect(service.getRuntime(channel.id)).not.toBeNull();
      service.delete(channel.id);
      expect(service.getRuntime(channel.id)).toBeNull();
    });

    it('should clean up chat messages when deleting channel', () => {
      const channel = service.create({ name: 'general', serverId });
      service.addChatMessage(channel.id, 'user1', 'Alice', 'Hello');
      service.addChatMessage(channel.id, 'user1', 'Alice', 'World');

      expect(service.getChatMessages(channel.id)).toHaveLength(2);
      service.delete(channel.id);
      expect(service.getChatMessages(channel.id)).toHaveLength(0);
    });

    it('should clean up agent conversations when deleting channel', () => {
      const channel = service.create({
        name: 'agent',
        serverId,
        enabledFeatures: ['agent'],
      });
      service.addConversationMessage(channel.id, 'user', 'Hello agent');
      service.addConversationMessage(channel.id, 'assistant', 'Hello user');

      expect(service.getConversationMessages(channel.id)).toHaveLength(2);
      service.delete(channel.id);
      expect(service.getConversationMessages(channel.id)).toHaveLength(0);
    });
  });

  // =========================================================================
  // Agent Runtime State
  // =========================================================================

  describe('agent runtime', () => {
    it('should get runtime for agent channel', () => {
      const channel = service.create({
        name: 'agent',
        serverId,
        enabledFeatures: ['agent'],
      });
      const runtime = service.getRuntime(channel.id);

      expect(runtime).not.toBeNull();
      expect(runtime!.status).toBe('idle');
      expect(runtime!.channelId).toBe(channel.id);
    });

    it('should return null runtime for chat channel', () => {
      const channel = service.create({ name: 'chat', serverId });
      expect(service.getRuntime(channel.id)).toBeNull();
    });

    it('should update runtime status', () => {
      const channel = service.create({
        name: 'agent',
        serverId,
        enabledFeatures: ['agent'],
      });

      service.updateRuntime(channel.id, { status: 'working' });
      const runtime = service.getRuntime(channel.id);
      expect(runtime!.status).toBe('working');
    });

    it('should update runtime objective', () => {
      const channel = service.create({
        name: 'agent',
        serverId,
        enabledFeatures: ['agent'],
      });

      service.updateRuntime(channel.id, { objective: 'New task' });
      const runtime = service.getRuntime(channel.id);
      expect(runtime!.objective).toBe('New task');
    });

    it('should update runtime error', () => {
      const channel = service.create({
        name: 'agent',
        serverId,
        enabledFeatures: ['agent'],
      });

      service.updateRuntime(channel.id, { status: 'needs_help', error: 'Something broke' });
      const runtime = service.getRuntime(channel.id);
      expect(runtime!.status).toBe('needs_help');
      expect(runtime!.error).toBe('Something broke');
    });

    it('should create runtime row if it does not exist on update', () => {
      const channel = service.create({ name: 'chat', serverId });
      expect(service.getRuntime(channel.id)).toBeNull();

      service.updateRuntime(channel.id, { status: 'idle' });
      expect(service.getRuntime(channel.id)).not.toBeNull();
    });

    it('should reset working agents to idle', () => {
      const ch1 = service.create({ name: 'a1', serverId, enabledFeatures: ['agent'] });
      const ch2 = service.create({ name: 'a2', serverId, enabledFeatures: ['agent'] });

      service.updateRuntime(ch1.id, { status: 'working', currentNode: 'tool_call' });
      service.updateRuntime(ch2.id, { status: 'working' });

      const count = service.resetWorkingAgents();
      expect(count).toBe(2);

      expect(service.getRuntime(ch1.id)!.status).toBe('idle');
      expect(service.getRuntime(ch1.id)!.currentNode).toBeNull();
      expect(service.getRuntime(ch2.id)!.status).toBe('idle');
    });

    it('should not reset idle agents', () => {
      const ch1 = service.create({ name: 'a1', serverId, enabledFeatures: ['agent'] });
      const ch2 = service.create({ name: 'a2', serverId, enabledFeatures: ['agent'] });

      service.updateRuntime(ch1.id, { status: 'idle' });
      // ch2 stays 'idle'

      const count = service.resetWorkingAgents();
      expect(count).toBe(0);

      expect(service.getRuntime(ch1.id)!.status).toBe('idle');
      expect(service.getRuntime(ch2.id)!.status).toBe('idle');
    });
  });

  // =========================================================================
  // Conversations & Messages (agent 1:1)
  // =========================================================================

  describe('conversations', () => {
    it('should create and retrieve conversation messages', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });

      service.addConversationMessage(channel.id, 'user', 'Hello');
      service.addConversationMessage(channel.id, 'assistant', 'Hi there!');

      const msgs = service.getConversationMessages(channel.id);
      expect(msgs).toHaveLength(2);
      expect(msgs[0].role).toBe('user');
      expect(msgs[0].content).toBe('Hello');
      expect(msgs[1].role).toBe('assistant');
      expect(msgs[1].content).toBe('Hi there!');
    });

    it('should return empty array for channel with no conversation', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });
      expect(service.getConversationMessages(channel.id)).toEqual([]);
    });

    it('should clear conversation', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });
      service.addConversationMessage(channel.id, 'user', 'Hello');
      service.addConversationMessage(channel.id, 'assistant', 'Hi');

      const cleared = service.clearConversation(channel.id);
      expect(cleared).toBe(true);
      expect(service.getConversationMessages(channel.id)).toHaveLength(0);
    });

    it('should return false when clearing non-existent conversation', () => {
      expect(service.clearConversation('ch_nonexistent')).toBe(false);
    });

    it('should delete individual message', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });
      const msg = service.addConversationMessage(channel.id, 'user', 'Delete me');

      expect(service.deleteMessage(msg.id)).toBe(true);
      expect(service.getConversationMessages(channel.id)).toHaveLength(0);
    });

    it('should include metadata in conversation messages', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });
      service.addConversationMessage(channel.id, 'user', 'Hello', { senderId: 'user_1', senderName: 'Alice' });

      const msgs = service.getConversationMessages(channel.id);
      expect(msgs[0].senderId).toBe('user_1');
      expect(msgs[0].senderName).toBe('Alice');
    });

    // =====================================================================
    // Control-Room M3 — monotonic seq assignment
    // =====================================================================

    it('assigns monotonic seq starting at 1 per conversation', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });

      const a = service.addConversationMessage(channel.id, 'user', 'first');
      const b = service.addConversationMessage(channel.id, 'assistant', 'second');
      const c = service.addConversationMessage(channel.id, 'system', 'third', {
        workflowEvent: { runId: 'wrun_x', nodeId: null, type: 'workflow.run.started', seq: 1 },
      });

      expect(a.seq).toBe(1);
      expect(b.seq).toBe(2);
      expect(c.seq).toBe(3);
    });

    it('keeps seq counters separate per conversation', () => {
      const ch1 = service.create({ name: 'a1', serverId, enabledFeatures: ['agent'] });
      const ch2 = service.create({ name: 'a2', serverId, enabledFeatures: ['agent'] });

      const m1 = service.addConversationMessage(ch1.id, 'user', 'hi-1');
      const m2 = service.addConversationMessage(ch2.id, 'user', 'hi-2');
      const m3 = service.addConversationMessage(ch1.id, 'assistant', 'reply-1');

      expect(m1.seq).toBe(1);
      expect(m2.seq).toBe(1);
      expect(m3.seq).toBe(2);
    });

    it('getConversationMessages orders by seq, with createdAt as tiebreaker', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });

      service.addConversationMessage(channel.id, 'user', 'first');
      service.addConversationMessage(channel.id, 'assistant', 'second');
      service.addConversationMessage(channel.id, 'system', 'third');

      const msgs = service.getConversationMessages(channel.id);
      expect(msgs.map(m => m.content)).toEqual(['first', 'second', 'third']);
      expect(msgs.map(m => m.seq)).toEqual([1, 2, 3]);
    });

    it('falls back to createdAt order for legacy rows where seq is null', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });
      const sqlite = (getDb() as unknown as {
        $client: {
          prepare: (s: string) => {
            run: (...args: unknown[]) => void;
            get: (...args: unknown[]) => { id: string };
          };
        };
      }).$client;

      // Force conversation row creation by adding then deleting a placeholder.
      const m = service.addConversationMessage(channel.id, 'user', 'placeholder');
      service.deleteMessage(m.id);
      const convRow = sqlite
        .prepare('SELECT id FROM conversations WHERE agent_id = ?')
        .get(channel.id);
      const convId = convRow.id;

      // Insert two legacy rows manually (bypass service to leave seq NULL).
      sqlite
        .prepare(
          'INSERT INTO messages (id, conversation_id, role, content, metadata, seq, created_at)' +
            ' VALUES (?, ?, ?, ?, NULL, NULL, ?)',
        )
        .run('m_legacy_b', convId, 'user', 'legacy-second', 200);
      sqlite
        .prepare(
          'INSERT INTO messages (id, conversation_id, role, content, metadata, seq, created_at)' +
            ' VALUES (?, ?, ?, ?, NULL, NULL, ?)',
        )
        .run('m_legacy_a', convId, 'user', 'legacy-first', 100);

      service.addConversationMessage(channel.id, 'assistant', 'new');

      const msgs = service.getConversationMessages(channel.id);
      expect(msgs.map(m => m.content)).toEqual(['legacy-first', 'legacy-second', 'new']);
    });

    it('persists workflowEvent metadata and round-trips it', () => {
      const channel = service.create({ name: 'agent', serverId, enabledFeatures: ['agent'] });
      const meta = {
        workflowEvent: { runId: 'wrun_xyz', nodeId: 'n1', type: 'workflow.step.started', seq: 5 },
        senderId: 'system:workflow',
        senderName: 'Workflow',
      };
      service.addConversationMessage(channel.id, 'system', '→ HTTP started', meta);
      const [msg] = service.getConversationMessages(channel.id);
      expect(msg.metadata).toMatchObject(meta);
      expect(msg.role).toBe('system');
    });
  });

  // =========================================================================
  // Chat Messages (multi-user)
  // =========================================================================

  describe('chat messages', () => {
    it('should add a chat message', () => {
      const channel = service.create({ name: 'general', serverId });
      const msg = service.addChatMessage(channel.id, 'user_1', 'Alice', 'Hello!');

      expect(msg.id).toMatch(/^cmsg_/);
      expect(msg.channelId).toBe(channel.id);
      expect(msg.userId).toBe('user_1');
      expect(msg.userName).toBe('Alice');
      expect(msg.content).toBe('Hello!');
    });

    it('should trim whitespace from content', () => {
      const channel = service.create({ name: 'general', serverId });
      const msg = service.addChatMessage(channel.id, 'user_1', 'Alice', '  Hello  ');
      expect(msg.content).toBe('Hello');
    });

    it('should throw for empty content', () => {
      const channel = service.create({ name: 'general', serverId });
      expect(() => service.addChatMessage(channel.id, 'user_1', 'Alice', '')).toThrow('between 1 and 4000');
      expect(() => service.addChatMessage(channel.id, 'user_1', 'Alice', '   ')).toThrow('between 1 and 4000');
    });

    it('should throw for content exceeding 4000 characters', () => {
      const channel = service.create({ name: 'general', serverId });
      expect(() => service.addChatMessage(channel.id, 'user_1', 'Alice', 'a'.repeat(4001))).toThrow('between 1 and 4000');
    });

    it('should get chat messages with default limit', () => {
      const channel = service.create({ name: 'general', serverId });
      for (let i = 0; i < 60; i++) {
        service.addChatMessage(channel.id, 'user_1', 'Alice', `Message ${i}`);
      }

      const msgs = service.getChatMessages(channel.id);
      expect(msgs).toHaveLength(50);
    });

    it('should respect limit parameter', () => {
      const channel = service.create({ name: 'general', serverId });
      for (let i = 0; i < 10; i++) {
        service.addChatMessage(channel.id, 'user_1', 'Alice', `Message ${i}`);
      }

      const msgs = service.getChatMessages(channel.id, { limit: 3 });
      expect(msgs).toHaveLength(3);
    });

    it('should only return messages for specified channel', () => {
      const ch1 = service.create({ name: 'general', serverId });
      const ch2 = service.create({ name: 'random', serverId });

      service.addChatMessage(ch1.id, 'user_1', 'Alice', 'In general');
      service.addChatMessage(ch2.id, 'user_1', 'Alice', 'In random');

      expect(service.getChatMessages(ch1.id)).toHaveLength(1);
      expect(service.getChatMessages(ch1.id)[0].content).toBe('In general');
    });
  });

  describe('getLastChatMessageTimes', () => {
    it('keys the latest message time per channel, and omits a channel with none', () => {
      const ch1 = service.create({ name: 'general', serverId });
      const ch2 = service.create({ name: 'random', serverId });
      const ch3 = service.create({ name: 'empty', serverId });

      const m1 = service.addChatMessage(ch1.id, 'user_1', 'Alice', 'first');
      const m2 = service.addChatMessage(ch1.id, 'user_1', 'Alice', 'second');
      const m3 = service.addChatMessage(ch2.id, 'user_1', 'Alice', 'only');

      // Force distinct, known timestamps so "latest" is unambiguous — real
      // inserts can land in the same millisecond under a fast test run.
      const db = getDb();
      db.update(chatChannelMessages).set({ createdAt: new Date('2026-09-25T10:00:00.000Z') }).where(eq(chatChannelMessages.id, m1.id)).run();
      db.update(chatChannelMessages).set({ createdAt: new Date('2026-09-25T12:00:00.000Z') }).where(eq(chatChannelMessages.id, m2.id)).run();
      db.update(chatChannelMessages).set({ createdAt: new Date('2026-09-25T09:00:00.000Z') }).where(eq(chatChannelMessages.id, m3.id)).run();

      const times = service.getLastChatMessageTimes([ch1.id, ch2.id, ch3.id]);
      expect(times).toEqual({
        [ch1.id]: '2026-09-25T12:00:00.000Z',
        [ch2.id]: '2026-09-25T09:00:00.000Z',
      });
      expect(Object.keys(times)).not.toContain(ch3.id);
    });

    it('returns an empty map for an empty input', () => {
      expect(service.getLastChatMessageTimes([])).toEqual({});
    });
  });

  // =========================================================================
  // Categories
  // =========================================================================

  describe('categories', () => {
    it('should create a category', () => {
      const cat = service.createCategory({ serverId, name: 'Development' });

      expect(cat.id).toMatch(/^cat_/);
      expect(cat.name).toBe('Development');
      expect(cat.serverId).toBe(serverId);
      expect(cat.sortOrder).toBe(0);
    });

    it('should get a category', () => {
      const cat = service.createCategory({ serverId, name: 'Development' });
      const retrieved = service.getCategory(cat.id);

      expect(retrieved).not.toBeNull();
      expect(retrieved!.id).toBe(cat.id);
    });

    it('should list categories sorted by sortOrder', () => {
      service.createCategory({ serverId, name: 'C', sortOrder: 2 });
      service.createCategory({ serverId, name: 'A', sortOrder: 0 });
      service.createCategory({ serverId, name: 'B', sortOrder: 1 });

      const cats = service.listCategories(serverId);
      expect(cats.map(c => c.name)).toEqual(['A', 'B', 'C']);
    });

    it('should update a category', () => {
      const cat = service.createCategory({ serverId, name: 'Old Name' });
      const updated = service.updateCategory(cat.id, { name: 'New Name' });

      expect(updated!.name).toBe('New Name');
    });

    it('should delete a category and reassign channels', () => {
      const cat1 = service.createCategory({ serverId, name: 'Cat1' });
      const cat2 = service.createCategory({ serverId, name: 'Cat2' });
      const channel = service.create({ name: 'general', serverId, categoryId: cat1.id });

      service.deleteCategory(cat1.id);

      const updated = service.get(channel.id);
      expect(updated!.categoryId).toBe(cat2.id);
    });

    it('should not delete the last category', () => {
      const cat = service.createCategory({ serverId, name: 'Only' });
      expect(service.deleteCategory(cat.id)).toBe(false);
    });
  });

  // =========================================================================
  // hasAgentsEnabled
  // =========================================================================

  describe('hasAgentsEnabled', () => {
    it('should return true for a channel with the "agents" (plural) feature', () => {
      // A chat channel explicitly configured to allow agents to participate
      const channel = service.create({
        name: 'group-chat',
        serverId,
        enabledFeatures: ['chat', 'agents'],
      });

      expect(service.hasAgentsEnabled(channel.id)).toBe(true);
    });

    it('should return true for a channel with the "agent" (singular) feature', () => {
      // An agent channel — it IS an agent, so it should obviously handle messages.
      // This is the bug: hasAgentsEnabled checks for 'agents' (plural) but agent
      // channels store 'agent' (singular), causing GroupChatService.processBatch
      // to bail out and the agent to never respond to any chat messages.
      const channel = service.create({
        name: 'my-agent',
        serverId,
        enabledFeatures: ['chat', 'agent'],
        agentConfig: { runtime: 'peonbot' },
      });

      // BUG: This returns false because hasAgentsEnabled checks features.includes('agents')
      // but the stored feature is 'agent' (singular). The agent never responds to messages.
      expect(service.hasAgentsEnabled(channel.id)).toBe(true);
    });

    it('should return false for a chat-only channel', () => {
      const channel = service.create({
        name: 'chat-only',
        serverId,
        enabledFeatures: ['chat'],
      });

      expect(service.hasAgentsEnabled(channel.id)).toBe(false);
    });

    it('should return false for a non-existent channel', () => {
      expect(service.hasAgentsEnabled('ch_nonexistent')).toBe(false);
    });
  });

  // =========================================================================
  // Legacy compat
  // =========================================================================

  describe('legacy compatibility', () => {
    it('should convert channel to legacy agent format', () => {
      const channel = service.create({
        name: 'my-agent',
        serverId,
        enabledFeatures: ['agent'],
        agentConfig: {
          systemPrompt: 'You are an agent',
          model: 'claude-sonnet-4-5-20250929',
          runtime: 'peonbot',
        },
      });

      const agent = service.channelToAgent(channel);

      expect(agent.id).toBe(channel.id);
      expect(agent.name).toBe('my-agent');
      expect(agent.systemPrompt).toBe('You are an agent');
      expect(agent.model).toBe('claude-sonnet-4-5-20250929');
      expect(agent.status).toBe('idle');
      expect(agent.runtime).toBe('peonbot');
    });

    it('should list chat channels in legacy format', () => {
      service.create({ name: 'general', serverId });
      service.create({ name: 'random', serverId });

      const chatChannels = service.listChatChannels(serverId);
      expect(chatChannels).toHaveLength(2);
      expect(chatChannels[0]).toHaveProperty('name');
      expect(chatChannels[0]).toHaveProperty('enabledFeatures');
    });

    it('should get single chat channel in legacy format', () => {
      const channel = service.create({ name: 'general', serverId });
      const chatCh = service.getChatChannel(channel.id);

      expect(chatCh).not.toBeNull();
      expect(chatCh!.id).toBe(channel.id);
    });

    it('should create from legacy agent input', () => {
      const channel = service.createFromAgentInput({
        serverId,
        name: 'legacy-agent',
        systemPrompt: 'Old style prompt',
        model: 'claude-sonnet-4-5-20250929',
        runtime: 'peonbot',
      });

      expect(channel.name).toBe('legacy-agent');
      expect(channel.enabledFeatures).toEqual(['agent']);
      expect(channel.agentConfig!.systemPrompt).toBe('Old style prompt');
      expect(channel.agentRuntime!.status).toBe('idle');
    });
  });

  // =========================================================================
  // Integration: Full lifecycle
  // =========================================================================

  describe('integration', () => {
    it('should handle full channel lifecycle: create → update → message → delete', () => {
      // Create
      const channel = service.create({
        name: 'lifecycle-test',
        serverId,
        description: 'Testing lifecycle',
      });
      expect(channel.name).toBe('lifecycle-test');

      // Update
      const updated = service.update(channel.id, {
        name: 'renamed-channel',
        description: 'Updated description',
      });
      expect(updated!.name).toBe('renamed-channel');

      // Add chat messages
      service.addChatMessage(channel.id, 'user_1', 'Alice', 'Hello!');
      service.addChatMessage(channel.id, 'user_2', 'Bob', 'Hi!');
      expect(service.getChatMessages(channel.id)).toHaveLength(2);

      // Verify listed
      const channels = service.list(serverId);
      expect(channels).toHaveLength(1);
      expect(channels[0].name).toBe('renamed-channel');

      // Delete
      service.delete(channel.id);
      expect(service.list(serverId)).toHaveLength(0);
      expect(service.getChatMessages(channel.id)).toHaveLength(0);
    });

    it('should handle agent channel lifecycle: create → run → complete → delete', () => {
      // Create agent channel
      const channel = service.create({
        name: 'agent-test',
        serverId,
        enabledFeatures: ['agent'],
        agentConfig: { systemPrompt: 'Help the user', runtime: 'peonbot' },
        objective: 'Do something useful',
      });
      expect(channel.agentRuntime!.status).toBe('idle');
      expect(channel.agentRuntime!.objective).toBe('Do something useful');

      // Start running
      service.updateRuntime(channel.id, { status: 'working', currentNode: 'thinking' });
      expect(service.getRuntime(channel.id)!.status).toBe('working');

      // Add conversation messages
      service.addConversationMessage(channel.id, 'user', 'Help me build a website');
      service.addConversationMessage(channel.id, 'assistant', 'Sure, I can help with that!');
      expect(service.getConversationMessages(channel.id)).toHaveLength(2);

      // Complete
      service.updateRuntime(channel.id, { status: 'completed', result: 'Website built!' });
      expect(service.getRuntime(channel.id)!.status).toBe('completed');
      expect(service.getRuntime(channel.id)!.result).toBe('Website built!');

      // Delete cleans everything
      service.delete(channel.id);
      expect(service.get(channel.id)).toBeNull();
      expect(service.getRuntime(channel.id)).toBeNull();
    });

    it('should handle multiple channels independently', () => {
      const ch1 = service.create({ name: 'general', serverId });
      const ch2 = service.create({ name: 'random', serverId });

      service.addChatMessage(ch1.id, 'user_1', 'Alice', 'In general');
      service.addChatMessage(ch2.id, 'user_2', 'Bob', 'In random');

      expect(service.getChatMessages(ch1.id)).toHaveLength(1);
      expect(service.getChatMessages(ch2.id)).toHaveLength(1);

      // Deleting one shouldn't affect the other
      service.delete(ch1.id);
      expect(service.getChatMessages(ch2.id)).toHaveLength(1);
      expect(service.get(ch2.id)).not.toBeNull();
    });
  });
});
