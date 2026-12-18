/**
 * How far `/api/files/*` reaches for a member who is not an administrator.
 *
 * The routes open whatever they are given AS ROOT. With jobs isolated a member's own
 * terminals run as the member's uid and can write only the shared project trees; the file routes must not hand that
 * member root's pen anywhere else — `/etc/cron.d`, the server's own code, root's `.gitconfig` (root git runs it) or
 * root's Claude sign-in in HOME. A member reaches the team's work (project folders, job worktrees, agents' session
 * directories) and may walk down to it; the whole machine is the owner's and administrators'.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { ALL_PERMISSIONS } from '@runhq/server-protocol';
import { FileService } from '../../services/FileService.js';
import { createAgentFileRoutes } from './agent-files.js';
import type { RouteDeps, Variables } from './deps.js';

describe('/api/files reach: members get the team’s work, administrators the machine', () => {
  let tmp: string;
  let dataDir: string;
  let home: string;
  let project: string;
  let worktree: string;
  let outside: string;
  let outsideProject: string;
  let app: Hono<{ Variables: Variables }>;
  const prevBase = process.env.PROJECT_BASE_DIR;

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'files-reach-')));
    // The production layout: HOME (= the project base) lives inside the data dir.
    dataDir = path.join(tmp, 'data');
    home = path.join(dataDir, 'home');
    project = path.join(home, 'proj');
    worktree = path.join(home, 'worktrees', 'ticket-1');
    // Somewhere on the machine that is nobody's work: stands in for /etc, /app/server, /root.
    outside = path.join(tmp, 'etc');
    outsideProject = path.join(tmp, 'srv', 'elsewhere');
    for (const d of [project, worktree, outside, outsideProject, path.join(home, '.claude')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(project, 'README.md'), 'team readme');
    fs.writeFileSync(path.join(worktree, 'work.ts'), 'work');
    fs.writeFileSync(path.join(outside, 'shadow'), 'root:secret');
    fs.writeFileSync(path.join(outsideProject, 'a.txt'), 'elsewhere');
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"token":"secret"}');
    process.env.PROJECT_BASE_DIR = home;

    const deps = {
      config: { authMode: 'token', serverId: 'ws_t', dataDir } as unknown as RouteDeps['config'],
      roleService: {
        // The owner holds everything; a member holds Manage Agents (and may talk to agents), not Administrator.
        resolveAgentPermissions: (_s: string, _u: string, _a: string, _cat: unknown, isOwner?: boolean) =>
          (isOwner ? { ...ALL_PERMISSIONS } : { manage_agent: true, interact_agent: true, view_agent: true }),
        hasPermission: () => true,
        hasAgentPermission: () => true,
      } as unknown as RouteDeps['roleService'],
      fileService: new FileService({ dataDir, projectDir: project }),
      projectService: {
        get: (id: string) => (id === 'p2' ? { startingFolder: outsideProject } : { startingFolder: project }),
        list: () => [{ startingFolder: project }, { startingFolder: outsideProject }],
      },
      worktreeManager: { worktreeRootDir: () => path.join(home, 'worktrees') },
    } as unknown as RouteDeps;
    app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      const who = c.req.header('x-who') ?? 'member';
      c.set('userId', who === 'owner' ? 'u_owner' : 'u_member');
      c.set('isOwner', who === 'owner');
      await next();
    });
    app.route('', createAgentFileRoutes(deps));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (prevBase === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBase;
  });

  const q = encodeURIComponent;
  const get = (url: string, who = 'member') => app.request(url, { headers: { 'x-who': who } });
  const post = (url: string, body: unknown, who = 'member') =>
    app.request(url, { method: 'POST', headers: { 'x-who': who, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('a member reads and writes the team’s project and worktrees', async () => {
    expect((await get(`/files/read?path=${q(path.join(project, 'README.md'))}`)).status).toBe(200);
    expect((await get(`/files/read?path=${q(path.join(worktree, 'work.ts'))}`)).status).toBe(200);
    expect((await post('/files/write', { path: path.join(project, 'new.md'), content: 'x' })).status).toBe(200);
    expect((await post('/files/mkdir', { path: path.join(worktree, 'src') })).status).toBe(200);
    expect((await get(`/files/list?path=${q(project)}`)).status).toBe(200);
    expect((await get(`/files/search?projectId=p1&q=team`)).status).toBe(200);
  });

  it('a member cannot read or write anywhere else on the machine as root', async () => {
    const shadow = path.join(outside, 'shadow');
    for (const url of [`/files/read?path=${q(shadow)}`, `/files/raw?path=${q(shadow)}`, `/files/download?path=${q(shadow)}`, `/files/stat?path=${q(shadow)}`, `/files/list?path=${q(outside)}`]) {
      const res = await get(url);
      expect([url, res.status]).toEqual([url, 403]);
      expect(await res.text()).not.toContain('root:secret');
    }
    const cron = path.join(outside, 'cron.d', 'pwn');
    for (const [url, body] of [
      ['/files/write', { path: cron, content: '* * * * * root sh -c id' }],
      ['/files/mkdir', { path: path.join(outside, 'cron.d') }],
      ['/files/delete', { path: shadow }],
      ['/files/rename', { oldPath: path.join(project, 'README.md'), newPath: path.join(outside, 'README.md') }],
      ['/files/download-zip', { paths: [outside] }],
    ] as const) {
      const res = await post(url, body);
      expect([url, res.status]).toEqual([url, 403]);
    }
    expect(fs.existsSync(path.join(outside, 'cron.d'))).toBe(false);
    expect(fs.readFileSync(shadow, 'utf8')).toBe('root:secret');
    expect(fs.existsSync(path.join(project, 'README.md'))).toBe(true);
  });

  it('a member cannot reach root’s own dotfiles in HOME (sign-ins, .gitconfig)', async () => {
    const creds = path.join(home, '.claude', '.credentials.json');
    const read = await get(`/files/read?path=${q(creds)}`);
    expect(read.status).toBe(403);
    expect(await read.text()).not.toContain('secret');
    expect((await post('/files/write', { path: path.join(home, '.gitconfig'), content: '[core]\n\tfsmonitor = id\n' })).status).toBe(403);
    expect(fs.existsSync(path.join(home, '.gitconfig'))).toBe(false);
    expect((await post('/files/download-zip', { paths: [home] })).status).toBe(403);
  });

  it('a member cannot remove a project folder or the worktrees folder whole, only what is inside', async () => {
    expect((await post('/files/delete', { path: path.join(home, 'worktrees') })).status).toBe(403);
    expect((await post('/files/delete', { path: project })).status).toBe(403);
    expect((await post('/files/rename', { oldPath: project, newPath: path.join(home, 'gone') })).status).toBe(403);
    expect(fs.existsSync(path.join(worktree, 'work.ts'))).toBe(true);
    expect((await post('/files/delete', { path: path.join(worktree, 'work.ts') })).status).toBe(200);
    expect((await post('/files/delete', { path: path.join(project, 'README.md') }, 'owner')).status).toBe(200);
  });

  it('a project folder outside the project roots is not member work', async () => {
    expect((await get(`/files/read?path=${q(path.join(outsideProject, 'a.txt'))}`)).status).toBe(403);
    expect((await get(`/files/search?projectId=p2&q=elsewhere`)).status).toBe(403);
  });

  it('a member walks down to the work: a folder above it lists only the way there', async () => {
    const res = await get(`/files/list?path=${q(home)}`);
    expect(res.status).toBe(200);
    const names = ((await res.json()).data as { name: string }[]).map((e) => e.name).sort();
    expect(names).toEqual(['proj', 'worktrees']);
    const top = await get(`/files/list?path=${q(tmp)}`);
    expect(top.status).toBe(200);
    expect(((await top.json()).data as { name: string }[]).map((e) => e.name)).toEqual(['data']);
  });

  it('the owner keeps the whole machine (server-private places aside)', async () => {
    expect((await get(`/files/read?path=${q(path.join(outside, 'shadow'))}`, 'owner')).status).toBe(200);
    expect((await get(`/files/read?path=${q(path.join(outsideProject, 'a.txt'))}`, 'owner')).status).toBe(200);
    const res = await get(`/files/list?path=${q(home)}`, 'owner');
    expect(((await res.json()).data as { name: string }[]).map((e) => e.name).sort()).toEqual(['.claude', 'proj', 'worktrees']);
  });
});
