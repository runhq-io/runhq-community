/**
 * Roles granted to an invited email before the invitee has signed in.
 *
 * End to end through the real CloudAuth: an admin grants a role to an invite's
 * email, and the invitee holds it from the very first request their session
 * makes — the same request, not a later one.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SignJWT, importPKCS8 } from 'jose';
import { createHttpServer } from './server.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import { createAuthService } from '../auth/index.js';
import { ChannelService } from '../services/ChannelService.js';
import { AgentService } from '../services/AgentService.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { RoleService } from '../services/RoleService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import type { Config } from '../config.js';
import { generateKeyPairSync } from 'node:crypto';
import { unconfiguredTaskStore } from '../edition/testing/testEdition.js';

const SERVER_ID = 'ws_pending_roles_test';

// The cloud's session-signing keypair, made per run: this workspace verifies with its public half.
const { privateKey: PRIVATE_PEM, publicKey: PUBLIC_PEM } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function makeConfig(): Config {
  return {
    port: 0,
    host: '127.0.0.1',
    serverId: SERVER_ID,
    serverName: 'Pending Roles Test',
    authMode: 'cloud',
    staticToken: null,
    cloudApiUrl: 'https://cloud.invalid',
    serverToken: null,
    serverSessionPublicKey: PUBLIC_PEM,
    databasePath: ':memory:',
    dataDir: './data-test-pending-roles',
    apiUrl: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
  } as Config;
}

async function session(claims: { userId: string; userEmail?: string; serverRole?: 'owner' | 'member'; beInternal?: true }): Promise<string> {
  const key = await importPKCS8(PRIVATE_PEM, 'EdDSA');
  return new SignJWT({ serverId: SERVER_ID, scope: 'server:connect', ...claims })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('pending role grants', () => {
  let app: ReturnType<typeof createHttpServer>;
  let roleService: RoleService;
  let eventBus: ServerEventBus;
  let ownerToken: string;
  let editorRoleId: string;
  let reviewerRoleId: string;
  let pendingSignals: number;
  let assigned: Array<[string, string]>;

  beforeEach(async () => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const config = makeConfig();
    roleService = new RoleService(db);
    roleService.ensureDefaultRoles(SERVER_ID);
    editorRoleId = roleService.createRole(SERVER_ID, { name: 'Editor' }).id;
    reviewerRoleId = roleService.createRole(SERVER_ID, { name: 'Reviewer' }).id;

    eventBus = new ServerEventBus();
    pendingSignals = 0;
    assigned = [];
    eventBus.on('role:pending-change', () => { pendingSignals++; });
    eventBus.on('role:assignment', (userId, roleId, action) => {
      if (action === 'assigned') assigned.push([userId, roleId]);
    });

    // The production wiring (server.ts): every admitted session redeems.
    const auth = createAuthService(config, {
      onAuthenticated: ({ serverId, userId, userEmail }) => {
        const roleIds = roleService.redeemPendingRoleGrants(serverId, userId, userEmail);
        if (roleIds.length === 0) return;
        for (const roleId of roleIds) eventBus.emit('role:assignment', userId, roleId, 'assigned');
        eventBus.emit('role:pending-change');
      },
    });

    const channelService = new ChannelService(db);
    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth,
      channelService,
      agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db),
      roleService,
      eventBus,
    });
    ownerToken = await session({ userId: 'u_owner', userEmail: 'owner@example.com', serverRole: 'owner' });
  });

  afterEach(() => {
    closeDb();
  });

  const grant = (email: string, roleId: string) =>
    app.request(`/api/roles/pending/${encodeURIComponent(email)}/${roleId}`, { method: 'POST', headers: bearer(ownerToken) });

  const listPending = async () => {
    const res = await app.request('/api/roles/pending', { headers: bearer(ownerToken) });
    expect(res.status).toBe(200);
    return (await res.json()).data.grants as Array<{ email: string; roleId: string }>;
  };

  it('the invitee holds the granted roles from their first request', async () => {
    expect((await grant('New.Person@Example.com', editorRoleId)).status).toBe(200);
    expect((await grant('new.person@example.com', reviewerRoleId)).status).toBe(200);
    expect(await listPending()).toEqual(expect.arrayContaining([
      { email: 'new.person@example.com', roleId: editorRoleId },
      { email: 'new.person@example.com', roleId: reviewerRoleId },
    ]));
    expect(pendingSignals).toBe(2);

    // Their session's email casing differs from the invite's: still them.
    const invitee = await session({ userId: 'u_new', userEmail: 'NEW.PERSON@example.com', serverRole: 'member' });
    const res = await app.request('/api/roles', { headers: bearer(invitee) });
    expect(res.status).toBe(200);
    const { userRoles } = (await res.json()).data as { userRoles: Array<{ userId: string; roleId: string }> };
    expect(userRoles.filter((a) => a.userId === 'u_new').map((a) => a.roleId).sort())
      .toEqual([editorRoleId, reviewerRoleId].sort());

    expect(await listPending()).toEqual([]);
    expect(assigned.sort()).toEqual([['u_new', editorRoleId], ['u_new', reviewerRoleId]].sort());
    expect(pendingSignals).toBe(3);
  });

  it('a role already held is not assigned twice', async () => {
    roleService.assignRole(SERVER_ID, 'u_new', editorRoleId);
    await grant('new@example.com', editorRoleId);
    const invitee = await session({ userId: 'u_new', userEmail: 'new@example.com', serverRole: 'member' });
    await app.request('/api/roles', { headers: bearer(invitee) });

    expect(roleService.getUserRoles(SERVER_ID, 'u_new').map((r) => r.id)).toEqual([editorRoleId]);
    expect(assigned).toEqual([]);
    expect(await listPending()).toEqual([]);
  });

  it('someone with a different email gets nothing', async () => {
    await grant('new@example.com', editorRoleId);
    const other = await session({ userId: 'u_other', userEmail: 'other@example.com', serverRole: 'member' });
    await app.request('/api/roles', { headers: bearer(other) });
    expect(roleService.getUserRoles(SERVER_ID, 'u_other')).toEqual([]);
    expect(await listPending()).toHaveLength(1);
  });

  it('a BE-internal token never redeems', async () => {
    await grant('new@example.com', editorRoleId);
    const internal = await session({ userId: 'u_new', userEmail: 'new@example.com', serverRole: 'member', beInternal: true });
    await app.request('/api/roles', { headers: bearer(internal) });
    expect(roleService.getUserRoles(SERVER_ID, 'u_new')).toEqual([]);
    expect(await listPending()).toHaveLength(1);
  });

  it('revoking one grant and clearing an email', async () => {
    await grant('new@example.com', editorRoleId);
    await grant('new@example.com', reviewerRoleId);

    const revoke = await app.request(`/api/roles/pending/new%40example.com/${editorRoleId}`, { method: 'DELETE', headers: bearer(ownerToken) });
    expect(revoke.status).toBe(200);
    expect(await listPending()).toEqual([{ email: 'new@example.com', roleId: reviewerRoleId }]);

    const again = await app.request(`/api/roles/pending/new%40example.com/${editorRoleId}`, { method: 'DELETE', headers: bearer(ownerToken) });
    expect(again.status).toBe(404);

    const clear = await app.request('/api/roles/pending/NEW%40example.com', { method: 'DELETE', headers: bearer(ownerToken) });
    expect((await clear.json()).data.removed).toBe(1);
    expect(await listPending()).toEqual([]);
  });

  it('deleting a role drops the grants of it', async () => {
    await grant('new@example.com', editorRoleId);
    roleService.deleteRole(editorRoleId);
    expect(await listPending()).toEqual([]);
  });

  it('refuses @everyone, unknown roles and non-emails', async () => {
    const everyone = roleService.getEveryoneRole(SERVER_ID)!;
    expect((await grant('new@example.com', everyone.id)).status).toBe(400);
    expect((await grant('new@example.com', 'role_missing')).status).toBe(400);
    expect((await grant('not-an-email', editorRoleId)).status).toBe(400);
    expect(await listPending()).toEqual([]);
  });

  it('only manage_roles holders may read or change grants (they hold invitees\' emails)', async () => {
    const member = await session({ userId: 'u_member', userEmail: 'member@example.com', serverRole: 'member' });
    expect((await app.request('/api/roles/pending', { headers: bearer(member) })).status).toBe(403);
    const post = await app.request(`/api/roles/pending/new%40example.com/${editorRoleId}`, { method: 'POST', headers: bearer(member) });
    expect(post.status).toBe(403);
    expect(await listPending()).toEqual([]);
  });
});
