import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { serverRoles } from '../db/schema.js';
import { RoleService } from './RoleService.js';
import { ChatChannelService } from './ChatChannelService.js';
import { ALL_PERMISSIONS, type PermissionSet } from '@runhq/server-protocol';

describe('RoleService', () => {
  let service: RoleService;
  let chatService: ChatChannelService;
  const serverId = 'ws_test123';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    service = new RoleService(getDb());
    chatService = new ChatChannelService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  // =========================================================================
  // Bootstrap / Default Roles
  // =========================================================================

  describe('ensureDefaultRoles', () => {
    it('should create @everyone role', () => {
      service.ensureDefaultRoles(serverId);

      const roles = service.listRoles(serverId);
      expect(roles).toHaveLength(1);

      const everyone = roles.find(r => r.isEveryone);
      expect(everyone).toBeDefined();
      expect(everyone!.name).toBe('@everyone');
      expect(everyone!.position).toBe(0);
      expect(everyone!.permissions.view_channel).toBe(true);
      expect(everyone!.permissions.send_messages).toBe(true);
      expect(everyone!.permissions.manage_channel).toBe(false);
    });

    it('should be idempotent', () => {
      service.ensureDefaultRoles(serverId);
      service.ensureDefaultRoles(serverId);

      const roles = service.listRoles(serverId);
      expect(roles).toHaveLength(1);
    });
  });

  describe('sanitizeEveryoneRole', () => {
    it('should demote a pre-existing administrator flag on @everyone and notify once', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;
      let notifyCount = 0;
      service.setAdminChangeListener(() => {
        notifyCount++;
      });

      // Simulate a legacy bad row written before updateRole() started rejecting
      // administrator=true on @everyone.
      getDb()
        .update(serverRoles)
        .set({
          permissions: JSON.stringify({
            ...everyone.permissions,
            administrator: true,
          }),
        })
        .where(eq(serverRoles.id, everyone.id))
        .run();

      service.sanitizeEveryoneRole(serverId);

      const repaired = service.getEveryoneRole(serverId)!;
      expect(repaired.permissions.administrator).toBe(false);
      expect(notifyCount).toBe(1);

      // Idempotent on later boots once the row has been repaired.
      service.sanitizeEveryoneRole(serverId);
      expect(service.getEveryoneRole(serverId)!.permissions.administrator).toBe(false);
      expect(notifyCount).toBe(1);
    });
  });

  // =========================================================================
  // Role CRUD
  // =========================================================================

  describe('createRole', () => {
    it('should create a role with minimal input', () => {
      const role = service.createRole(serverId, { name: 'Moderator' });

      expect(role.id).toMatch(/^role_/);
      expect(role.name).toBe('Moderator');
      expect(role.serverId).toBe(serverId);
      expect(role.isEveryone).toBe(false);
      expect(role.color).toBeNull();
    });

    it('should create a role with full input', () => {
      const role = service.createRole(serverId, {
        name: 'VIP',
        color: '#ffaa00',
        position: 5,
        permissions: { view_channel: true, send_messages: true, pin_messages: true },
      });

      expect(role.name).toBe('VIP');
      expect(role.color).toBe('#ffaa00');
      expect(role.position).toBe(5);
      expect(role.permissions.pin_messages).toBe(true);
    });
  });

  describe('getRole', () => {
    it('should return null for non-existent role', () => {
      expect(service.getRole('role_nonexistent')).toBeNull();
    });

    it('should return an existing role', () => {
      const created = service.createRole(serverId, { name: 'Test' });
      const fetched = service.getRole(created.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.id).toBe(created.id);
    });
  });

  describe('updateRole', () => {
    it('should update role name and color', () => {
      const role = service.createRole(serverId, { name: 'Old' });
      const updated = service.updateRole(role.id, { name: 'New', color: '#123456' });

      expect(updated).not.toBeNull();
      expect(updated!.name).toBe('New');
      expect(updated!.color).toBe('#123456');
    });

    it('should update role permissions', () => {
      const role = service.createRole(serverId, {
        name: 'Test',
        permissions: { view_channel: true },
      });
      const updated = service.updateRole(role.id, {
        permissions: { view_channel: true, manage_channel: true },
      });

      expect(updated!.permissions.manage_channel).toBe(true);
    });

    it('should return null for non-existent role', () => {
      expect(service.updateRole('role_nope', { name: 'X' })).toBeNull();
    });
  });

  describe('deleteRole', () => {
    it('should delete a role', () => {
      const role = service.createRole(serverId, { name: 'Temp' });
      expect(service.deleteRole(role.id)).toBe(true);
      expect(service.getRole(role.id)).toBeNull();
    });

    it('should return false for non-existent role', () => {
      expect(service.deleteRole('role_nope')).toBe(false);
    });

    it('should throw when deleting @everyone', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;
      expect(() => service.deleteRole(everyone.id)).toThrow('Cannot delete the @everyone role');
    });

    it('should cascade delete user role assignments', () => {
      const role = service.createRole(serverId, { name: 'Temp' });
      service.assignRole(serverId, 'user1', role.id);

      expect(service.getUserRoles(serverId, 'user1')).toHaveLength(1);

      service.deleteRole(role.id);
      expect(service.getUserRoles(serverId, 'user1')).toHaveLength(0);
    });
  });

  describe('reorderRoles', () => {
    it('should reorder roles by position', () => {
      const r1 = service.createRole(serverId, { name: 'A', position: 0 });
      const r2 = service.createRole(serverId, { name: 'B', position: 1 });
      const r3 = service.createRole(serverId, { name: 'C', position: 2 });

      service.reorderRoles(serverId, [r3.id, r1.id, r2.id]);

      const roles = service.listRoles(serverId);
      expect(roles[0].id).toBe(r3.id);
      expect(roles[0].position).toBe(0);
      expect(roles[1].id).toBe(r1.id);
      expect(roles[1].position).toBe(1);
      expect(roles[2].id).toBe(r2.id);
      expect(roles[2].position).toBe(2);
    });
  });

  describe('computeRoleSnapshot', () => {
    it('lists every role but @everyone, and who holds each — what BE mirrors for the widget', () => {
      service.ensureDefaultRoles(serverId);
      const admin = service.createRole(serverId, { name: 'Admin', color: '#f00', position: 1 });
      const dev = service.createRole(serverId, { name: 'Developer', position: 2 });
      service.assignRole(serverId, 'u1', admin.id);
      service.assignRole(serverId, 'u1', dev.id);
      service.assignRole(serverId, 'u2', dev.id);

      const snap = service.computeRoleSnapshot(serverId);
      expect(snap.roles).toEqual([
        { id: admin.id, name: 'Admin', color: '#f00', position: 1 },
        { id: dev.id, name: 'Developer', color: null, position: 2 },
      ]);
      expect(snap.memberRoles.u1!.sort()).toEqual([admin.id, dev.id].sort());
      expect(snap.memberRoles.u2).toEqual([dev.id]);
    });

    it('pushes again when the roles are reordered', () => {
      const a = service.createRole(serverId, { name: 'A', position: 0 });
      const b = service.createRole(serverId, { name: 'B', position: 1 });
      let pushes = 0;
      service.setAdminChangeListener(() => { pushes++; });
      service.reorderRoles(serverId, [b.id, a.id]);
      expect(pushes).toBe(1);
    });
  });

  // =========================================================================
  // User-Role Assignment
  // =========================================================================

  describe('assignRole / unassignRole', () => {
    it('should assign a role to a user', () => {
      const role = service.createRole(serverId, { name: 'Mod' });
      const assignment = service.assignRole(serverId, 'user1', role.id);

      expect(assignment.id).toMatch(/^ur_/);
      expect(assignment.userId).toBe('user1');
      expect(assignment.roleId).toBe(role.id);
    });

    it('should be idempotent (re-assigning returns existing)', () => {
      const role = service.createRole(serverId, { name: 'Mod' });
      const a1 = service.assignRole(serverId, 'user1', role.id);
      const a2 = service.assignRole(serverId, 'user1', role.id);
      expect(a1.id).toBe(a2.id);
    });

    it('should unassign a role from a user', () => {
      const role = service.createRole(serverId, { name: 'Mod' });
      service.assignRole(serverId, 'user1', role.id);

      expect(service.unassignRole(serverId, 'user1', role.id)).toBe(true);
      expect(service.getUserRoles(serverId, 'user1')).toHaveLength(0);
    });

    it('should return false when unassigning non-existent assignment', () => {
      expect(service.unassignRole(serverId, 'user1', 'role_nope')).toBe(false);
    });
  });

  describe('getUserRoles', () => {
    it('should return all roles assigned to a user', () => {
      const r1 = service.createRole(serverId, { name: 'Mod', position: 0 });
      const r2 = service.createRole(serverId, { name: 'VIP', position: 1 });
      service.assignRole(serverId, 'user1', r1.id);
      service.assignRole(serverId, 'user1', r2.id);

      const roles = service.getUserRoles(serverId, 'user1');
      expect(roles).toHaveLength(2);
      expect(roles[0].name).toBe('Mod');
      expect(roles[1].name).toBe('VIP');
    });
  });

  describe('getAllUserRoleAssignments', () => {
    it('should return all assignments for a server', () => {
      const r1 = service.createRole(serverId, { name: 'Mod' });
      service.assignRole(serverId, 'user1', r1.id);
      service.assignRole(serverId, 'user2', r1.id);

      const assignments = service.getAllUserRoleAssignments(serverId);
      expect(assignments).toHaveLength(2);
    });
  });

  describe('getUsersWithRole', () => {
    it('should return all users with a given role', () => {
      const role = service.createRole(serverId, { name: 'Mod' });
      service.assignRole(serverId, 'user1', role.id);
      service.assignRole(serverId, 'user2', role.id);

      const users = service.getUsersWithRole(role.id);
      expect(users).toHaveLength(2);
      expect(users).toContain('user1');
      expect(users).toContain('user2');
    });
  });

  // =========================================================================
  // Channel Overrides
  // =========================================================================

  describe('channel overrides', () => {
    it('should set and get channel overrides', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const everyone = service.getEveryoneRole(serverId)!;

      const ov = service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { pin_messages: true },
        deny: { send_messages: true },
      });

      expect(ov.id).toMatch(/^cro_/);
      expect(ov.allow.pin_messages).toBe(true);
      expect(ov.deny.send_messages).toBe(true);

      const overrides = service.getChannelOverrides(channel.id);
      expect(overrides).toHaveLength(1);
    });

    it('should upsert (replace existing override)', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const everyone = service.getEveryoneRole(serverId)!;

      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { pin_messages: true },
      });
      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { manage_messages: true },
      });

      const overrides = service.getChannelOverrides(channel.id);
      expect(overrides).toHaveLength(1);
      expect(overrides[0].allow.manage_messages).toBe(true);
      expect(overrides[0].allow.pin_messages).toBeUndefined();
    });

    it('should remove a channel override', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const everyone = service.getEveryoneRole(serverId)!;

      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { pin_messages: true },
      });

      expect(service.removeChannelOverride(channel.id, everyone.id)).toBe(true);
      expect(service.getChannelOverrides(channel.id)).toHaveLength(0);
    });

    it('should cascade delete overrides when channel is deleted', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const everyone = service.getEveryoneRole(serverId)!;

      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { pin_messages: true },
      });

      chatService.deleteChannel(channel.id);
      expect(service.getChannelOverrides(channel.id)).toHaveLength(0);
    });
  });

  // =========================================================================
  // Permission Resolution
  // =========================================================================

  describe('resolvePermissions', () => {
    it('should return ALL_PERMISSIONS for isOwner', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, true);
      expect(perms.view_channel).toBe(true);
      expect(perms.manage_channel).toBe(true);
      expect(perms.manage_messages).toBe(true);
    });

    it('should return ALL_PERMISSIONS for user with custom Admin role', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      // Create and assign a custom Admin role with ALL_PERMISSIONS
      const adminRole = service.createRole(serverId, { name: 'Admin', permissions: ALL_PERMISSIONS });
      service.assignRole(serverId, 'user1', adminRole.id);

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.manage_channel).toBe(true);
    });

    it('should resolve base permissions from @everyone role', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.view_channel).toBe(true);
      expect(perms.send_messages).toBe(true);
      expect(perms.manage_channel).toBeUndefined();
    });

    it('should union permissions from multiple roles', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const modRole = service.createRole(serverId, {
        name: 'Mod',
        permissions: { manage_messages: true },
      });
      service.assignRole(serverId, 'user1', modRole.id);

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      // From @everyone
      expect(perms.view_channel).toBe(true);
      expect(perms.send_messages).toBe(true);
      // From Mod role
      expect(perms.manage_messages).toBe(true);
    });

    it('should apply channel allow overrides', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const everyone = service.getEveryoneRole(serverId)!;

      // @everyone doesn't have pin_messages, but allow it on this channel
      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { pin_messages: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.pin_messages).toBe(true);
    });

    it('should apply channel deny overrides (deny beats allow)', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const everyone = service.getEveryoneRole(serverId)!;

      // @everyone has send_messages, but deny it on this channel
      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        deny: { send_messages: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.send_messages).toBe(false);
    });

    it('should restrict view_channel on private channels without explicit allow', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'secret', undefined, undefined, undefined, true);

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.view_channel).toBe(false);
    });

    it('should allow view_channel on private channels with explicit override', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'secret', undefined, undefined, undefined, true);
      const vipRole = service.createRole(serverId, {
        name: 'VIP',
        permissions: { view_channel: true },
      });
      service.assignRole(serverId, 'user1', vipRole.id);

      service.setChannelOverride(channel.id, {
        roleId: vipRole.id,
        allow: { view_channel: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.view_channel).toBe(true);
    });
  });

  describe('hasPermission', () => {
    it('should return true when permission is granted', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      expect(service.hasPermission(serverId, 'user1', channel.id, 'send_messages', false)).toBe(true);
    });

    it('should return false when permission is not granted', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      expect(service.hasPermission(serverId, 'user1', channel.id, 'manage_channel', false)).toBe(false);
    });
  });

  describe('filterVisibleChannels', () => {
    it('should show all channels to user with custom Admin role', () => {
      service.ensureDefaultRoles(serverId);
      const pub = chatService.createChannel(serverId, 'public');
      const priv = chatService.createChannel(serverId, 'private', undefined, undefined, undefined, true);

      // Create a custom Admin role with ALL_PERMISSIONS
      const adminRole = service.createRole(serverId, { name: 'Admin', permissions: { view_channel: true, manage_channel: true } });
      service.assignRole(serverId, 'user1', adminRole.id);

      const visible = service.filterVisibleChannels(serverId, 'user1', [pub, priv], false);
      expect(visible).toHaveLength(2);
    });

    it('should hide private channels from regular members without override', () => {
      service.ensureDefaultRoles(serverId);
      const pub = chatService.createChannel(serverId, 'public');
      const priv = chatService.createChannel(serverId, 'private', undefined, undefined, undefined, true);

      const visible = service.filterVisibleChannels(serverId, 'user1', [pub, priv], false);
      expect(visible).toHaveLength(1);
      expect(visible[0].name).toBe('public');
    });

    it('should show private channels to members with view override', () => {
      service.ensureDefaultRoles(serverId);
      const priv = chatService.createChannel(serverId, 'private', undefined, undefined, undefined, true);
      const vipRole = service.createRole(serverId, { name: 'VIP', permissions: {} });
      service.assignRole(serverId, 'user1', vipRole.id);
      service.setChannelOverride(priv.id, {
        roleId: vipRole.id,
        allow: { view_channel: true },
      });

      const visible = service.filterVisibleChannels(serverId, 'user1', [priv], false);
      expect(visible).toHaveLength(1);
    });
  });

  // =========================================================================
  // Integration
  // =========================================================================

  describe('integration', () => {
    it('should handle full role lifecycle', () => {
      // Bootstrap
      service.ensureDefaultRoles(serverId);
      expect(service.listRoles(serverId)).toHaveLength(1); // @everyone only

      // Create custom role
      const mod = service.createRole(serverId, {
        name: 'Moderator',
        color: '#3498db',
        position: 2,
        permissions: { manage_messages: true, pin_messages: true },
      });
      expect(service.listRoles(serverId)).toHaveLength(2);

      // Assign to user
      service.assignRole(serverId, 'user1', mod.id);
      const userRolesResult = service.getUserRoles(serverId, 'user1');
      expect(userRolesResult).toHaveLength(1);
      expect(userRolesResult[0].name).toBe('Moderator');

      // Create channel with overrides
      const channel = chatService.createChannel(serverId, 'mod-only', undefined, undefined, undefined, true);
      service.setChannelOverride(channel.id, {
        roleId: mod.id,
        allow: { view_channel: true, send_messages: true },
      });

      // Check permissions
      expect(service.hasPermission(serverId, 'user1', channel.id, 'view_channel', false)).toBe(true);
      expect(service.hasPermission(serverId, 'user2', channel.id, 'view_channel', false)).toBe(false);

      // Delete role (cascades assignments and overrides)
      service.deleteRole(mod.id);
      expect(service.getUserRoles(serverId, 'user1')).toHaveLength(0);
      expect(service.getChannelOverrides(channel.id)).toHaveLength(0);
    });
  });
});
