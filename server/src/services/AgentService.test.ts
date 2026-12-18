import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb, agents } from '../db/index.js';
import { AgentService } from './AgentService.js';
import { ChannelService } from './ChannelService.js';

describe('AgentService', () => {
  let service: AgentService;
  let channelService: ChannelService;
  const serverId = 'ws_test123';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    channelService = new ChannelService(getDb());
    service = new AgentService(getDb(), channelService);
  });

  afterEach(() => {
    closeDb();
  });

  // =========================================================================
  // Agent CRUD
  // =========================================================================

  describe('create', () => {
    it('should create an agent with minimal input', () => {
      const agent = service.create({ name: 'Test Agent', serverId });

      expect(agent.id).toMatch(/^agent_/);
      expect(agent.name).toBe('Test Agent');
      expect(agent.serverId).toBe(serverId);
      expect(agent.status).toBe('idle');
      expect(agent.systemPrompt).toBeNull();
      expect(agent.model).toBeNull();
      expect(agent.config).toBeNull();
      expect(agent.objective).toBeNull();
      expect(agent.result).toBeNull();
      expect(agent.error).toBeNull();
      expect(agent.createdAt).toBeInstanceOf(Date);
      expect(agent.updatedAt).toBeInstanceOf(Date);
    });

    it('should create an agent with full input', () => {
      const agent = service.create({
        name: 'Full Agent',
        serverId,
        jobTitle: 'Developer',
        systemPrompt: 'You are a helpful assistant',
        model: 'claude-3-sonnet',
        config: { temperature: 0.7, maxTokens: 1000 },
        objective: 'Write some code',
        executionType: 'local',
        capabilities: ['files', 'terminal'],
      }, 'user_123');

      expect(agent.name).toBe('Full Agent');
      expect(agent.jobTitle).toBe('Developer');
      expect(agent.systemPrompt).toBe('You are a helpful assistant');
      expect(agent.model).toBe('claude-3-sonnet');
      expect(agent.config).toEqual({ temperature: 0.7, maxTokens: 1000 });
      expect(agent.objective).toBe('Write some code');
      expect(agent.executionType).toBe('local');
      expect(agent.capabilities).toEqual(['files', 'terminal']);
      expect(agent.createdBy).toBe('user_123');
    });
  });

  describe('get', () => {
    it('should get an existing agent', () => {
      const created = service.create({ name: 'Test Agent', serverId });
      const retrieved = service.get(created.id);

      expect(retrieved).not.toBeNull();
      expect(retrieved!.id).toBe(created.id);
    });

    it('should return null for non-existent agent', () => {
      expect(service.get('agent_nonexistent')).toBeNull();
    });
  });

  describe('list', () => {
    beforeEach(() => {
      service.create({ name: 'Agent 1', serverId });
      service.create({ name: 'Agent 2', serverId });
      service.create({ name: 'Agent 3', serverId: 'proj_other' });
    });

    it('should list all agents', () => {
      expect(service.list()).toHaveLength(3);
    });

    it('should filter by serverId', () => {
      expect(service.list({ serverId })).toHaveLength(2);
      expect(service.list({ serverId: 'proj_other' })).toHaveLength(1);
    });

    it('should filter by status', () => {
      const agents = service.list({ serverId });
      service.update(agents[0].id, { status: 'working' });

      expect(service.list({ status: 'idle' })).toHaveLength(2);
      expect(service.list({ status: 'working' })).toHaveLength(1);
    });

    it('should filter by groupId', () => {
      const group = service.createGroup({ name: 'Group 1', serverId });
      const agents = service.list({ serverId });
      service.update(agents[0].id, { groupId: group.id });

      expect(service.list({ groupId: group.id })).toHaveLength(1);
    });

    it('should support pagination', () => {
      expect(service.list({ limit: 2 })).toHaveLength(2);
      expect(service.list({ offset: 1 })).toHaveLength(2);
      expect(service.list({ limit: 1, offset: 1 })).toHaveLength(1);
    });
  });

  describe('update', () => {
    it('should update agent fields', () => {
      const agent = service.create({ name: 'Original', serverId });

      const updated = service.update(agent.id, {
        name: 'Updated',
        status: 'working',
        systemPrompt: 'New prompt',
        model: 'claude-3-opus',
        config: { newSetting: true },
        objective: 'New objective',
        result: 'Some result',
        currentNode: 'node_123',
        currentNodeType: 'tool_call',
        activeModality: 'terminal',
      });

      expect(updated!.name).toBe('Updated');
      expect(updated!.status).toBe('working');
      expect(updated!.systemPrompt).toBe('New prompt');
      expect(updated!.model).toBe('claude-3-opus');
      expect(updated!.config).toEqual({ newSetting: true });
      expect(updated!.objective).toBe('New objective');
      expect(updated!.result).toBe('Some result');
      expect(updated!.currentNode).toBe('node_123');
      expect(updated!.currentNodeType).toBe('tool_call');
      expect(updated!.activeModality).toBe('terminal');
      expect(updated!.updatedAt.getTime()).toBeGreaterThanOrEqual(agent.createdAt.getTime());
    });

    it('should return null for non-existent agent', () => {
      expect(service.update('agent_nonexistent', { name: 'New' })).toBeNull();
    });
  });

  describe('delete', () => {
    it('should delete an existing agent', () => {
      const agent = service.create({ name: 'To Delete', serverId });

      expect(service.delete(agent.id)).toBe(true);
      expect(service.get(agent.id)).toBeNull();
    });

    it('should return false for non-existent agent', () => {
      expect(service.delete('agent_nonexistent')).toBe(false);
    });

    it('should not delete undeletable agents', () => {
      const agent = service.create({ name: 'Protected', serverId });
      // Set undeletable via channel agentConfig (the source of truth)
      const channel = channelService.get(agent.id)!;
      channelService.update(agent.id, { agentConfig: { ...channel.agentConfig, undeletable: true } });

      const result = service.delete(agent.id);
      expect(result).toBe(false);
      expect(service.get(agent.id)).not.toBeNull();
    });
  });

  // =========================================================================
  // Lifecycle Operations
  // =========================================================================

  describe('start', () => {
    it('should record lastSeen without forcing status', () => {
      const agent = service.create({ name: 'Test', serverId });
      const started = service.start(agent.id);

      expect(started!.status).toBe('idle');
      expect(started!.lastSeen).not.toBeNull();
    });
  });

  describe('stop', () => {
    it('should clear execution state without forcing status', () => {
      const agent = service.create({ name: 'Test', serverId });
      service.update(agent.id, {
        status: 'working',
        currentNode: 'node_123',
        currentNodeType: 'tool_call',
        activeModality: 'terminal',
      });

      const stopped = service.stop(agent.id);

      expect(stopped!.status).toBe('working');
      expect(stopped!.currentNode).toBeNull();
      expect(stopped!.currentNodeType).toBeNull();
      expect(stopped!.activeModality).toBeNull();
    });
  });

  describe('status transitions', () => {
    it('should allow setting agent status to needs_help', () => {
      const agent = service.create({ name: 'Test', serverId });
      service.start(agent.id);
      const blocked = service.update(agent.id, { status: 'needs_help', error: 'Waiting for input' });

      expect(blocked!.status).toBe('needs_help');
      expect(blocked!.error).toBe('Waiting for input');
    });

    it('should allow returning a needs_help agent to working', () => {
      const agent = service.create({ name: 'Test', serverId });
      service.start(agent.id);
      service.update(agent.id, { status: 'needs_help', error: 'Waiting for input' });
      const resumed = service.update(agent.id, { status: 'working', error: null });

      expect(resumed!.status).toBe('working');
      expect(resumed!.error).toBeNull();
    });

    it('should keep status unchanged when updated without a status change', () => {
      const agent = service.create({ name: 'Test', serverId });
      const updated = service.update(agent.id, { objective: 'Still idle' });

      expect(updated!.status).toBe('idle');
    });
  });

  describe('heartbeat', () => {
    it('should update lastSeen timestamp', () => {
      const agent = service.create({ name: 'Test', serverId });
      expect(agent.lastSeen).toBeNull();

      const updated = service.heartbeat(agent.id);
      expect(updated!.lastSeen).toBeInstanceOf(Date);
    });
  });

  describe('countByStatus', () => {
    it('should count agents by status', () => {
      const a1 = service.create({ name: 'Agent 1', serverId });
      const a2 = service.create({ name: 'Agent 2', serverId });
      service.create({ name: 'Agent 3', serverId });

      service.update(a1.id, { status: 'working' });
      service.update(a2.id, { status: 'needs_help', error: 'Blocked' });

      const counts = service.countByStatus();

      expect(counts.idle).toBe(1);
      expect(counts.working).toBe(1);
      expect(counts.needs_help).toBe(1);
    });

    it('should filter by serverId', () => {
      service.create({ name: 'Agent 1', serverId });
      service.create({ name: 'Agent 2', serverId: 'proj_other' });

      const counts = service.countByStatus(serverId);

      expect(counts.idle).toBe(1);
    });
  });

  // =========================================================================
  // Agent Groups
  // =========================================================================

  describe('createGroup', () => {
    it('should create a group', () => {
      const group = service.createGroup({ name: 'Group 1', serverId });

      expect(group.id).toMatch(/^cat_/);
      expect(group.name).toBe('Group 1');
      expect(group.serverId).toBe(serverId);
      expect(group.sortOrder).toBe(0);
      expect(group.createdAt).toBeInstanceOf(Date);
    });

    it('should create a group with sortOrder', () => {
      const group = service.createGroup({ name: 'Group 1', serverId, sortOrder: 5 });

      expect(group.sortOrder).toBe(5);
    });
  });

  describe('getGroup', () => {
    it('should get an existing group', () => {
      const created = service.createGroup({ name: 'Group 1', serverId });
      const retrieved = service.getGroup(created.id);

      expect(retrieved).not.toBeNull();
      expect(retrieved!.id).toBe(created.id);
    });

    it('should return null for non-existent group', () => {
      expect(service.getGroup('group_nonexistent')).toBeNull();
    });
  });

  describe('listGroups', () => {
    beforeEach(() => {
      service.createGroup({ name: 'Group 1', serverId });
      service.createGroup({ name: 'Group 2', serverId });
      service.createGroup({ name: 'Group 3', serverId: 'proj_other' });
    });

    it('should list all groups', () => {
      expect(service.listGroups()).toHaveLength(3);
    });

    it('should filter by serverId', () => {
      expect(service.listGroups(serverId)).toHaveLength(2);
      expect(service.listGroups('proj_other')).toHaveLength(1);
    });
  });

  describe('updateGroup', () => {
    it('should update group fields', () => {
      const group = service.createGroup({ name: 'Original', serverId });

      const updated = service.updateGroup(group.id, {
        name: 'Updated',
        sortOrder: 10,
      });

      expect(updated!.name).toBe('Updated');
      expect(updated!.sortOrder).toBe(10);
    });

    it('should return null for non-existent group', () => {
      expect(service.updateGroup('group_nonexistent', { name: 'New' })).toBeNull();
    });
  });

  describe('deleteGroup', () => {
    it('should delete an existing group', () => {
      // Need at least 2 categories - can't delete the last one
      service.createGroup({ name: 'Keeper', serverId });
      const group = service.createGroup({ name: 'To Delete', serverId });

      expect(service.deleteGroup(group.id)).toBe(true);
      expect(service.getGroup(group.id)).toBeNull();
    });

    it('should return false for non-existent group', () => {
      expect(service.deleteGroup('group_nonexistent')).toBe(false);
    });

    it('should reassign agents from deleted group to another category', () => {
      const keeper = service.createGroup({ name: 'Keeper', serverId });
      const group = service.createGroup({ name: 'Group', serverId });
      const agent = service.create({ name: 'Agent', serverId, groupId: group.id });

      service.deleteGroup(group.id);

      const updatedAgent = service.get(agent.id);
      // Agent should be reassigned to the remaining category
      expect(updatedAgent!.groupId).toBe(keeper.id);
    });
  });
});
