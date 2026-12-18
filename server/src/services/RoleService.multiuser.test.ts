import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { RoleService } from './RoleService.js';
import { ChatChannelService } from './ChatChannelService.js';
import { AgentService } from './AgentService.js';
import { ChannelService } from './ChannelService.js';
import type { PermissionSet, PermissionFlag } from '@runhq/server-protocol';
import { ALL_PERMISSIONS, DEFAULT_EVERYONE_PERMISSIONS } from '@runhq/server-protocol';

/**
 * Comprehensive multi-user test suite for RoleService.
 *
 * Tests complex scenarios involving multiple users with different roles,
 * permission resolution across tiers (base roles, category overrides,
 * channel/agent overrides), private channels, role lifecycle, cascade
 * deletion, role hierarchy/ordering, and edge cases around conflicting
 * allow/deny across roles.
 */
describe('RoleService - Multi-User Scenarios', () => {
  let service: RoleService;
  let chatService: ChatChannelService;
  let agentService: AgentService;
  const serverId = 'ws_test123';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    service = new RoleService(getDb());
    chatService = new ChatChannelService(getDb());
    const channelService = new ChannelService(getDb());
    agentService = new AgentService(getDb(), channelService);
  });

  afterEach(() => {
    closeDb();
  });

  // =========================================================================
  // 1. Multi-user role assignment and isolation
  // =========================================================================

  describe('multi-user role assignment and isolation', () => {
    it('should assign different custom roles to 5 users without leaking between them', () => {
      service.ensureDefaultRoles(serverId);

      // Create 5 distinct roles
      const roleA = service.createRole(serverId, { name: 'RoleA', color: '#111111', permissions: { manage_messages: true } });
      const roleB = service.createRole(serverId, { name: 'RoleB', color: '#222222', permissions: { pin_messages: true } });
      const roleC = service.createRole(serverId, { name: 'RoleC', color: '#333333', permissions: { manage_channel: true } });
      const roleD = service.createRole(serverId, { name: 'RoleD', color: '#444444', permissions: { mention_everyone: true } });
      const roleE = service.createRole(serverId, { name: 'RoleE', color: '#555555', permissions: { manage_agent: true } });

      // Assign each user a unique role
      service.assignRole(serverId, 'user1', roleA.id);
      service.assignRole(serverId, 'user2', roleB.id);
      service.assignRole(serverId, 'user3', roleC.id);
      service.assignRole(serverId, 'user4', roleD.id);
      service.assignRole(serverId, 'user5', roleE.id);

      // Verify each user has ONLY their assigned role (not others)
      const user1Roles = service.getUserRoles(serverId, 'user1');
      expect(user1Roles).toHaveLength(1);
      expect(user1Roles[0].name).toBe('RoleA');

      const user2Roles = service.getUserRoles(serverId, 'user2');
      expect(user2Roles).toHaveLength(1);
      expect(user2Roles[0].name).toBe('RoleB');

      const user3Roles = service.getUserRoles(serverId, 'user3');
      expect(user3Roles).toHaveLength(1);
      expect(user3Roles[0].name).toBe('RoleC');

      const user4Roles = service.getUserRoles(serverId, 'user4');
      expect(user4Roles).toHaveLength(1);
      expect(user4Roles[0].name).toBe('RoleD');

      const user5Roles = service.getUserRoles(serverId, 'user5');
      expect(user5Roles).toHaveLength(1);
      expect(user5Roles[0].name).toBe('RoleE');

      // Verify a user with no assignments has no roles
      const unknownRoles = service.getUserRoles(serverId, 'user_unknown');
      expect(unknownRoles).toHaveLength(0);
    });

    it('should return correct getAllUserRoleAssignments map with multiple users and roles', () => {
      service.ensureDefaultRoles(serverId);

      const roleA = service.createRole(serverId, { name: 'RoleA' });
      const roleB = service.createRole(serverId, { name: 'RoleB' });

      // user1 gets both roles, user2 gets only roleA, user3 gets only roleB
      service.assignRole(serverId, 'user1', roleA.id);
      service.assignRole(serverId, 'user1', roleB.id);
      service.assignRole(serverId, 'user2', roleA.id);
      service.assignRole(serverId, 'user3', roleB.id);

      const assignments = service.getAllUserRoleAssignments(serverId);
      expect(assignments).toHaveLength(4);

      // Verify the assignment map content
      const user1Assignments = assignments.filter(a => a.userId === 'user1');
      expect(user1Assignments).toHaveLength(2);
      expect(user1Assignments.map(a => a.roleId).sort()).toEqual([roleA.id, roleB.id].sort());

      const user2Assignments = assignments.filter(a => a.userId === 'user2');
      expect(user2Assignments).toHaveLength(1);
      expect(user2Assignments[0].roleId).toBe(roleA.id);

      const user3Assignments = assignments.filter(a => a.userId === 'user3');
      expect(user3Assignments).toHaveLength(1);
      expect(user3Assignments[0].roleId).toBe(roleB.id);
    });

    it('should isolate roles between different servers', () => {
      const server2 = 'ws_other456';
      service.ensureDefaultRoles(serverId);
      service.ensureDefaultRoles(server2);

      const roleOnServer1 = service.createRole(serverId, { name: 'Server1Role' });
      const roleOnServer2 = service.createRole(server2, { name: 'Server2Role' });

      service.assignRole(serverId, 'user1', roleOnServer1.id);
      service.assignRole(server2, 'user1', roleOnServer2.id);

      // user1 on server1 should only have Server1Role
      const s1Roles = service.getUserRoles(serverId, 'user1');
      expect(s1Roles).toHaveLength(1);
      expect(s1Roles[0].name).toBe('Server1Role');

      // user1 on server2 should only have Server2Role
      const s2Roles = service.getUserRoles(server2, 'user1');
      expect(s2Roles).toHaveLength(1);
      expect(s2Roles[0].name).toBe('Server2Role');
    });

    it('should give each user correct effective permissions based on their unique role', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'general');

      const modRole = service.createRole(serverId, {
        name: 'Moderator',
        permissions: { manage_messages: true, pin_messages: true },
      });
      const vipRole = service.createRole(serverId, {
        name: 'VIP',
        permissions: { mention_everyone: true },
      });

      service.assignRole(serverId, 'alice', modRole.id);
      service.assignRole(serverId, 'bob', vipRole.id);

      const alicePerms = service.resolvePermissions(serverId, 'alice', channel.id, false);
      const bobPerms = service.resolvePermissions(serverId, 'bob', channel.id, false);
      const carolPerms = service.resolvePermissions(serverId, 'carol', channel.id, false);

      // Alice: mod perms
      expect(alicePerms.manage_messages).toBe(true);
      expect(alicePerms.pin_messages).toBe(true);
      expect(alicePerms.mention_everyone).toBeUndefined();

      // Bob: VIP perms
      expect(bobPerms.mention_everyone).toBe(true);
      expect(bobPerms.manage_messages).toBeUndefined();

      // Carol: only @everyone
      expect(carolPerms.manage_messages).toBeUndefined();
      expect(carolPerms.mention_everyone).toBeUndefined();
      expect(carolPerms.view_channel).toBe(true);
      expect(carolPerms.send_messages).toBe(true);
    });
  });

  // =========================================================================
  // 2. Role hierarchy and position ordering
  // =========================================================================

  describe('role hierarchy and position ordering', () => {
    it('should list roles sorted by position', () => {
      service.ensureDefaultRoles(serverId);
      service.createRole(serverId, { name: 'Moderator', position: 3 });
      service.createRole(serverId, { name: 'VIP', position: 2 });
      service.createRole(serverId, { name: 'Helper', position: 4 });

      const roles = service.listRoles(serverId);
      expect(roles.map(r => r.name)).toEqual(['@everyone', 'VIP', 'Moderator', 'Helper']);
    });

    it('should return user roles sorted by position', () => {
      service.ensureDefaultRoles(serverId);
      const alpha = service.createRole(serverId, { name: 'Alpha', position: 5 });
      const beta = service.createRole(serverId, { name: 'Beta', position: 2 });
      const gamma = service.createRole(serverId, { name: 'Gamma', position: 10 });

      service.assignRole(serverId, 'user1', alpha.id);
      service.assignRole(serverId, 'user1', beta.id);
      service.assignRole(serverId, 'user1', gamma.id);

      const userRoles = service.getUserRoles(serverId, 'user1');
      expect(userRoles.map(r => r.position)).toEqual([2, 5, 10]);
      expect(userRoles.map(r => r.name)).toEqual(['Beta', 'Alpha', 'Gamma']);
    });

    it('should reorder roles and reflect new positions in listRoles', () => {
      service.ensureDefaultRoles(serverId);
      const mod = service.createRole(serverId, { name: 'Mod', position: 2 });
      const vip = service.createRole(serverId, { name: 'VIP', position: 3 });
      const everyone = service.getEveryoneRole(serverId)!;
      const admin = service.createRole(serverId, { name: 'Admin', permissions: ALL_PERMISSIONS });

      // Reorder: everyone=0, VIP=1, Admin=2, Mod=3
      service.reorderRoles(serverId, [everyone.id, vip.id, admin.id, mod.id]);

      const roles = service.listRoles(serverId);
      expect(roles[0].name).toBe('@everyone');
      expect(roles[0].position).toBe(0);
      expect(roles[1].name).toBe('VIP');
      expect(roles[1].position).toBe(1);
      expect(roles[2].name).toBe('Admin');
      expect(roles[2].position).toBe(2);
      expect(roles[3].name).toBe('Mod');
      expect(roles[3].position).toBe(3);
    });

    it('should reorder roles and reflect new positions in getUserRoles', () => {
      service.ensureDefaultRoles(serverId);
      const roleA = service.createRole(serverId, { name: 'A', position: 10 });
      const roleB = service.createRole(serverId, { name: 'B', position: 20 });
      const roleC = service.createRole(serverId, { name: 'C', position: 30 });

      service.assignRole(serverId, 'user1', roleA.id);
      service.assignRole(serverId, 'user1', roleB.id);
      service.assignRole(serverId, 'user1', roleC.id);

      // Before reorder: A(10), B(20), C(30)
      let userRoles = service.getUserRoles(serverId, 'user1');
      expect(userRoles.map(r => r.name)).toEqual(['A', 'B', 'C']);

      // Reorder: C=0, A=1, B=2
      service.reorderRoles(serverId, [roleC.id, roleA.id, roleB.id]);

      // After reorder: C(0), A(1), B(2)
      userRoles = service.getUserRoles(serverId, 'user1');
      expect(userRoles.map(r => r.name)).toEqual(['C', 'A', 'B']);
    });
  });

  // =========================================================================
  // 3. Permission resolution with multiple roles per user
  // =========================================================================

  describe('permission resolution with multiple roles per user', () => {
    it('should union permissions from @everyone + Moderator + VIP roles', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'general');

      // @everyone already has: view_channel, send_messages (from DEFAULT_EVERYONE_PERMISSIONS)
      const modRole = service.createRole(serverId, {
        name: 'Moderator',
        permissions: { manage_messages: true },
      });
      const vipRole = service.createRole(serverId, {
        name: 'VIP',
        permissions: { pin_messages: true },
      });

      service.assignRole(serverId, 'user1', modRole.id);
      service.assignRole(serverId, 'user1', vipRole.id);

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);

      // From @everyone
      expect(perms.view_channel).toBe(true);
      expect(perms.send_messages).toBe(true);
      // From Moderator
      expect(perms.manage_messages).toBe(true);
      // From VIP
      expect(perms.pin_messages).toBe(true);
      // Not granted by any role
      expect(perms.manage_channel).toBeUndefined();
    });

    it('should not let a deny on one channel affect permissions on another channel', () => {
      service.ensureDefaultRoles(serverId);
      const channel1 = chatService.createChannel(serverId, 'channel1');
      const channel2 = chatService.createChannel(serverId, 'channel2');
      const everyone = service.getEveryoneRole(serverId)!;

      // Deny send_messages on channel1 for @everyone
      service.setChannelOverride(channel1.id, {
        roleId: everyone.id,
        deny: { send_messages: true },
      });

      // channel1: send_messages should be denied
      const perms1 = service.resolvePermissions(serverId, 'user1', channel1.id, false);
      expect(perms1.send_messages).toBe(false);

      // channel2: send_messages should still be allowed (no override)
      const perms2 = service.resolvePermissions(serverId, 'user1', channel2.id, false);
      expect(perms2.send_messages).toBe(true);
    });

    it('should union allow overrides from multiple assigned roles on the same channel', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'restricted', undefined, undefined, undefined, true);

      const modRole = service.createRole(serverId, { name: 'Mod', permissions: {} });
      const vipRole = service.createRole(serverId, { name: 'VIP', permissions: {} });

      service.assignRole(serverId, 'user1', modRole.id);
      service.assignRole(serverId, 'user1', vipRole.id);

      // Mod gets view_channel override, VIP gets pin_messages override
      service.setChannelOverride(channel.id, {
        roleId: modRole.id,
        allow: { view_channel: true, manage_messages: true },
      });
      service.setChannelOverride(channel.id, {
        roleId: vipRole.id,
        allow: { view_channel: true, pin_messages: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      // Union of both overrides
      expect(perms.view_channel).toBe(true);
      expect(perms.manage_messages).toBe(true);
      expect(perms.pin_messages).toBe(true);
    });

    it('should have deny override win over allow override across different roles on same channel', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'conflict');

      const goodRole = service.createRole(serverId, { name: 'Good', permissions: {} });
      const badRole = service.createRole(serverId, { name: 'Bad', permissions: {} });

      service.assignRole(serverId, 'user1', goodRole.id);
      service.assignRole(serverId, 'user1', badRole.id);

      service.setChannelOverride(channel.id, {
        roleId: goodRole.id,
        allow: { pin_messages: true },
      });
      service.setChannelOverride(channel.id, {
        roleId: badRole.id,
        deny: { pin_messages: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      // Deny wins over allow at the same tier
      expect(perms.pin_messages).toBe(false);
    });

    it('should not apply channel overrides for roles the user does not have', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'restricted');

      const secretRole = service.createRole(serverId, { name: 'Secret', permissions: {} });
      service.setChannelOverride(channel.id, {
        roleId: secretRole.id,
        allow: { manage_channel: true },
      });

      // user1 does NOT have secretRole
      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.manage_channel).toBeUndefined();
    });
  });

  // =========================================================================
  // 4. Private channel access matrix
  // =========================================================================

  describe('private channel access matrix', () => {
    it('should enforce correct visibility for each user/role combination across public, mod-only, and admin-only channels', () => {
      service.ensureDefaultRoles(serverId);

      // Create channels
      const publicChannel = chatService.createChannel(serverId, 'public');
      const modChannel = chatService.createChannel(serverId, 'mod-only', undefined, undefined, undefined, true);
      const adminChannel = chatService.createChannel(serverId, 'admin-only', undefined, undefined, undefined, true);

      // Create roles
      const modRole = service.createRole(serverId, {
        name: 'Mod',
        permissions: { manage_messages: true },
      });
      const vipRole = service.createRole(serverId, {
        name: 'VIP',
        permissions: { pin_messages: true },
      });
      const adminRole = service.createRole(serverId, {
        name: 'ServerAdmin',
        permissions: { manage_channel: true, manage_messages: true },
      });

      // Mod role gets access to mod-only channel
      service.setChannelOverride(modChannel.id, {
        roleId: modRole.id,
        allow: { view_channel: true, send_messages: true },
      });

      // Admin role gets access to BOTH private channels
      service.setChannelOverride(modChannel.id, {
        roleId: adminRole.id,
        allow: { view_channel: true, send_messages: true },
      });
      service.setChannelOverride(adminChannel.id, {
        roleId: adminRole.id,
        allow: { view_channel: true, send_messages: true },
      });

      // Assign roles to users
      service.assignRole(serverId, 'admin_user', adminRole.id);
      service.assignRole(serverId, 'mod_user', modRole.id);
      service.assignRole(serverId, 'vip_user', vipRole.id);
      // regular_user has no custom roles (only @everyone)

      const allChannels = [publicChannel, modChannel, adminChannel];

      // admin_user: sees all 3 channels (public + both private via adminRole override)
      const adminVisible = service.filterVisibleChannels(serverId, 'admin_user', allChannels, false);
      expect(adminVisible.map(c => c.name).sort()).toEqual(['admin-only', 'mod-only', 'public']);

      // mod_user: sees public + mod-only (not admin-only)
      const modVisible = service.filterVisibleChannels(serverId, 'mod_user', allChannels, false);
      expect(modVisible.map(c => c.name).sort()).toEqual(['mod-only', 'public']);

      // vip_user: sees ONLY public (VIP has no private channel overrides)
      const vipVisible = service.filterVisibleChannels(serverId, 'vip_user', allChannels, false);
      expect(vipVisible.map(c => c.name)).toEqual(['public']);

      // regular_user: sees ONLY public (no custom roles, only @everyone)
      const regularVisible = service.filterVisibleChannels(serverId, 'regular_user', allChannels, false);
      expect(regularVisible.map(c => c.name)).toEqual(['public']);
    });

    it('should correctly handle user with multiple roles that each grant access to different private channels', () => {
      service.ensureDefaultRoles(serverId);

      const secretA = chatService.createChannel(serverId, 'secret-a', undefined, undefined, undefined, true);
      const secretB = chatService.createChannel(serverId, 'secret-b', undefined, undefined, undefined, true);

      const roleA = service.createRole(serverId, { name: 'AccessA', permissions: {} });
      const roleB = service.createRole(serverId, { name: 'AccessB', permissions: {} });

      service.setChannelOverride(secretA.id, { roleId: roleA.id, allow: { view_channel: true } });
      service.setChannelOverride(secretB.id, { roleId: roleB.id, allow: { view_channel: true } });

      // user1 has both roles, user2 has only roleA
      service.assignRole(serverId, 'user1', roleA.id);
      service.assignRole(serverId, 'user1', roleB.id);
      service.assignRole(serverId, 'user2', roleA.id);

      const allChannels = [secretA, secretB];

      const user1Visible = service.filterVisibleChannels(serverId, 'user1', allChannels, false);
      expect(user1Visible).toHaveLength(2);

      const user2Visible = service.filterVisibleChannels(serverId, 'user2', allChannels, false);
      expect(user2Visible).toHaveLength(1);
      expect(user2Visible[0].name).toBe('secret-a');
    });

    it('should require explicit channel override for private channel even if base role has view_channel', () => {
      service.ensureDefaultRoles(serverId);
      const priv = chatService.createChannel(serverId, 'lockdown', undefined, undefined, undefined, true);

      // @everyone has view_channel=true at base, but private channels require explicit override
      const perms = service.resolvePermissions(serverId, 'user1', priv.id, false);
      expect(perms.view_channel).toBe(false);
    });

    it('should let cloud owner see all private channels, user needs custom Admin role', () => {
      service.ensureDefaultRoles(serverId);
      const priv = chatService.createChannel(serverId, 'top-secret', undefined, undefined, undefined, true);

      // Owner bypasses via isOwner
      const ownerVisible = service.filterVisibleChannels(serverId, 'user1', [priv], true);
      expect(ownerVisible).toHaveLength(1);

      // User without custom Admin role cannot see private channels
      const adminNoRole = service.filterVisibleChannels(serverId, 'user2', [priv], false);
      expect(adminNoRole).toHaveLength(0);

      // User with custom Admin role can see private channels (manage_channel bypasses private check)
      const adminRole = service.createRole(serverId, { name: 'Admin', permissions: ALL_PERMISSIONS });
      service.assignRole(serverId, 'user2', adminRole.id);
      const adminWithRole = service.filterVisibleChannels(serverId, 'user2', [priv], false);
      expect(adminWithRole).toHaveLength(1);
    });
  });

  // =========================================================================
  // 5. Category-level permission overrides
  // =========================================================================

  describe('category-level permission overrides', () => {
    it('should deny send_messages at category level for @everyone', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const category = agentService.createCategory({ name: 'Read Only Zone', serverId });
      const channel = chatService.createChannel(serverId, 'announcements', undefined, undefined, undefined, false, category.id);

      // Category-level deny on send_messages for @everyone
      service.setCategoryOverride(category.id, {
        roleId: everyone.id,
        deny: { send_messages: true },
      });

      // Regular member: can view (from @everyone base) but cannot send (category deny)
      const memberPerms = service.resolvePermissions(serverId, 'regular_user', channel.id, false, category.id);
      expect(memberPerms.view_channel).toBe(true);
      expect(memberPerms.send_messages).toBe(false);
    });

    it('should have deny win over allow at the same category tier across roles', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const category = agentService.createCategory({ name: 'Restricted Zone', serverId });
      const channel = chatService.createChannel(serverId, 'mod-chat', undefined, undefined, undefined, false, category.id);

      // Category-level deny on send_messages for @everyone
      service.setCategoryOverride(category.id, {
        roleId: everyone.id,
        deny: { send_messages: true },
      });

      // Create announcer role with category-level allow override
      const announcerRole = service.createRole(serverId, { name: 'Announcer', permissions: {} });
      service.setCategoryOverride(category.id, {
        roleId: announcerRole.id,
        allow: { send_messages: true },
      });

      service.assignRole(serverId, 'announcer_user', announcerRole.id);

      // Deny from @everyone at category tier + allow from announcer at category tier -> deny wins
      const announcerPerms = service.resolvePermissions(serverId, 'announcer_user', channel.id, false, category.id);
      expect(announcerPerms.send_messages).toBe(false);
    });

    it('should let channel-level allow override a category-level deny', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const category = agentService.createCategory({ name: 'Locked Zone', serverId });
      const channel = chatService.createChannel(serverId, 'exception-channel', undefined, undefined, undefined, false, category.id);

      // Category-level deny on send_messages for @everyone
      service.setCategoryOverride(category.id, {
        roleId: everyone.id,
        deny: { send_messages: true },
      });

      // Channel-level allow on send_messages for @everyone
      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { send_messages: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false, category.id);
      // Channel-level (tier 3) overrides category-level (tier 2): allow at channel level should restore it
      expect(perms.send_messages).toBe(true);
    });

    it('should let channel-level deny override category-level allow', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const category = agentService.createCategory({ name: 'Open Zone', serverId });
      const channel = chatService.createChannel(serverId, 'locked-channel', undefined, undefined, undefined, false, category.id);

      // Category-level allow on pin_messages for @everyone
      service.setCategoryOverride(category.id, {
        roleId: everyone.id,
        allow: { pin_messages: true },
      });

      // Channel-level deny on pin_messages for @everyone
      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        deny: { pin_messages: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false, category.id);
      // Channel deny (tier 3) wins over category allow (tier 2)
      expect(perms.pin_messages).toBe(false);
    });

    it('should apply full 3-tier cascade: base role -> category override -> channel override', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const category = agentService.createCategory({ name: 'Cascade Test', serverId });
      const channel = chatService.createChannel(serverId, 'cascade-ch', undefined, undefined, undefined, false, category.id);

      // Base: @everyone has view_channel=true, send_messages=true, manage_messages=false
      // Category: deny send_messages, allow manage_messages
      service.setCategoryOverride(category.id, {
        roleId: everyone.id,
        deny: { send_messages: true },
        allow: { manage_messages: true },
      });

      // Channel: allow send_messages back, deny manage_messages
      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { send_messages: true },
        deny: { manage_messages: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false, category.id);
      // view_channel: true (base, untouched by overrides)
      expect(perms.view_channel).toBe(true);
      // send_messages: category denies it -> channel allows it back -> true
      expect(perms.send_messages).toBe(true);
      // manage_messages: category allows it -> channel denies it -> false
      expect(perms.manage_messages).toBe(false);
    });

    it('should apply category overrides from multiple roles the user has', () => {
      service.ensureDefaultRoles(serverId);
      const category = agentService.createCategory({ name: 'Multi-Role Cat', serverId });
      const channel = chatService.createChannel(serverId, 'multi', undefined, undefined, undefined, false, category.id);

      const roleA = service.createRole(serverId, { name: 'CatRoleA', permissions: {} });
      const roleB = service.createRole(serverId, { name: 'CatRoleB', permissions: {} });
      service.assignRole(serverId, 'user1', roleA.id);
      service.assignRole(serverId, 'user1', roleB.id);

      svc_setCatOverride(category.id, roleA.id, { pin_messages: true }, {});
      svc_setCatOverride(category.id, roleB.id, { manage_messages: true }, {});

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false, category.id);
      expect(perms.pin_messages).toBe(true);
      expect(perms.manage_messages).toBe(true);
    });
  });

  // Helper to reduce boilerplate for setCategoryOverride
  function svc_setCatOverride(categoryId: string, roleId: string, allow: PermissionSet, deny: PermissionSet) {
    service.setCategoryOverride(categoryId, { roleId, allow, deny });
  }

  // =========================================================================
  // 6. Agent permissions
  // =========================================================================

  describe('agent permissions', () => {
    it('should resolve agent permissions with base roles', () => {
      service.ensureDefaultRoles(serverId);

      const agent = agentService.create({ name: 'TestAgent', serverId });

      // @everyone has view_agent=false, interact_agent=false, manage_agent=false
      const perms = service.resolveAgentPermissions(serverId, 'user1', agent.id, null, false);
      expect(perms.view_agent).toBeUndefined();
      expect(perms.interact_agent).toBeUndefined();
      expect(perms.manage_agent).toBeUndefined();
    });

    it('should apply agent-level overrides', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const agent = agentService.create({ name: 'SecretAgent', serverId });

      // Deny interact_agent for @everyone on this agent
      service.setAgentOverride(agent.id, {
        roleId: everyone.id,
        deny: { interact_agent: true },
      });

      const perms = service.resolveAgentPermissions(serverId, 'user1', agent.id, null, false);
      expect(perms.view_agent).toBeUndefined(); // @everyone default is false
      expect(perms.interact_agent).toBe(false); // explicitly denied
    });

    it('should allow role override to grant agent permissions not denied by @everyone', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const agent = agentService.create({ name: 'ManagedAgent', serverId });

      // Deny interact_agent for @everyone
      service.setAgentOverride(agent.id, {
        roleId: everyone.id,
        deny: { interact_agent: true },
      });

      // Create manager role with agent override allowing interact + manage
      const managerRole = service.createRole(serverId, { name: 'AgentManager', permissions: {} });
      service.setAgentOverride(agent.id, {
        roleId: managerRole.id,
        allow: { interact_agent: true, manage_agent: true },
      });

      service.assignRole(serverId, 'manager_user', managerRole.id);

      // deny from @everyone + allow from manager at same tier -> deny wins for interact_agent
      // manage_agent: only allow, no deny -> granted
      const perms = service.resolveAgentPermissions(serverId, 'manager_user', agent.id, null, false);
      expect(perms.interact_agent).toBe(false);
      expect(perms.manage_agent).toBe(true);
    });

    it('should test hasAgentPermission for view_agent, interact_agent, manage_agent', () => {
      service.ensureDefaultRoles(serverId);

      const agent = agentService.create({ name: 'PermTestAgent', serverId });

      // Default @everyone: view_agent=false, interact_agent=false, manage_agent=false
      expect(service.hasAgentPermission(serverId, 'user1', agent.id, 'view_agent', false)).toBe(false);
      expect(service.hasAgentPermission(serverId, 'user1', agent.id, 'interact_agent', false)).toBe(false);
      expect(service.hasAgentPermission(serverId, 'user1', agent.id, 'manage_agent', false)).toBe(false);
    });

    it('should filter visible agents based on role permissions', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      // Grant view_agent to @everyone so the override-level deny test is meaningful
      service.updateRole(everyone.id, {
        permissions: { ...everyone.permissions as PermissionSet, view_agent: true },
      });

      const publicAgent = agentService.create({ name: 'PublicAgent', serverId });
      const secretAgent = agentService.create({ name: 'SecretAgent', serverId });

      // Deny view_agent for @everyone on secretAgent
      service.setAgentOverride(secretAgent.id, {
        roleId: everyone.id,
        deny: { view_agent: true },
      });

      // Create a role that can see secretAgent
      const secretRole = service.createRole(serverId, { name: 'SecretViewer', permissions: {} });
      service.setAgentOverride(secretAgent.id, {
        roleId: secretRole.id,
        allow: { view_agent: true },
      });

      service.assignRole(serverId, 'privileged_user', secretRole.id);

      const allAgents = [publicAgent, secretAgent];

      // Regular user: deny from @everyone beats base allow at agent override tier
      const regularVisible = service.filterVisibleAgents(serverId, 'regular_user', allAgents, false);
      expect(regularVisible.map(a => a.name)).toEqual(['PublicAgent']);

      // Privileged user: deny from @everyone + allow from secretRole at same tier -> deny wins
      const privilegedVisible = service.filterVisibleAgents(serverId, 'privileged_user', allAgents, false);
      expect(privilegedVisible.map(a => a.name)).toEqual(['PublicAgent']);
    });

    it('should resolve agent permissions with category-level overrides', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const category = agentService.createCategory({ name: 'Restricted Agents', serverId });
      const agent = agentService.create({ name: 'CatAgent', serverId, categoryId: category.id });

      // Category-level deny on interact_agent for @everyone
      service.setCategoryOverride(category.id, {
        roleId: everyone.id,
        deny: { interact_agent: true },
      });

      const perms = service.resolveAgentPermissions(serverId, 'user1', agent.id, category.id, false);
      expect(perms.view_agent).toBeUndefined(); // @everyone default is false
      expect(perms.interact_agent).toBe(false); // explicitly denied by category override
    });

    it('should let agent-level override win over category-level override', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const category = agentService.createCategory({ name: 'Mixed Agents', serverId });
      const agent = agentService.create({ name: 'ExceptionAgent', serverId, categoryId: category.id });

      // Category deny interact_agent
      service.setCategoryOverride(category.id, {
        roleId: everyone.id,
        deny: { interact_agent: true },
      });

      // Agent-level allow interact_agent back
      service.setAgentOverride(agent.id, {
        roleId: everyone.id,
        allow: { interact_agent: true },
      });

      const perms = service.resolveAgentPermissions(serverId, 'user1', agent.id, category.id, false);
      // Agent override (tier 3) restores interact_agent after category (tier 2) denied it
      expect(perms.interact_agent).toBe(true);
    });

    it('should return different hasAgentPermission results for different users on same agent', () => {
      service.ensureDefaultRoles(serverId);
      const agent = agentService.create({ name: 'MultiUserAgent', serverId });

      const modRole = service.createRole(serverId, { name: 'AgentMod', permissions: {} });
      service.assignRole(serverId, 'user1', modRole.id);
      service.setAgentOverride(agent.id, {
        roleId: modRole.id,
        allow: { manage_agent: true },
      });

      expect(service.hasAgentPermission(serverId, 'user1', agent.id, 'manage_agent', false)).toBe(true);
      expect(service.hasAgentPermission(serverId, 'user2', agent.id, 'manage_agent', false)).toBe(false);
    });
  });

  // =========================================================================
  // 7. Role lifecycle with user impact
  // =========================================================================

  describe('role lifecycle with user impact', () => {
    it('should grant access when role is created and assigned, update when role changes, and revoke on deletion', () => {
      service.ensureDefaultRoles(serverId);

      const privateChannel = chatService.createChannel(serverId, 'secret', undefined, undefined, undefined, true);

      // Step 1: Create role and assign to 3 users
      const specialRole = service.createRole(serverId, {
        name: 'SpecialAccess',
        permissions: { pin_messages: true },
      });
      service.setChannelOverride(privateChannel.id, {
        roleId: specialRole.id,
        allow: { view_channel: true, send_messages: true },
      });

      service.assignRole(serverId, 'user1', specialRole.id);
      service.assignRole(serverId, 'user2', specialRole.id);
      service.assignRole(serverId, 'user3', specialRole.id);

      // All 3 users should have access
      expect(service.hasPermission(serverId, 'user1', privateChannel.id, 'view_channel', false)).toBe(true);
      expect(service.hasPermission(serverId, 'user2', privateChannel.id, 'view_channel', false)).toBe(true);
      expect(service.hasPermission(serverId, 'user3', privateChannel.id, 'view_channel', false)).toBe(true);
      // All should have pin_messages from base role permission
      expect(service.hasPermission(serverId, 'user1', privateChannel.id, 'pin_messages', false)).toBe(true);

      // Step 2: Update role permissions - remove pin_messages, add manage_messages
      service.updateRole(specialRole.id, {
        permissions: { manage_messages: true },
      });

      // All users should see updated permissions
      const user1Perms = service.resolvePermissions(serverId, 'user1', privateChannel.id, false);
      expect(user1Perms.manage_messages).toBe(true);
      expect(user1Perms.pin_messages).toBeUndefined();

      const user2Perms = service.resolvePermissions(serverId, 'user2', privateChannel.id, false);
      expect(user2Perms.manage_messages).toBe(true);

      // Step 3: Delete role - cascades assignments and overrides
      service.deleteRole(specialRole.id);

      // All users should lose their custom role
      expect(service.getUserRoles(serverId, 'user1')).toHaveLength(0);
      expect(service.getUserRoles(serverId, 'user2')).toHaveLength(0);
      expect(service.getUserRoles(serverId, 'user3')).toHaveLength(0);

      // Channel overrides should be gone
      expect(service.getChannelOverrides(privateChannel.id)).toHaveLength(0);

      // All users should lose access to private channel
      expect(service.hasPermission(serverId, 'user1', privateChannel.id, 'view_channel', false)).toBe(false);
      expect(service.hasPermission(serverId, 'user2', privateChannel.id, 'view_channel', false)).toBe(false);
      expect(service.hasPermission(serverId, 'user3', privateChannel.id, 'view_channel', false)).toBe(false);
    });

    it('should not affect other role assignments when one role is deleted', () => {
      service.ensureDefaultRoles(serverId);

      const roleA = service.createRole(serverId, { name: 'RoleA', permissions: { pin_messages: true } });
      const roleB = service.createRole(serverId, { name: 'RoleB', permissions: { manage_messages: true } });

      service.assignRole(serverId, 'user1', roleA.id);
      service.assignRole(serverId, 'user1', roleB.id);

      expect(service.getUserRoles(serverId, 'user1')).toHaveLength(2);

      // Delete roleA
      service.deleteRole(roleA.id);

      // user1 should still have roleB
      const remaining = service.getUserRoles(serverId, 'user1');
      expect(remaining).toHaveLength(1);
      expect(remaining[0].name).toBe('RoleB');

      // Permissions from roleB should still work
      const channel = chatService.createChannel(serverId, 'test-ch');
      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.manage_messages).toBe(true);
      expect(perms.pin_messages).toBeUndefined(); // roleA's permission is gone
    });

    it('should cascade delete category overrides when role is deleted', () => {
      service.ensureDefaultRoles(serverId);
      const category = agentService.createCategory({ name: 'TestCat', serverId });

      const modRole = service.createRole(serverId, { name: 'Mod', permissions: {} });
      service.setCategoryOverride(category.id, {
        roleId: modRole.id,
        allow: { manage_messages: true },
      });

      expect(service.getCategoryOverrides(category.id)).toHaveLength(1);

      service.deleteRole(modRole.id);

      expect(service.getCategoryOverrides(category.id)).toHaveLength(0);
    });

    it('should cascade delete agent overrides when role is deleted', () => {
      service.ensureDefaultRoles(serverId);
      const agent = agentService.create({ name: 'TestBot', serverId });

      const modRole = service.createRole(serverId, { name: 'Mod', permissions: {} });
      service.setAgentOverride(agent.id, {
        roleId: modRole.id,
        allow: { manage_agent: true },
      });

      expect(service.getAgentOverrides(agent.id)).toHaveLength(1);

      service.deleteRole(modRole.id);

      expect(service.getAgentOverrides(agent.id)).toHaveLength(0);
    });

    it('should cascade delete channel overrides when role is deleted', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      const modRole = service.createRole(serverId, { name: 'Mod', permissions: {} });
      service.setChannelOverride(channel.id, {
        roleId: modRole.id,
        allow: { manage_messages: true },
      });

      expect(service.getChannelOverrides(channel.id)).toHaveLength(1);

      service.deleteRole(modRole.id);

      expect(service.getChannelOverrides(channel.id)).toHaveLength(0);
    });

    it('should cascade delete user assignments across multiple users when role is deleted', () => {
      service.ensureDefaultRoles(serverId);

      const modRole = service.createRole(serverId, { name: 'Mod', permissions: {} });
      service.assignRole(serverId, 'user1', modRole.id);
      service.assignRole(serverId, 'user2', modRole.id);
      service.assignRole(serverId, 'user3', modRole.id);

      expect(service.getUsersWithRole(modRole.id)).toHaveLength(3);

      service.deleteRole(modRole.id);

      expect(service.getUserRoles(serverId, 'user1')).toHaveLength(0);
      expect(service.getUserRoles(serverId, 'user2')).toHaveLength(0);
      expect(service.getUserRoles(serverId, 'user3')).toHaveLength(0);
    });

    it('should not allow deleting the @everyone role', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      expect(() => service.deleteRole(everyone.id)).toThrow('Cannot delete the @everyone role');
    });
  });

  // =========================================================================
  // 8. Removing a role from a user (unassignRole)
  // =========================================================================

  describe('removing a role from a user changes effective permissions', () => {
    it('should lose base permissions when role is unassigned', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      const modRole = service.createRole(serverId, {
        name: 'Mod',
        permissions: { manage_messages: true },
      });
      service.assignRole(serverId, 'user1', modRole.id);

      // Before
      expect(service.resolvePermissions(serverId, 'user1', channel.id, false).manage_messages).toBe(true);

      // Unassign
      service.unassignRole(serverId, 'user1', modRole.id);

      // After
      expect(service.resolvePermissions(serverId, 'user1', channel.id, false).manage_messages).toBeUndefined();
    });

    it('should lose access to private channel when role with view override is unassigned', () => {
      service.ensureDefaultRoles(serverId);
      const priv = chatService.createChannel(serverId, 'private', undefined, undefined, undefined, true);

      const vipRole = service.createRole(serverId, { name: 'VIP', permissions: {} });
      service.assignRole(serverId, 'user1', vipRole.id);
      service.setChannelOverride(priv.id, {
        roleId: vipRole.id,
        allow: { view_channel: true },
      });

      expect(service.filterVisibleChannels(serverId, 'user1', [priv], false)).toHaveLength(1);

      service.unassignRole(serverId, 'user1', vipRole.id);

      expect(service.filterVisibleChannels(serverId, 'user1', [priv], false)).toHaveLength(0);
    });

    it('should retain permissions from remaining roles when one role is removed', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      const roleA = service.createRole(serverId, {
        name: 'RoleA',
        permissions: { manage_messages: true },
      });
      const roleB = service.createRole(serverId, {
        name: 'RoleB',
        permissions: { pin_messages: true },
      });

      service.assignRole(serverId, 'user1', roleA.id);
      service.assignRole(serverId, 'user1', roleB.id);

      // Remove roleA
      service.unassignRole(serverId, 'user1', roleA.id);

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.manage_messages).toBeUndefined(); // lost from roleA
      expect(perms.pin_messages).toBe(true); // retained from roleB
    });

    it('should handle assign/unassign/reassign cycle correctly', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      const role = service.createRole(serverId, { name: 'Flipflop', permissions: { pin_messages: true } });

      service.assignRole(serverId, 'user1', role.id);
      expect(service.hasPermission(serverId, 'user1', channel.id, 'pin_messages', false)).toBe(true);

      service.unassignRole(serverId, 'user1', role.id);
      expect(service.hasPermission(serverId, 'user1', channel.id, 'pin_messages', false)).toBe(false);

      service.assignRole(serverId, 'user1', role.id);
      expect(service.hasPermission(serverId, 'user1', channel.id, 'pin_messages', false)).toBe(true);
    });
  });

  // =========================================================================
  // 9. @everyone baseline and role updates
  // =========================================================================

  describe('@everyone baseline and role updates', () => {
    it('should provide baseline permissions to all users even with no custom role', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      for (const userId of ['a', 'b', 'c', 'd', 'e']) {
        const perms = service.resolvePermissions(serverId, userId, channel.id, false);
        expect(perms.view_channel).toBe(true);
        expect(perms.send_messages).toBe(true);
        expect(perms.view_agent).toBeUndefined(); // Locked down by default
        expect(perms.interact_agent).toBeUndefined(); // Locked down by default
        expect(perms.manage_channel).toBeUndefined();
      }
    });

    it('should reflect updated @everyone permissions immediately for all users', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const everyone = service.getEveryoneRole(serverId)!;

      // Before
      expect(service.resolvePermissions(serverId, 'user1', channel.id, false).pin_messages).toBeUndefined();

      // Update @everyone to add pin_messages
      service.updateRole(everyone.id, {
        permissions: { ...DEFAULT_EVERYONE_PERMISSIONS, pin_messages: true },
      });

      // After: all users get pin_messages
      expect(service.resolvePermissions(serverId, 'user1', channel.id, false).pin_messages).toBe(true);
      expect(service.resolvePermissions(serverId, 'user2', channel.id, false).pin_messages).toBe(true);
    });

    it('should reflect updated custom role permissions immediately for all assigned users', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');

      const modRole = service.createRole(serverId, {
        name: 'Mod',
        permissions: { manage_messages: true },
      });
      service.assignRole(serverId, 'user1', modRole.id);
      service.assignRole(serverId, 'user2', modRole.id);

      // Both have manage_messages
      expect(service.resolvePermissions(serverId, 'user1', channel.id, false).manage_messages).toBe(true);
      expect(service.resolvePermissions(serverId, 'user2', channel.id, false).manage_messages).toBe(true);

      // Update role: swap manage_messages for pin_messages
      service.updateRole(modRole.id, {
        permissions: { pin_messages: true },
      });

      const u1 = service.resolvePermissions(serverId, 'user1', channel.id, false);
      const u2 = service.resolvePermissions(serverId, 'user2', channel.id, false);

      expect(u1.manage_messages).toBeUndefined();
      expect(u1.pin_messages).toBe(true);
      expect(u2.manage_messages).toBeUndefined();
      expect(u2.pin_messages).toBe(true);
    });
  });

  // =========================================================================
  // 10. Cloud role bypass tests
  // =========================================================================

  describe('cloud role bypass', () => {
    it('should give owner ALL_PERMISSIONS on any channel regardless of custom roles', () => {
      service.ensureDefaultRoles(serverId);
      const privateChannel = chatService.createChannel(serverId, 'top-secret', undefined, undefined, undefined, true);

      const perms = service.resolvePermissions(serverId, 'owner_user', privateChannel.id, true);

      for (const [key] of Object.entries(ALL_PERMISSIONS)) {
        expect(perms[key as PermissionFlag]).toBe(true);
      }
    });

    it('should give user with Admin server role ALL_PERMISSIONS on any channel', () => {
      service.ensureDefaultRoles(serverId);
      const privateChannel = chatService.createChannel(serverId, 'admin-test', undefined, undefined, undefined, true);

      // Create and assign the Admin server role (which has ALL_PERMISSIONS)
      const adminRole = service.createRole(serverId, { name: 'Admin', permissions: ALL_PERMISSIONS });
      service.assignRole(serverId, 'admin_user', adminRole.id);

      const perms = service.resolvePermissions(serverId, 'admin_user', privateChannel.id, false);

      for (const [key] of Object.entries(ALL_PERMISSIONS)) {
        expect(perms[key as PermissionFlag]).toBe(true);
      }
    });

    it('should show ALL channels to owner via filterVisibleChannels', () => {
      service.ensureDefaultRoles(serverId);
      const pub = chatService.createChannel(serverId, 'public');
      const priv1 = chatService.createChannel(serverId, 'private1', undefined, undefined, undefined, true);
      const priv2 = chatService.createChannel(serverId, 'private2', undefined, undefined, undefined, true);

      const visible = service.filterVisibleChannels(serverId, 'owner_user', [pub, priv1, priv2], true);
      expect(visible).toHaveLength(3);
    });

    it('should show ALL channels to user with Admin server role via filterVisibleChannels', () => {
      service.ensureDefaultRoles(serverId);
      const pub = chatService.createChannel(serverId, 'public');
      const priv1 = chatService.createChannel(serverId, 'private1', undefined, undefined, undefined, true);
      const priv2 = chatService.createChannel(serverId, 'private2', undefined, undefined, undefined, true);

      // Create and assign the Admin server role (which has ALL_PERMISSIONS including manage_channel)
      const adminRole = service.createRole(serverId, { name: 'Admin', permissions: ALL_PERMISSIONS });
      service.assignRole(serverId, 'admin_user', adminRole.id);

      const visible = service.filterVisibleChannels(serverId, 'admin_user', [pub, priv1, priv2], false);
      expect(visible).toHaveLength(3);
    });

    it('should show ALL agents to owner via filterVisibleAgents', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const agent1 = agentService.create({ name: 'Agent1', serverId });
      const agent2 = agentService.create({ name: 'Agent2', serverId });

      service.setAgentOverride(agent2.id, {
        roleId: everyone.id,
        deny: { view_agent: true },
      });

      const visible = service.filterVisibleAgents(serverId, 'owner_user', [agent1, agent2], true);
      expect(visible).toHaveLength(2);
    });

    it('should show ALL agents to user with Admin server role via filterVisibleAgents', () => {
      service.ensureDefaultRoles(serverId);
      const everyone = service.getEveryoneRole(serverId)!;

      const agent1 = agentService.create({ name: 'Agent1', serverId });
      const agent2 = agentService.create({ name: 'Agent2', serverId });

      service.setAgentOverride(agent2.id, {
        roleId: everyone.id,
        deny: { view_agent: true },
      });

      // Create and assign the Admin server role (which has ALL_PERMISSIONS)
      const adminRole = service.createRole(serverId, { name: 'Admin', permissions: ALL_PERMISSIONS });
      service.assignRole(serverId, 'admin_user', adminRole.id);

      const visible = service.filterVisibleAgents(serverId, 'admin_user', [agent1, agent2], false);
      expect(visible).toHaveLength(2);
    });

    it('should restrict member to only public channels when no custom roles', () => {
      service.ensureDefaultRoles(serverId);
      const pub = chatService.createChannel(serverId, 'public');
      const priv = chatService.createChannel(serverId, 'private', undefined, undefined, undefined, true);

      const visible = service.filterVisibleChannels(serverId, 'member_user', [pub, priv], false);
      expect(visible).toHaveLength(1);
      expect(visible[0].name).toBe('public');
    });

    it('should restrict non-owner to only public channels when no custom roles', () => {
      service.ensureDefaultRoles(serverId);
      const pub = chatService.createChannel(serverId, 'public');
      const priv = chatService.createChannel(serverId, 'private', undefined, undefined, undefined, true);

      const visible = service.filterVisibleChannels(serverId, 'viewer_user', [pub, priv], false);
      expect(visible).toHaveLength(1);
      expect(visible[0].name).toBe('public');
    });

    it('should bypass even if channel denies everything for @everyone when user is owner', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'locked');
      const everyone = service.getEveryoneRole(serverId)!;

      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        deny: { view_channel: true, send_messages: true, manage_channel: true },
      });

      const ownerPerms = service.resolvePermissions(serverId, 'user1', channel.id, true);
      expect(ownerPerms.view_channel).toBe(true);
      expect(ownerPerms.send_messages).toBe(true);
      expect(ownerPerms.manage_channel).toBe(true);
    });
  });

  // =========================================================================
  // 11. Server isolation for permission resolution
  // =========================================================================

  describe('server isolation for permission resolution', () => {
    it('should resolve permissions independently per server', () => {
      const server2 = 'ws_server2';
      service.ensureDefaultRoles(serverId);
      service.ensureDefaultRoles(server2);

      const ch1 = chatService.createChannel(serverId, 'ch1');
      const ch2 = chatService.createChannel(server2, 'ch2');

      const modRole1 = service.createRole(serverId, {
        name: 'Mod',
        permissions: { manage_messages: true },
      });
      const modRole2 = service.createRole(server2, {
        name: 'Mod',
        permissions: { manage_channel: true },
      });

      service.assignRole(serverId, 'user1', modRole1.id);
      service.assignRole(server2, 'user1', modRole2.id);

      // Server1: manage_messages but not manage_channel
      const perms1 = service.resolvePermissions(serverId, 'user1', ch1.id, false);
      expect(perms1.manage_messages).toBe(true);
      expect(perms1.manage_channel).toBeUndefined();

      // Server2: manage_channel but not manage_messages
      const perms2 = service.resolvePermissions(server2, 'user1', ch2.id, false);
      expect(perms2.manage_channel).toBe(true);
      expect(perms2.manage_messages).toBeUndefined();
    });
  });

  // =========================================================================
  // 12. Edge cases
  // =========================================================================

  describe('edge cases', () => {
    it('should handle user with no custom roles (only @everyone base permissions)', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'general');

      const roles = service.getUserRoles(serverId, 'no_roles_user');
      expect(roles).toHaveLength(0);

      const perms = service.resolvePermissions(serverId, 'no_roles_user', channel.id, false);
      expect(perms.view_channel).toBe(true);
      expect(perms.send_messages).toBe(true);
      expect(perms.manage_channel).toBeUndefined();
    });

    it('should handle user with 10+ roles assigned', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'multi-role-test');

      const permFlags: PermissionFlag[] = [
        'manage_messages', 'manage_channel', 'mention_everyone', 'pin_messages',
        'manage_agent', 'delete_agent', 'manage_category',
      ];

      const createdRoles = [];
      for (let i = 0; i < 12; i++) {
        const perms: PermissionSet = {};
        if (i < permFlags.length) {
          perms[permFlags[i]] = true;
        }
        const role = service.createRole(serverId, {
          name: `Role${i}`,
          position: i + 2,
          permissions: perms,
        });
        createdRoles.push(role);
        service.assignRole(serverId, 'mega_user', role.id);
      }

      const userRoles = service.getUserRoles(serverId, 'mega_user');
      expect(userRoles).toHaveLength(12);

      const resolved = service.resolvePermissions(serverId, 'mega_user', channel.id, false);
      expect(resolved.view_channel).toBe(true);
      expect(resolved.send_messages).toBe(true);
      expect(resolved.manage_messages).toBe(true);
      expect(resolved.manage_channel).toBe(true);
      expect(resolved.mention_everyone).toBe(true);
      expect(resolved.pin_messages).toBe(true);
      expect(resolved.manage_agent).toBe(true);
      expect(resolved.delete_agent).toBe(true);
      expect(resolved.manage_category).toBe(true);
    });

    it('should handle role with ALL permissions', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'all-perms');

      const superRole = service.createRole(serverId, {
        name: 'SuperRole',
        permissions: { ...ALL_PERMISSIONS },
      });
      service.assignRole(serverId, 'super_user', superRole.id);

      const perms = service.resolvePermissions(serverId, 'super_user', channel.id, false);
      for (const [key] of Object.entries(ALL_PERMISSIONS)) {
        expect(perms[key as PermissionFlag]).toBe(true);
      }
    });

    it('should handle role with NO permissions (empty set)', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'no-perms');

      const emptyRole = service.createRole(serverId, {
        name: 'EmptyRole',
        permissions: {},
      });
      service.assignRole(serverId, 'empty_user', emptyRole.id);

      // Should still get @everyone permissions (empty role adds nothing)
      const perms = service.resolvePermissions(serverId, 'empty_user', channel.id, false);
      expect(perms.view_channel).toBe(true);
      expect(perms.send_messages).toBe(true);
      expect(perms.manage_channel).toBeUndefined();
    });

    it('should correctly resolve channel with overrides for multiple roles (union allows, then deny wins)', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'complex-overrides');

      const roleA = service.createRole(serverId, { name: 'RoleA', permissions: {} });
      const roleB = service.createRole(serverId, { name: 'RoleB', permissions: {} });
      const roleC = service.createRole(serverId, { name: 'RoleC', permissions: {} });

      // RoleA: allow pin_messages, deny manage_messages
      service.setChannelOverride(channel.id, {
        roleId: roleA.id,
        allow: { pin_messages: true },
        deny: { manage_messages: true },
      });

      // RoleB: allow manage_messages, allow mention_everyone
      service.setChannelOverride(channel.id, {
        roleId: roleB.id,
        allow: { manage_messages: true, mention_everyone: true },
      });

      // RoleC: deny pin_messages
      service.setChannelOverride(channel.id, {
        roleId: roleC.id,
        deny: { pin_messages: true },
      });

      service.assignRole(serverId, 'complex_user', roleA.id);
      service.assignRole(serverId, 'complex_user', roleB.id);
      service.assignRole(serverId, 'complex_user', roleC.id);

      const perms = service.resolvePermissions(serverId, 'complex_user', channel.id, false);

      // pin_messages: allow from RoleA + deny from RoleC -> deny wins
      expect(perms.pin_messages).toBe(false);

      // manage_messages: allow from RoleB + deny from RoleA -> deny wins
      expect(perms.manage_messages).toBe(false);

      // mention_everyone: allow from RoleB, no deny -> allowed
      expect(perms.mention_everyone).toBe(true);
    });

    it('should handle override for a role the user does NOT have', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'override-mismatch');

      const unassignedRole = service.createRole(serverId, { name: 'Unassigned', permissions: {} });

      service.setChannelOverride(channel.id, {
        roleId: unassignedRole.id,
        allow: { manage_channel: true },
      });

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.manage_channel).toBeUndefined();
    });

    it('should handle resolvePermissions on a non-existent channel gracefully', () => {
      service.ensureDefaultRoles(serverId);

      const perms = service.resolvePermissions(serverId, 'user1', 'ch_nonexistent', false);
      expect(perms.view_channel).toBe(true);
      expect(perms.send_messages).toBe(true);
    });

    it('should handle private channel with deny on view_channel via channel override', () => {
      service.ensureDefaultRoles(serverId);

      const priv = chatService.createChannel(serverId, 'ultra-secret', undefined, undefined, undefined, true);
      const role = service.createRole(serverId, { name: 'Tease', permissions: {} });

      // Allow AND deny view_channel in same override
      service.setChannelOverride(priv.id, {
        roleId: role.id,
        allow: { view_channel: true },
        deny: { view_channel: true },
      });

      service.assignRole(serverId, 'teased_user', role.id);

      const perms = service.resolvePermissions(serverId, 'teased_user', priv.id, false);
      expect(perms.view_channel).toBe(false);
    });

    it('should properly handle permission with explicitly false values in role permissions', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'explicit-false');

      const role = service.createRole(serverId, {
        name: 'ExplicitFalse',
        permissions: { manage_channel: false, pin_messages: true },
      });
      service.assignRole(serverId, 'user1', role.id);

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      // manage_channel: false in role permissions should NOT set it to true (code checks `if (val)`)
      expect(perms.manage_channel).toBeUndefined();
      expect(perms.pin_messages).toBe(true);
    });

    it('should handle the same role assigned to many users and getUsersWithRole returns all', () => {
      const sharedRole = service.createRole(serverId, { name: 'SharedRole' });

      const userIds = Array.from({ length: 20 }, (_, i) => `batch_user_${i}`);
      for (const uid of userIds) {
        service.assignRole(serverId, uid, sharedRole.id);
      }

      const usersWithRole = service.getUsersWithRole(sharedRole.id);
      expect(usersWithRole).toHaveLength(20);
      for (const uid of userIds) {
        expect(usersWithRole).toContain(uid);
      }
    });

    it('should handle idempotent role assignment (assigning same role twice)', () => {
      service.ensureDefaultRoles(serverId);
      const role = service.createRole(serverId, { name: 'Mod', permissions: {} });

      const a1 = service.assignRole(serverId, 'user1', role.id);
      const a2 = service.assignRole(serverId, 'user1', role.id);

      expect(a1.id).toBe(a2.id);
      expect(service.getUserRoles(serverId, 'user1')).toHaveLength(1);
    });

    it('should handle no default roles bootstrapped - empty permissions', () => {
      // Do NOT call ensureDefaultRoles
      const channel = chatService.createChannel(serverId, 'test');

      const perms = service.resolvePermissions(serverId, 'user1', channel.id, false);
      expect(perms.view_channel).toBeUndefined();
      expect(perms.send_messages).toBeUndefined();
    });

    it('should handle upsert on channel override (replace existing)', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const everyone = service.getEveryoneRole(serverId)!;

      // First set
      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { pin_messages: true },
      });
      expect(service.getChannelOverrides(channel.id)).toHaveLength(1);
      expect(service.getChannelOverrides(channel.id)[0].allow.pin_messages).toBe(true);

      // Upsert - should replace
      service.setChannelOverride(channel.id, {
        roleId: everyone.id,
        allow: { manage_messages: true },
      });
      expect(service.getChannelOverrides(channel.id)).toHaveLength(1);
      expect(service.getChannelOverrides(channel.id)[0].allow.manage_messages).toBe(true);
      expect(service.getChannelOverrides(channel.id)[0].allow.pin_messages).toBeUndefined();
    });

    it('should handle upsert on agent override (replace existing)', () => {
      service.ensureDefaultRoles(serverId);
      const agent = agentService.create({ name: 'TestBot', serverId });
      const everyone = service.getEveryoneRole(serverId)!;

      service.setAgentOverride(agent.id, {
        roleId: everyone.id,
        allow: { manage_agent: true },
      });
      expect(service.getAgentOverrides(agent.id)[0].allow.manage_agent).toBe(true);

      // Upsert
      service.setAgentOverride(agent.id, {
        roleId: everyone.id,
        allow: { delete_agent: true },
      });
      expect(service.getAgentOverrides(agent.id)).toHaveLength(1);
      expect(service.getAgentOverrides(agent.id)[0].allow.delete_agent).toBe(true);
      expect(service.getAgentOverrides(agent.id)[0].allow.manage_agent).toBeUndefined();
    });

    it('should handle remove operations returning false for non-existent overrides', () => {
      service.ensureDefaultRoles(serverId);
      const channel = chatService.createChannel(serverId, 'test');
      const agent = agentService.create({ name: 'TestBot', serverId });
      const category = agentService.createCategory({ name: 'TestCat', serverId });

      expect(service.removeChannelOverride(channel.id, 'role_fake')).toBe(false);
      expect(service.removeAgentOverride(agent.id, 'role_fake')).toBe(false);
      expect(service.removeCategoryOverride(category.id, 'role_fake')).toBe(false);
    });
  });
});
