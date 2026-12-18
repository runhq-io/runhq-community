/**
 * Comprehensive Roles HTTP API Tests
 *
 * Tests all role-related HTTP endpoints with different cloud roles (owner, member, viewer).
 * Only the owner has god-mode bypass; everyone else uses @everyone + custom roles.
 * Simulates real multi-user scenarios: invite → assign roles → verify access.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHttpServer } from './server.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import { RoleService } from '../services/RoleService.js';
import { ChannelService } from '../services/ChannelService.js';
import { AgentService } from '../services/AgentService.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import type { Config } from '../config.js';
import type { ServerRole } from '@runhq/server-protocol';
import { unconfiguredTaskStore } from '../edition/testing/testEdition.js';

// =============================================================================
// Test Helpers
// =============================================================================

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test123',
    serverName: 'Test Server',
    authMode: 'cloud',
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: './data',
    apiUrl: null,
    anthropicApiKey: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    version: '0.1.0',
    flags: { WORKFLOWS_V1: false },
    workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
    ...overrides,
  };
}

/**
 * Creates a mock auth service that returns different cloud roles based on token.
 * Token format: "user_{userId}_{role}" e.g. "user_alice_owner"
 * Sets isOwner: true when role is 'owner', false otherwise.
 */
function createMockAuth(): AuthService {
  return {
    mode: 'cloud',
    networkRefusal: () => null,
    async authenticate(token: string | undefined): Promise<AuthResult> {
      if (!token) return { success: false, error: 'Token required' };
      const parts = token.split('_');
      if (parts.length < 3 || parts[0] !== 'user') {
        return { success: false, error: 'Invalid token format' };
      }
      const userId = parts[1];
      const cloudRole = parts.slice(2).join('_');
      return {
        success: true,
        userId,
        userName: userId,
        userEmail: `${userId}@test.com`,
        isOwner: cloudRole === 'owner',
      };
    },
  };
}

/** Shorthand for auth headers */
function authHeader(token: string) {
  return { Authorization: `Bearer ${token}` };
}
function jsonHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

// Token constants for different users/roles
const OWNER = 'user_alice_owner';
const ADMIN = 'user_bob_admin';
const MEMBER = 'user_charlie_member';
const VIEWER = 'user_dave_viewer';
const MEMBER2 = 'user_eve_member';
const MEMBER3 = 'user_frank_member';

// =============================================================================
// Tests
// =============================================================================

