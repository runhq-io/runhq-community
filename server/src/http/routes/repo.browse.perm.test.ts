/**
 * Who may read repository CONTENTS.
 *
 * `repo/tree`, `repo/paths` and `repo/blob` inventory and read every file at
 * any revision — including files no pull request ever touched. That is the same
 * capability `GET /files/read` grants (`agent-files.ts`, gated on
 * `manage_agent`), so it must not be reachable at a lower bar: a member denied
 * the Files tab must not be able to read the whole repository through the Code
 * tab instead.
 *
 * The neighbouring status/branches/commits reads stay ungated — they expose
 * metadata and the changed lines of changed files, not the entire tree — so
 * this pins the distinction rather than just "some gate exists".
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { runGit } from '../../services/git/gitExec.js';
import { ProjectRepoService } from '../../services/repo/ProjectRepoService.js';
import { createRepoRoutes } from './repo.js';
import type { RouteDeps, Variables } from './deps.js';

/** Auth ON, so the permission helpers actually consult the role service. */
function makeConfig() {
  return { authMode: 'token', serverId: 'ws_test_repo' } as unknown as RouteDeps['config'];
}

function makeRoleService(perms: Record<string, boolean>) {
  return {
    resolveAgentPermissions: () => perms,
    hasPermission: () => false,
    hasAgentPermission: () => false,
  } as unknown as RouteDeps['roleService'];
}

async function commit(dir: string, file: string, content: string) {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-m', 'c']);
}

describe('repo browse routes — permission gate', () => {
  let dir: string;

  /** An app whose caller has exactly `perms`. */
  function appFor(perms: Record<string, boolean>) {
    const projects = { get: (id: string) => (id === 'p1' ? { startingFolder: dir } : null) };
    const deps = {
      config: makeConfig(),
      roleService: makeRoleService(perms),
      projectRepoService: new ProjectRepoService(projects),
    } as unknown as RouteDeps;
    const app = new Hono<{ Variables: Variables }>();
    // Stand in for the auth middleware: an identified, non-owner member.
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('isOwner', false);
      await next();
    });
    app.route('', createRepoRoutes(deps));
    return app;
  }

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-perm-'));
    await runGit(dir, ['init', '-b', 'main']);
    await commit(dir, 'config/production.ts', 'export const SECRET = "s3cr3t";\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const BROWSE = [
    ['tree', '/projects/p1/repo/tree?ref=main'],
    ['paths', '/projects/p1/repo/paths?ref=main'],
    ['blob', '/projects/p1/repo/blob?ref=main&path=config/production.ts'],
  ] as const;

  for (const [name, url] of BROWSE) {
    it(`refuses ${name} to a member without manage_agent`, async () => {
      const res = await appFor({ view_agent: true }).request(url);
      expect(res.status).toBe(403);
      const body = await res.text();
      // …and does not leak the content it refused to serve.
      expect(body).not.toContain('s3cr3t');
      expect(body).not.toContain('production.ts');
    });

    it(`allows ${name} to a member with manage_agent`, async () => {
      const res = await appFor({ manage_agent: true }).request(url);
      expect(res.status).toBe(200);
      expect((await res.json()).success).toBe(true);
    });

    it(`allows ${name} to an administrator`, async () => {
      const res = await appFor({ administrator: true }).request(url);
      expect(res.status).toBe(200);
    });
  }

  it('leaves the existing metadata reads ungated, as they were', async () => {
    const app = appFor({ view_agent: true });
    expect((await app.request('/projects/p1/repo/status')).status).toBe(200);
    expect((await app.request('/projects/p1/repo/branches')).status).toBe(200);
  });
});
