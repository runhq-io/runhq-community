/**
 * Which folder a project lives in decides what the team reaches on the machine:
 * a project's folder is "team work" (services/files/PathAuthority.ts), open to
 * every member with file access, and it is where terminals and agents start.
 * That is a machine-level decision — the owner's and administrators' — not
 * something "Manage Projects" grants: a member holding only that could point
 * a project at any existing folder under HOME (create a project on top of it,
 * or move a project there) and so open it to everyone.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { ALL_PERMISSIONS } from '@runhq/server-protocol';
import { createTankRoutes } from './tanks.js';
import type { RouteDeps, Variables } from './deps.js';

describe('project folders: adopting or moving one is an administrator’s call', () => {
  let base: string;
  let app: Hono<{ Variables: Variables }>;
  const projects = new Map<string, { id: string; serverId: string; name: string; startingFolder: string | null }>();
  const prevBase = process.env.PROJECT_BASE_DIR;

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tank-folder-')));
    process.env.PROJECT_BASE_DIR = base;
    // Somebody's existing folder under HOME that is no project.
    fs.mkdirSync(path.join(base, 'private-stuff'));
    fs.writeFileSync(path.join(base, 'private-stuff', 'secrets.env'), 'KEY=1');
    projects.clear();
    projects.set('p1', { id: 'p1', serverId: 'ws_t', name: 'P1', startingFolder: path.join(base, 'p1') });

    const deps = {
      config: { authMode: 'token', serverId: 'ws_t' } as unknown as RouteDeps['config'],
      roleService: {
        resolveAgentPermissions: (_s: string, _u: string, _a: string, _cat: unknown, isOwner?: boolean) =>
          (isOwner ? { ...ALL_PERMISSIONS } : { manage_project: true, manage_agent: true }),
      } as unknown as RouteDeps['roleService'],
      projectService: {
        create: (input: any) => { const p = { id: 'new', serverId: 'ws_t', ...input }; projects.set('new', p); return p; },
        get: (id: string) => projects.get(id) ?? null,
        update: (id: string, input: any) => { const p = projects.get(id); if (!p) return null; Object.assign(p, input); return p; },
      },
      channelService: { create: () => ({}) },
    } as unknown as RouteDeps;
    app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      const who = c.req.header('x-who') ?? 'member';
      c.set('userId', who === 'owner' ? 'u_owner' : 'u_member');
      c.set('isOwner', who === 'owner');
      await next();
    });
    app.route('', createTankRoutes(deps));
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
    if (prevBase === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBase;
  });

  const send = (method: string, url: string, body: unknown, who = 'member') =>
    app.request(url, { method, headers: { 'x-who': who, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('a project manager cannot create a project on top of an existing folder with files in it', async () => {
    const res = await send('POST', '/tanks', { name: 'x', folderName: 'private-stuff' });
    expect(res.status).toBe(409);
    expect(projects.has('new')).toBe(false);
  });

  it('a project manager still creates projects in new or empty folders', async () => {
    fs.mkdirSync(path.join(base, 'empty'));
    expect((await send('POST', '/tanks', { name: 'Fresh' })).status).toBe(201);
    projects.delete('new');
    expect((await send('POST', '/tanks', { name: 'x', folderName: 'empty' })).status).toBe(201);
  });

  it('an administrator may create a project on an existing folder', async () => {
    expect((await send('POST', '/tanks', { name: 'x', folderName: 'private-stuff' }, 'owner')).status).toBe(201);
  });

  it('a project manager cannot move a project to another folder', async () => {
    const res = await send('PATCH', '/tanks/p1', { startingFolder: path.join(base, 'private-stuff') });
    expect(res.status).toBe(403);
    expect(projects.get('p1')!.startingFolder).toBe(path.join(base, 'p1'));
  });

  it('a project manager may save settings that resend the unchanged folder', async () => {
    const res = await send('PATCH', '/tanks/p1', { name: 'Renamed', startingFolder: path.join(base, 'p1') });
    expect(res.status).toBe(200);
    expect(projects.get('p1')!.name).toBe('Renamed');
  });

  it('an administrator may move a project', async () => {
    const res = await send('PATCH', '/tanks/p1', { startingFolder: path.join(base, 'private-stuff') }, 'owner');
    expect(res.status).toBe(200);
  });

  it('a folder that only differs by surrounding space is stored as checked, not as sent', async () => {
    const same = path.join(base, 'p1');
    expect((await send('PATCH', '/tanks/p1', { startingFolder: `${same} ` })).status).toBe(200);
    expect(projects.get('p1')!.startingFolder).toBe(same);
  });

  it('refuses a startingFolder that is not a path', async () => {
    expect((await send('PATCH', '/tanks/p1', { startingFolder: ['/etc'] })).status).toBe(400);
  });
});