describe('Roles HTTP API', () => {
  let config: Config;
  let app: ReturnType<typeof createHttpServer>;
  let roleCallbacks: { role: ServerRole | null; action: string | null };
  let assignmentCallbacks: { userId: string | null; roleId: string | null; action: string | null };

  beforeEach(() => {
    config = createTestConfig({ authMode: 'cloud' });
    initDb({ path: ':memory:' });

    roleCallbacks = { role: null, action: null };
    assignmentCallbacks = { userId: null, roleId: null, action: null };

    // Bootstrap default roles (@everyone + Admin) like the real server does at startup
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);

    const eventBus = new ServerEventBus();
    eventBus.on('role:change', (role, action) => {
      roleCallbacks.role = role;
      roleCallbacks.action = action;
    });
    eventBus.on('role:assignment', (userId, roleId, action) => {
      assignmentCallbacks.userId = userId;
      assignmentCallbacks.roleId = roleId;
      assignmentCallbacks.action = action;
    });

    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth: createMockAuth(),
      channelService,
      agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db),
      roleService,
      eventBus,
    });
  });

  afterEach(() => {
    closeDb();
  });

  // ===========================================================================
  // Authentication — unauthenticated requests
  // ===========================================================================

  describe('authentication', () => {
    it('should reject unauthenticated requests to GET /api/roles', async () => {
      const res = await app.request('/api/roles');
      expect(res.status).toBe(401);
    });

    it('should reject unauthenticated requests to POST /api/roles', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test' }),
      });
      expect(res.status).toBe(401);
    });

    it('should reject invalid tokens', async () => {
      const res = await app.request('/api/roles', {
        headers: { Authorization: 'Bearer garbage_token' },
      });
      expect(res.status).toBe(401);
    });
  });

  // ===========================================================================
  // GET /api/roles — List roles
  // ===========================================================================

  describe('GET /api/roles', () => {
    it('should return empty roles for a fresh server (all cloud roles)', async () => {
      for (const token of [OWNER, ADMIN, MEMBER, VIEWER]) {
        const res = await app.request('/api/roles', { headers: authHeader(token) });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.data.roles).toBeInstanceOf(Array);
        expect(body.data.userRoles).toBeInstanceOf(Array);
      }
    });

    it('should return default roles (bootstrapped at startup)', async () => {
      const res = await app.request('/api/roles', { headers: authHeader(MEMBER) });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.roles.length).toBeGreaterThanOrEqual(1);

      const everyone = body.data.roles.find((r: any) => r.isEveryone);
      expect(everyone).toBeDefined();
      expect(everyone.name).toBe('@everyone');
    });

    it('should be accessible to all authenticated users including viewers', async () => {
      const res = await app.request('/api/roles', { headers: authHeader(VIEWER) });
      expect(res.status).toBe(200);
    });
  });

  // ===========================================================================
  // POST /api/roles — Create role
  // ===========================================================================

  describe('POST /api/roles', () => {
    it('owner should create a role', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Moderator', color: '#3498db' }),
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.name).toBe('Moderator');
      expect(body.data.color).toBe('#3498db');
      expect(body.data.id).toMatch(/^role_/);

      // Verify callback was triggered
      expect(roleCallbacks.action).toBe('created');
      expect(roleCallbacks.role!.name).toBe('Moderator');
    });

    it('admin (non-owner) should NOT create a role (403)', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(ADMIN),
        body: JSON.stringify({ name: 'VIP', color: '#ffaa00' }),
      });
      expect(res.status).toBe(403);
    });

    it('member should NOT create a role (403)', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(MEMBER),
        body: JSON.stringify({ name: 'Hacker' }),
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Permission denied');
    });

    it('viewer should NOT create a role (403)', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(VIEWER),
        body: JSON.stringify({ name: 'Hacker' }),
      });
      expect(res.status).toBe(403);
    });

    it('should create role with permissions', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({
          name: 'Mod',
          permissions: { manage_messages: true, pin_messages: true, view_channel: true },
        }),
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.permissions.manage_messages).toBe(true);
      expect(body.data.permissions.pin_messages).toBe(true);
    });

    it('should create multiple roles', async () => {
      await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Mod', color: '#3498db' }),
      });
      await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'VIP', color: '#f1c40f' }),
      });
      await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Muted', color: '#95a5a6' }),
      });

      const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
      const body = await listRes.json();
      const names = body.data.roles.map((r: any) => r.name);
      expect(names).toContain('Mod');
      expect(names).toContain('VIP');
      expect(names).toContain('Muted');
    });
  });

  // ===========================================================================
  // PATCH /api/roles/:roleId — Update role
  // ===========================================================================

  describe('PATCH /api/roles/:roleId', () => {
    let roleId: string;

    beforeEach(async () => {
      const res = await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'TestRole', color: '#111111' }),
      });
      const body = await res.json();
      roleId = body.data.id;
    });

    it('owner should update role name', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'PATCH',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.name).toBe('Renamed');
      expect(roleCallbacks.action).toBe('updated');
    });

    it('owner should update role color', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'PATCH',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ color: '#ff0000' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.color).toBe('#ff0000');
    });

    it('owner should update role permissions', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'PATCH',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ permissions: { manage_channel: true, manage_messages: true } }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.permissions.manage_channel).toBe(true);
      expect(body.data.permissions.manage_messages).toBe(true);
    });

    it('admin (non-owner) should NOT update role (403)', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'PATCH',
        headers: jsonHeaders(ADMIN),
        body: JSON.stringify({ name: 'Hacked' }),
      });
      expect(res.status).toBe(403);
    });

    it('member should NOT update role (403)', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'PATCH',
        headers: jsonHeaders(MEMBER),
        body: JSON.stringify({ name: 'Hacked' }),
      });
      expect(res.status).toBe(403);
    });

    it('viewer should NOT update role (403)', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'PATCH',
        headers: jsonHeaders(VIEWER),
        body: JSON.stringify({ name: 'Hacked' }),
      });
      expect(res.status).toBe(403);
    });

    it('should return 404 for non-existent role', async () => {
      const res = await app.request('/api/roles/role_nonexistent', {
        method: 'PATCH',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Ghost' }),
      });
      expect(res.status).toBe(404);
    });
  });

  // ===========================================================================
  // DELETE /api/roles/:roleId — Delete role
  // ===========================================================================

  describe('DELETE /api/roles/:roleId', () => {
    let roleId: string;

    beforeEach(async () => {
      const res = await app.request('/api/roles', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Deletable' }),
      });
      const body = await res.json();
      roleId = body.data.id;
    });

    it('owner should delete a role', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'DELETE',
        headers: authHeader(OWNER),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(roleCallbacks.action).toBe('deleted');
    });

    it('admin (non-owner) should NOT delete a role (403)', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'DELETE',
        headers: authHeader(ADMIN),
      });
      expect(res.status).toBe(403);
    });

    it('member should NOT delete a role (403)', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'DELETE',
        headers: authHeader(MEMBER),
      });
      expect(res.status).toBe(403);
    });

    it('viewer should NOT delete a role (403)', async () => {
      const res = await app.request(`/api/roles/${roleId}`, {
        method: 'DELETE',
        headers: authHeader(VIEWER),
      });
      expect(res.status).toBe(403);
    });

    it('should return 404 for non-existent role', async () => {
      const res = await app.request('/api/roles/role_ghost', {
        method: 'DELETE',
        headers: authHeader(OWNER),
      });
      expect(res.status).toBe(404);
    });

    it('should not allow deleting @everyone role', async () => {
      const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
      const roles = (await listRes.json()).data.roles;
      const everyone = roles.find((r: any) => r.isEveryone);
      expect(everyone).toBeDefined();

      const res = await app.request(`/api/roles/${everyone.id}`, {
        method: 'DELETE',
        headers: authHeader(OWNER),
      });
      expect(res.status).toBe(400);
    });

    it('deleted role should no longer appear in role list', async () => {
      await app.request(`/api/roles/${roleId}`, {
        method: 'DELETE',
        headers: authHeader(OWNER),
      });

      const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
      const body = await listRes.json();
      const found = body.data.roles.find((r: any) => r.id === roleId);
      expect(found).toBeUndefined();
    });
  });

  // ===========================================================================
  // POST /api/roles/reorder — Reorder roles
  // ===========================================================================

  describe('POST /api/roles/reorder', () => {
    let role1Id: string;
    let role2Id: string;
    let role3Id: string;

    beforeEach(async () => {
      const r1 = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'First', position: 0 }),
      });
      role1Id = (await r1.json()).data.id;

      const r2 = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Second', position: 1 }),
      });
      role2Id = (await r2.json()).data.id;

      const r3 = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Third', position: 2 }),
      });
      role3Id = (await r3.json()).data.id;
    });

    it('owner should reorder roles', async () => {
      const res = await app.request('/api/roles/reorder', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ roleIds: [role3Id, role1Id, role2Id] }),
      });
      expect(res.status).toBe(200);

      // Verify order — filter to only the test roles (exclude default @everyone)
      const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
      const allRoles = (await listRes.json()).data.roles;
      const testRoles = allRoles
        .filter((r: any) => [role1Id, role2Id, role3Id].includes(r.id))
        .sort((a: any, b: any) => a.position - b.position);
      expect(testRoles[0].id).toBe(role3Id);
      expect(testRoles[1].id).toBe(role1Id);
      expect(testRoles[2].id).toBe(role2Id);
    });

    it('admin (non-owner) should NOT reorder roles (403)', async () => {
      const res = await app.request('/api/roles/reorder', {
        method: 'POST',
        headers: jsonHeaders(ADMIN),
        body: JSON.stringify({ roleIds: [role2Id, role3Id, role1Id] }),
      });
      expect(res.status).toBe(403);
    });

    it('member should NOT reorder roles (403)', async () => {
      const res = await app.request('/api/roles/reorder', {
        method: 'POST',
        headers: jsonHeaders(MEMBER),
        body: JSON.stringify({ roleIds: [role3Id, role1Id, role2Id] }),
      });
      expect(res.status).toBe(403);
    });

    it('should reject non-array roleIds', async () => {
      const res = await app.request('/api/roles/reorder', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ roleIds: 'not-an-array' }),
      });
      expect(res.status).toBe(400);
    });
  });

  // ===========================================================================
  // POST/DELETE /api/roles/:roleId/members/:userId — Assign/Unassign role
  // ===========================================================================

  describe('role assignment', () => {
    let modRoleId: string;
    let vipRoleId: string;

    beforeEach(async () => {
      const r1 = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Mod', permissions: { manage_messages: true } }),
      });
      modRoleId = (await r1.json()).data.id;

      const r2 = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'VIP', permissions: { pin_messages: true } }),
      });
      vipRoleId = (await r2.json()).data.id;
    });

    describe('POST /api/roles/:roleId/members/:userId (assign)', () => {
      it('owner should assign a role to a member', async () => {
        const res = await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'POST',
          headers: authHeader(OWNER),
        });
        expect(res.status).toBe(200);
        expect((await res.json()).success).toBe(true);
        expect(assignmentCallbacks.action).toBe('assigned');
        expect(assignmentCallbacks.userId).toBe('charlie');
        expect(assignmentCallbacks.roleId).toBe(modRoleId);
      });

      it('admin (non-owner) should NOT assign roles (403)', async () => {
        const res = await app.request(`/api/roles/${vipRoleId}/members/charlie`, {
          method: 'POST',
          headers: authHeader(ADMIN),
        });
        expect(res.status).toBe(403);
      });

      it('member should NOT assign roles (403)', async () => {
        const res = await app.request(`/api/roles/${modRoleId}/members/dave`, {
          method: 'POST',
          headers: authHeader(MEMBER),
        });
        expect(res.status).toBe(403);
      });

      it('viewer should NOT assign roles (403)', async () => {
        const res = await app.request(`/api/roles/${modRoleId}/members/dave`, {
          method: 'POST',
          headers: authHeader(VIEWER),
        });
        expect(res.status).toBe(403);
      });

      it('should assign multiple roles to the same user', async () => {
        await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'POST', headers: authHeader(OWNER),
        });
        await app.request(`/api/roles/${vipRoleId}/members/charlie`, {
          method: 'POST', headers: authHeader(OWNER),
        });

        const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
        const body = await listRes.json();
        const charlieRoles = body.data.userRoles.filter((ur: any) => ur.userId === 'charlie');
        expect(charlieRoles).toHaveLength(2);
        const roleIds = charlieRoles.map((ur: any) => ur.roleId);
        expect(roleIds).toContain(modRoleId);
        expect(roleIds).toContain(vipRoleId);
      });

      it('should assign the same role to multiple users', async () => {
        await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'POST', headers: authHeader(OWNER),
        });
        await app.request(`/api/roles/${modRoleId}/members/eve`, {
          method: 'POST', headers: authHeader(OWNER),
        });
        await app.request(`/api/roles/${modRoleId}/members/frank`, {
          method: 'POST', headers: authHeader(OWNER),
        });

        const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
        const body = await listRes.json();
        const modAssignments = body.data.userRoles.filter((ur: any) => ur.roleId === modRoleId);
        expect(modAssignments).toHaveLength(3);
      });

      it('should be idempotent (assigning same role twice)', async () => {
        await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'POST', headers: authHeader(OWNER),
        });
        const res = await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'POST', headers: authHeader(OWNER),
        });
        expect(res.status).toBe(200);

        // Should still only have one assignment
        const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
        const body = await listRes.json();
        const charlieModRoles = body.data.userRoles.filter(
          (ur: any) => ur.userId === 'charlie' && ur.roleId === modRoleId
        );
        expect(charlieModRoles).toHaveLength(1);
      });
    });

    describe('DELETE /api/roles/:roleId/members/:userId (unassign)', () => {
      beforeEach(async () => {
        // Pre-assign mod role to charlie
        await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'POST', headers: authHeader(OWNER),
        });
      });

      it('owner should unassign a role', async () => {
        const res = await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'DELETE',
          headers: authHeader(OWNER),
        });
        expect(res.status).toBe(200);
        expect(assignmentCallbacks.action).toBe('unassigned');
      });

      it('admin (non-owner) should NOT unassign roles (403)', async () => {
        const res = await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'DELETE',
          headers: authHeader(ADMIN),
        });
        expect(res.status).toBe(403);
      });

      it('member should NOT unassign roles (403)', async () => {
        const res = await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'DELETE',
          headers: authHeader(MEMBER),
        });
        expect(res.status).toBe(403);
      });

      it('should return 404 for non-existent assignment', async () => {
        const res = await app.request(`/api/roles/${modRoleId}/members/nobody`, {
          method: 'DELETE',
          headers: authHeader(OWNER),
        });
        expect(res.status).toBe(404);
      });

      it('unassigned role should not appear in user roles', async () => {
        await app.request(`/api/roles/${modRoleId}/members/charlie`, {
          method: 'DELETE', headers: authHeader(OWNER),
        });

        const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
        const body = await listRes.json();
        const charlieRoles = body.data.userRoles.filter((ur: any) => ur.userId === 'charlie');
        expect(charlieRoles).toHaveLength(0);
      });
    });
  });

  // ===========================================================================
  // Channel permission overrides via roles
  // ===========================================================================

  describe('channel permission overrides', () => {
    let modRoleId: string;
    let channelId: string;

    beforeEach(async () => {
      // Create a custom role
      const roleRes = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Mod', permissions: { manage_messages: true, view_channel: true, send_messages: true } }),
      });
      modRoleId = (await roleRes.json()).data.id;

      // Create a channel
      const chanRes = await app.request('/api/chat/channels', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'test-channel', serverId: config.serverId }),
      });
      const chanBody = await chanRes.json();
      channelId = chanBody.data.id;
    });

    it('owner should set channel permission override for a role', async () => {
      const res = await app.request(`/api/chat/channels/${channelId}/permissions/${modRoleId}`, {
        method: 'PUT',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ allow: { pin_messages: true }, deny: { send_messages: true } }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).success).toBe(true);
    });

    it('admin (non-owner) should NOT set channel permission override (403)', async () => {
      const res = await app.request(`/api/chat/channels/${channelId}/permissions/${modRoleId}`, {
        method: 'PUT',
        headers: jsonHeaders(ADMIN),
        body: JSON.stringify({ allow: { pin_messages: true } }),
      });
      expect(res.status).toBe(403);
    });

    it('member should NOT set channel permission override (403)', async () => {
      const res = await app.request(`/api/chat/channels/${channelId}/permissions/${modRoleId}`, {
        method: 'PUT',
        headers: jsonHeaders(MEMBER),
        body: JSON.stringify({ allow: { pin_messages: true } }),
      });
      expect(res.status).toBe(403);
    });

    it('should get channel permission overrides', async () => {
      // Set an override first
      await app.request(`/api/chat/channels/${channelId}/permissions/${modRoleId}`, {
        method: 'PUT',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ allow: { pin_messages: true }, deny: { send_messages: true } }),
      });

      const res = await app.request(`/api/chat/channels/${channelId}/permissions`, {
        headers: authHeader(OWNER),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].roleId).toBe(modRoleId);
      expect(body.data[0].allow.pin_messages).toBe(true);
      expect(body.data[0].deny.send_messages).toBe(true);
    });

    it('owner should remove channel permission override', async () => {
      // Set then remove
      await app.request(`/api/chat/channels/${channelId}/permissions/${modRoleId}`, {
        method: 'PUT',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ allow: { pin_messages: true } }),
      });

      const res = await app.request(`/api/chat/channels/${channelId}/permissions/${modRoleId}`, {
        method: 'DELETE',
        headers: authHeader(OWNER),
      });
      expect(res.status).toBe(200);

      // Verify gone
      const listRes = await app.request(`/api/chat/channels/${channelId}/permissions`, {
        headers: authHeader(OWNER),
      });
      expect((await listRes.json()).data).toHaveLength(0);
    });
  });

  // ===========================================================================
  // Multi-user scenario: Invite → Assign → Access verification
  // ===========================================================================

  describe('multi-user access scenario', () => {
    /**
     * Simulates a real-world scenario:
     * 1. Owner bootstraps server with default roles
     * 2. Creates custom roles (Moderator, VIP, Muted)
     * 3. Creates channels (public, private, mod-only)
     * 4. Assigns roles to different users
     * 5. Verifies each user sees only what they should
     */

    let modRoleId: string;
    let vipRoleId: string;
    let mutedRoleId: string;
    let publicChannelId: string;
    let privateChannelId: string;

    beforeEach(async () => {
      // Default roles (@everyone) are already bootstrapped in outer beforeEach
      // Create custom roles
      const modRes = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({
          name: 'Moderator',
          color: '#3498db',
          permissions: { view_channel: true, send_messages: true, manage_messages: true, pin_messages: true },
        }),
      });
      modRoleId = (await modRes.json()).data.id;

      const vipRes = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({
          name: 'VIP',
          color: '#f1c40f',
          permissions: { view_channel: true, send_messages: true },
        }),
      });
      vipRoleId = (await vipRes.json()).data.id;

      const mutedRes = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({
          name: 'Muted',
          color: '#95a5a6',
          permissions: { view_channel: true },
        }),
      });
      mutedRoleId = (await mutedRes.json()).data.id;

      // Create channels
      const pubRes = await app.request('/api/chat/channels', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'general', serverId: config.serverId }),
      });
      publicChannelId = (await pubRes.json()).data.id;

      const privRes = await app.request('/api/chat/channels', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'vip-lounge', serverId: config.serverId, isPrivate: true }),
      });
      privateChannelId = (await privRes.json()).data.id;

      // Set channel overrides
      // VIP role gets access to private channel
      await app.request(`/api/chat/channels/${privateChannelId}/permissions/${vipRoleId}`, {
        method: 'PUT', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ allow: { view_channel: true, send_messages: true } }),
      });

      // Mod role also gets access to private channel + manage
      await app.request(`/api/chat/channels/${privateChannelId}/permissions/${modRoleId}`, {
        method: 'PUT', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ allow: { view_channel: true, send_messages: true, manage_messages: true } }),
      });

      // Assign roles
      // Charlie (member) = Moderator
      await app.request(`/api/roles/${modRoleId}/members/charlie`, {
        method: 'POST', headers: authHeader(OWNER),
      });

      // Eve (member) = VIP
      await app.request(`/api/roles/${vipRoleId}/members/eve`, {
        method: 'POST', headers: authHeader(OWNER),
      });

      // Frank (member) = Muted (no private channel access)
      await app.request(`/api/roles/${mutedRoleId}/members/frank`, {
        method: 'POST', headers: authHeader(OWNER),
      });
    });

    it('owner should see all channels (bypasses permissions)', async () => {
      const res = await app.request('/api/init', { headers: authHeader(OWNER) });
      const body = await res.json();
      expect(body.data.channels.length).toBeGreaterThanOrEqual(2);
    });

    it('admin (non-owner) should only see public channel (no special bypass)', async () => {
      const res = await app.request('/api/init', { headers: authHeader(ADMIN) });
      const body = await res.json();
      const channelIds = body.data.channels.map((c: any) => c.id);
      expect(channelIds).toContain(publicChannelId);
      expect(channelIds).not.toContain(privateChannelId);
    });

    it('charlie (Moderator) should see both channels', async () => {
      const res = await app.request('/api/init', { headers: authHeader(MEMBER) });
      const body = await res.json();
      // MEMBER token uses userId 'charlie' - Moderator has view_channel override on private
      const channelIds = body.data.channels.map((c: any) => c.id);
      expect(channelIds).toContain(publicChannelId);
      expect(channelIds).toContain(privateChannelId);
    });

    it('eve (VIP) should see both channels', async () => {
      const res = await app.request('/api/init', { headers: authHeader(MEMBER2) });
      const body = await res.json();
      const channelIds = body.data.channels.map((c: any) => c.id);
      expect(channelIds).toContain(publicChannelId);
      expect(channelIds).toContain(privateChannelId);
    });

    it('frank (Muted, no private access) should only see public channel', async () => {
      const res = await app.request('/api/init', { headers: authHeader(MEMBER3) });
      const body = await res.json();
      const channelIds = body.data.channels.map((c: any) => c.id);
      expect(channelIds).toContain(publicChannelId);
      expect(channelIds).not.toContain(privateChannelId);
    });

    it('viewer should only see public channel (no custom roles, private hidden)', async () => {
      const res = await app.request('/api/init', { headers: authHeader(VIEWER) });
      const body = await res.json();
      const channelIds = body.data.channels.map((c: any) => c.id);
      expect(channelIds).toContain(publicChannelId);
      expect(channelIds).not.toContain(privateChannelId);
    });

    it('role list should show all assignments correctly', async () => {
      const res = await app.request('/api/roles', { headers: authHeader(MEMBER) });
      const body = await res.json();

      // Verify roles exist
      const roleNames = body.data.roles.map((r: any) => r.name);
      expect(roleNames).toContain('@everyone');
      expect(roleNames).toContain('Moderator');
      expect(roleNames).toContain('VIP');
      expect(roleNames).toContain('Muted');

      // Verify assignments
      const assignments = body.data.userRoles;
      const charlieAssignments = assignments.filter((a: any) => a.userId === 'charlie');
      expect(charlieAssignments).toHaveLength(1);
      expect(charlieAssignments[0].roleId).toBe(modRoleId);

      const eveAssignments = assignments.filter((a: any) => a.userId === 'eve');
      expect(eveAssignments).toHaveLength(1);
      expect(eveAssignments[0].roleId).toBe(vipRoleId);

      const frankAssignments = assignments.filter((a: any) => a.userId === 'frank');
      expect(frankAssignments).toHaveLength(1);
      expect(frankAssignments[0].roleId).toBe(mutedRoleId);
    });

    it('removing a role from a user should revoke their access', async () => {
      // Eve has VIP, can see private channel
      let res = await app.request('/api/init', { headers: authHeader(MEMBER2) });
      let body = await res.json();
      expect(body.data.channels.map((c: any) => c.id)).toContain(privateChannelId);

      // Remove VIP from Eve
      await app.request(`/api/roles/${vipRoleId}/members/eve`, {
        method: 'DELETE', headers: authHeader(OWNER),
      });

      // Eve should no longer see private channel
      res = await app.request('/api/init', { headers: authHeader(MEMBER2) });
      body = await res.json();
      expect(body.data.channels.map((c: any) => c.id)).not.toContain(privateChannelId);
    });

    it('deleting a role should cascade and revoke access from all assigned users', async () => {
      // Charlie has Moderator, can see private channel
      let res = await app.request('/api/init', { headers: authHeader(MEMBER) });
      let body = await res.json();
      expect(body.data.channels.map((c: any) => c.id)).toContain(privateChannelId);

      // Delete the Moderator role
      await app.request(`/api/roles/${modRoleId}`, {
        method: 'DELETE', headers: authHeader(OWNER),
      });

      // Charlie should no longer see private channel
      res = await app.request('/api/init', { headers: authHeader(MEMBER) });
      body = await res.json();
      expect(body.data.channels.map((c: any) => c.id)).not.toContain(privateChannelId);

      // Role assignments for charlie should be empty
      const rolesRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
      const rolesBody = await rolesRes.json();
      const charlieAssignments = rolesBody.data.userRoles.filter((a: any) => a.userId === 'charlie');
      expect(charlieAssignments).toHaveLength(0);
    });

    it('admin (non-owner) should not be able to create roles or escalate privileges', async () => {
      // Admin is now a regular member — no special built-in permissions
      const res = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(ADMIN),
        body: JSON.stringify({
          name: 'SuperPower',
          permissions: { manage_channel: true, manage_messages: true, manage_agent: true },
        }),
      });
      expect(res.status).toBe(403);
    });
  });

  // ===========================================================================
  // Edge cases and error handling
  // ===========================================================================

  describe('edge cases', () => {
    it('should handle creating role with empty name', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: '' }),
      });
      // Server should either reject or accept - just shouldn't crash
      expect([200, 201, 400]).toContain(res.status);
    });

    it('should handle concurrent role creation', async () => {
      // Create multiple roles in parallel
      const promises = Array.from({ length: 10 }, (_, i) =>
        app.request('/api/roles', {
          method: 'POST', headers: jsonHeaders(OWNER),
          body: JSON.stringify({ name: `Role ${i}`, color: `#${i.toString().padStart(6, '0')}` }),
        })
      );

      const results = await Promise.all(promises);
      const successes = results.filter(r => r.status === 201);
      expect(successes.length).toBe(10);

      // Verify all are in the list (10 new + 1 default = 11)
      const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
      const roles = (await listRes.json()).data.roles;
      expect(roles.length).toBe(11);
    });

    it('should handle assigning non-existent role', async () => {
      const res = await app.request('/api/roles/role_phantom/members/charlie', {
        method: 'POST', headers: authHeader(OWNER),
      });
      // Should return 400 (role doesn't exist) not crash
      expect([400, 404]).toContain(res.status);
    });

    it('should handle deleting role that has assignments', async () => {
      // Create role, assign to 3 users, then delete
      const roleRes = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Temp' }),
      });
      const roleId = (await roleRes.json()).data.id;

      await app.request(`/api/roles/${roleId}/members/charlie`, {
        method: 'POST', headers: authHeader(OWNER),
      });
      await app.request(`/api/roles/${roleId}/members/eve`, {
        method: 'POST', headers: authHeader(OWNER),
      });
      await app.request(`/api/roles/${roleId}/members/frank`, {
        method: 'POST', headers: authHeader(OWNER),
      });

      // Delete role should succeed and cascade
      const deleteRes = await app.request(`/api/roles/${roleId}`, {
        method: 'DELETE', headers: authHeader(OWNER),
      });
      expect(deleteRes.status).toBe(200);

      // All assignments should be gone
      const listRes = await app.request('/api/roles', { headers: authHeader(OWNER) });
      const body = await listRes.json();
      const orphans = body.data.userRoles.filter((ur: any) => ur.roleId === roleId);
      expect(orphans).toHaveLength(0);
    });
  });

  // ===========================================================================
  // Callbacks / WebSocket event triggers
  // ===========================================================================

  describe('callbacks', () => {
    it('should fire onRoleChange for create', async () => {
      await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'CallbackTest' }),
      });
      expect(roleCallbacks.action).toBe('created');
      expect(roleCallbacks.role!.name).toBe('CallbackTest');
    });

    it('should fire onRoleChange for update', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Before' }),
      });
      const roleId = (await res.json()).data.id;

      await app.request(`/api/roles/${roleId}`, {
        method: 'PATCH', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'After' }),
      });
      expect(roleCallbacks.action).toBe('updated');
      expect(roleCallbacks.role!.name).toBe('After');
    });

    it('should fire onRoleChange for delete', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Doomed' }),
      });
      const roleId = (await res.json()).data.id;

      await app.request(`/api/roles/${roleId}`, {
        method: 'DELETE', headers: authHeader(OWNER),
      });
      expect(roleCallbacks.action).toBe('deleted');
    });

    it('should fire onRoleAssignment for assign', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Test' }),
      });
      const roleId = (await res.json()).data.id;

      await app.request(`/api/roles/${roleId}/members/charlie`, {
        method: 'POST', headers: authHeader(OWNER),
      });
      expect(assignmentCallbacks.action).toBe('assigned');
      expect(assignmentCallbacks.userId).toBe('charlie');
    });

    it('should fire onRoleAssignment for unassign', async () => {
      const res = await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(OWNER),
        body: JSON.stringify({ name: 'Test' }),
      });
      const roleId = (await res.json()).data.id;

      await app.request(`/api/roles/${roleId}/members/charlie`, {
        method: 'POST', headers: authHeader(OWNER),
      });
      await app.request(`/api/roles/${roleId}/members/charlie`, {
        method: 'DELETE', headers: authHeader(OWNER),
      });
      expect(assignmentCallbacks.action).toBe('unassigned');
    });

    it('should NOT fire callbacks when member tries to create (403)', async () => {
      roleCallbacks.action = null;
      await app.request('/api/roles', {
        method: 'POST', headers: jsonHeaders(MEMBER),
        body: JSON.stringify({ name: 'Denied' }),
      });
      expect(roleCallbacks.action).toBeNull();
    });
  });
});
