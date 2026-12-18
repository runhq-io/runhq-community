/**
 * RunHQ Community boots on its own: the real Community composition
 * (LocalTaskStore, LocalScheduler, LocalGitHubCredentials, bring-your-own
 * models, the default-deny agent-safety policy) on a fresh data dir, with no
 * RunHQ cloud configured — and talks to nobody but itself.
 *
 * The only test part is who is signed in: local accounts are their own
 * workstream, so this file supplies a fake auth service and member directory
 * (never main.community.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { InfoResponse } from '@runhq/server-protocol';
import { startServer, type RunHQServer } from '../../server.js';
import type { AuthService } from '../../auth/index.js';
import { credentialNetworkRefusal } from '../../auth/accessPolicy.js';
import type { MemberDirectory } from '../memberDirectory.js';
import { localCronSchedules } from '../../db/schema.js';
import { COMMUNITY_CAPABILITIES, createCommunityEdition } from './index.js';
import { communityDefaultProjectBaseDir } from './projectBaseDir.js';

const OWNER = 'owner-1';
const TOKEN = 'community-boot-test-token';

/** The local accounts, as far as this test needs them: one owner, signed in with one token. */
function testAuth(serverId: string): AuthService {
  return {
    mode: 'token',
    authenticate: async (token) =>
      token === TOKEN
        ? { success: true, userId: OWNER, userName: 'Owner', userEmail: 'owner@example.test', isOwner: true, serverId }
        : { success: false, error: 'Invalid token', reason: token ? 'invalid' : 'missing' },
    networkRefusal: (credential, network) => credentialNetworkRefusal(null, credential, network, Date.now()),
    knownServerId: () => serverId,
  };
}

function testMembers(): MemberDirectory {
  const members = new Set([OWNER]);
  return {
    lookup: (userId) => (userId === OWNER ? { name: 'Owner', email: 'owner@example.test' } : null),
    memberForEmail: () => null,
    isOwner: (userId) => userId === OWNER,
    members: () => members,
    onRefreshed: () => () => undefined,
    ensureFresh: () => undefined,
    refresh: async () => undefined,
  };
}

/** A free loopback port, from the OS's ephemeral range. */
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

describe('RunHQ Community boot', () => {
  let server: RunHQServer;
  let baseUrl: string;
  let tmpRoot: string;
  let dataDir: string;
  const outbound: string[] = [];
  const realFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ['CLOUD_API_URL', 'SERVER_TOKEN', 'PROJECT_BASE_DIR']) savedEnv[key] = process.env[key];
    delete process.env.CLOUD_API_URL;
    delete process.env.SERVER_TOKEN;
    // The machine running the tests may set its own; Community's default is under test.
    delete process.env.PROJECT_BASE_DIR;
    // A first run: the data dir does not exist yet.
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'community-boot-'));
    dataDir = path.join(tmpRoot, 'data');

    // Every request the process makes; only loopback ones may happen.
    globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!LOOPBACK.has(url.hostname)) outbound.push(url.href);
      return realFetch(input, init);
    }) as typeof fetch;

    const port = await freePort();
    const serverId = 'ws_community_boot';
    server = await startServer(
      {
        serverId, port, host: '127.0.0.1', authMode: 'token', staticToken: TOKEN, dataDir, databasePath: path.join(dataDir, 'runhq.db'),
        projectBaseDir: communityDefaultProjectBaseDir({ dataDir }),
      },
      createCommunityEdition({ createAuthService: () => testAuth(serverId), createMemberDirectory: () => testMembers() }),
    );
    baseUrl = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const api = async <T>(method: string, route: string, body?: unknown): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${baseUrl}/api${route}`, {
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as T };
  };

  it('says it is Community, with Community’s capabilities', async () => {
    const info = (await (await fetch(`${baseUrl}/info`)).json()) as InfoResponse;
    expect(info.edition).toBe('community');
    expect([...(info.capabilities ?? [])].sort()).toEqual([...COMMUNITY_CAPABILITIES].sort());
  });

  it('keeps projects’ folders in its data dir, and says where', async () => {
    const projects = path.join(dataDir, 'projects');
    const info = (await (await fetch(`${baseUrl}/info`)).json()) as InfoResponse;
    expect(info.projectBaseDir).toBe(projects);

    const project = await api<{ success: boolean; data: { startingFolder: string } }>('POST', '/tanks', { name: 'Folder Project', folderName: 'folder-project' });
    expect(project.status).toBe(201);
    expect(project.json.data.startingFolder).toBe(path.join(projects, 'folder-project'));
    expect(fs.statSync(path.join(projects, 'folder-project')).isDirectory()).toBe(true);
  });

  it('keeps a ticket in its own database and reads it back', async () => {
    const project = await api<{ success: boolean; data: { id: string } }>('POST', '/tanks', { name: 'Boot Project' });
    expect(project.status).toBe(201);

    const created = await api<{ success: boolean; data: { id: string; title: string } }>('POST', '/todos', {
      projectId: project.json.data.id,
      title: 'Community keeps its own tickets',
      description: 'Filed against the local ticket store.',
    });
    expect(created.status).toBe(201);
    expect(created.json.data.title).toBe('Community keeps its own tickets');

    const listed = await api<{ success: boolean; data: Array<{ id: string; title: string }> }>('GET', `/todos?tankId=${project.json.data.id}`);
    expect(listed.status).toBe(200);
    expect(listed.json.data.map((t) => [t.id, t.title])).toEqual([[created.json.data.id, 'Community keeps its own tickets']]);
  });

  it('holds a chat schedule in local_cron_schedules', async () => {
    const channel = await api<{ success: boolean; data: { id: string } }>('POST', '/chat/channels', { name: 'boot-digest' });
    expect(channel.status).toBe(201);
    const channelId = channel.json.data.id;

    const armed = await api<{ success: boolean }>('POST', `/chat/channels/${channelId}/automations`, {
      kind: 'schedule',
      instruction: 'Post the morning digest.',
      schedule: { cron: '0 9 * * *', timezone: 'UTC' },
    });
    expect(armed.status).toBe(201);

    const rows = server.db.select().from(localCronSchedules).all().filter((r) => r.ownerKind === 'chat' && r.ownerId === channelId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ schedule: '0 9 * * *', timezone: 'UTC', enabled: true });
    expect(rows[0].nextFireAt).toBeGreaterThan(Date.now());
  });

  it('made no request to any host but itself', () => {
    expect(outbound).toEqual([]);
  });
});
