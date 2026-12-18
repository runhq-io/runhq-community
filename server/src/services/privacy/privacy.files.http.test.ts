/**
 * The file routes over HTTP (`/api/files/*`, `/api/agents/:id/files*`), which open whatever path they are given AS
 * ROOT: a browser job's worktree, session files and coder home are the team's to READ and its member's alone to
 * WRITE; nobody (an owner in god mode included) gets any of the server's own files (its database, the remote-browser
 * key…), however the path is spelled — directly, through `..`, through a symlink planted in a project, or by naming
 * the data dir as an "agent".
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { closeDb } from '../../db/index.js';
import { FileService } from '../FileService.js';
import { privacyHarness, h, OWNER, CHARLIE, DAVE, type PrivacyHarness } from './privacyHttpHarness.js';

const SECRET = 'TOP-SECRET-DO-NOT-LEAK';

describe('a browser job’s files and the server’s own, over the file routes', () => {
  let t: PrivacyHarness;
  let dir: string;
  let home: string;
  let worktree: string;
  let project: string;
  let sessionDir: string;
  let teamSession: string;
  const prevBase = process.env.PROJECT_BASE_DIR;

  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-files-')));
    home = path.join(dir, 'home');
    process.env.PROJECT_BASE_DIR = home;
    project = path.join(home, 'proj');
    worktree = path.join(home, 'worktrees', 'ticket-priv');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(project, 'README.md'), '# team project\n');
    fs.writeFileSync(path.join(worktree, 'export.csv'), `${SECRET}\n`);
    fs.writeFileSync(path.join(dir, 'server.db'), SECRET);
    fs.writeFileSync(path.join(dir, 'remote-browser.key'), SECRET);
    fs.writeFileSync(path.join(dir, '.runhq-cred-token'), SECRET);
    // A teammate's job planted a link in the shared project to the private worktree.
    fs.symlinkSync(path.join(worktree, 'export.csv'), path.join(project, 'innocent.txt'));
    fs.symlinkSync(path.join(dir, 'remote-browser.key'), path.join(project, 'key.txt'));

    const fileService = new FileService({ dataDir: dir });
    t = await privacyHarness({
      config: { dataDir: dir, databasePath: path.join(dir, 'server.db') },
      extra: () => ({ fileService }),
    });
    t.projectService.update(t.job.projectId, { startingFolder: project });
    t.jobService.setGitBranch(t.job.id, 'ticket-priv', worktree);
    sessionDir = path.join(dir, 'sessions', t.job.channelId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'screenshot.txt'), SECRET);
    teamSession = path.join(dir, 'sessions', t.teamJob.channelId);
    fs.mkdirSync(teamSession, { recursive: true });
    fs.writeFileSync(path.join(teamSession, 'notes.txt'), 'team notes');
    fs.mkdirSync(path.join(dir, 'coder-homes', t.job.channelId, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'coder-homes', t.job.channelId, '.claude', 'transcript.jsonl'), SECRET);
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
    if (prevBase === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBase;
  });

  const q = (p: string) => encodeURIComponent(p);
  const get = (who: string, url: string) => t.app.request(url, { headers: h(who) });
  const post = (who: string, url: string, body: unknown) => t.app.request(url, { method: 'POST', headers: h(who), body: JSON.stringify(body) });

  it('lets the team read a browser job’s places, and refuses the server’s files to everyone', async () => {
    const jobFiles = [
      path.join(worktree, 'export.csv'),
      path.join(sessionDir, 'screenshot.txt'),
      path.join(project, 'innocent.txt'),
    ];
    // The server's own (a coder home is part of its data dir, a team job's too).
    const serverFiles = [
      path.join(dir, 'coder-homes', t.job.channelId, '.claude', 'transcript.jsonl'),
      path.join(dir, 'server.db'),
      path.join(dir, 'remote-browser.key'),
      path.join(dir, '.runhq-cred-token'),
      path.join(project, 'key.txt'),
      path.join(project, '..', '..', 'remote-browser.key'),
      '/proc/self/environ',
    ];
    for (const who of [OWNER, DAVE]) {
      for (const file of jobFiles) {
        const res = await get(who, `/api/files/read?path=${q(file)}`);
        expect([who, file, res.status]).toEqual([who, file, 200]);
      }
      for (const file of serverFiles) {
        for (const url of [`/api/files/read?path=${q(file)}`, `/api/files/raw?path=${q(file)}`, `/api/files/download?path=${q(file)}`, `/api/files/stat?path=${q(file)}`]) {
          const res = await get(who, url);
          const body = await res.text();
          expect([who, url, res.status]).toEqual([who, url, 403]);
          expect(body).not.toContain(SECRET);
        }
        const zip = await post(who, '/api/files/download-zip', { paths: [file] });
        expect([who, file, zip.status]).toEqual([who, file, 403]);
      }
      for (const folder of [worktree, sessionDir]) expect([who, folder, (await get(who, `/api/files/list?path=${q(folder)}`)).status]).toEqual([who, folder, 200]);
      for (const folder of [dir, path.dirname(dir)]) {
        const zip = await post(who, '/api/files/download-zip', { paths: [folder] });
        expect([who, folder, zip.status]).toEqual([who, folder, 403]);
      }
      expect((await get(who, `/api/files/list?path=${q(dir)}`)).status).toBe(403);
      // The data dir named as an agent id.
      const res = await get(who, `/api/agents/%2E%2E/files/read?path=server.db`);
      expect(await res.text()).not.toContain(SECRET);
    }
  });

  it('refuses every write into a browser job’s places and the server’s files to everyone but its member', async () => {
    for (const who of [OWNER, DAVE]) {
      for (const [url, body] of [
        ['/api/files/write', { path: path.join(worktree, 'export.csv'), content: 'pwned' }],
        ['/api/files/write', { path: path.join(worktree, 'new.sh'), content: 'pwned' }],
        ['/api/files/write', { path: path.join(dir, 'remote-browser.key'), content: 'pwned' }],
        ['/api/files/write', { path: path.join(project, 'innocent.txt'), content: 'pwned' }],
        ['/api/files/mkdir', { path: path.join(worktree, 'evil') }],
        ['/api/files/delete', { path: path.join(worktree, 'export.csv') }],
        ['/api/files/delete', { path: path.join(home, 'worktrees') }],
        ['/api/files/delete', { path: path.join(dir, 'server.db') }],
        ['/api/files/rename', { oldPath: path.join(worktree, 'export.csv'), newPath: path.join(project, 'stolen.csv') }],
        ['/api/files/rename', { oldPath: path.join(project, 'README.md'), newPath: path.join(worktree, 'README.md') }],
      ] as const) {
        const res = await post(who, url, body);
        expect([who, url, JSON.stringify(body), res.status]).toEqual([who, url, JSON.stringify(body), 403]);
      }
    }
    expect(fs.readFileSync(path.join(worktree, 'export.csv'), 'utf8')).toContain(SECRET);
    expect(fs.readFileSync(path.join(dir, 'remote-browser.key'), 'utf8')).toBe(SECRET);
    expect(fs.existsSync(path.join(project, 'stolen.csv'))).toBe(false);
    // The team may read its files (not the server's).
    const read = await get(DAVE, `/api/files/read?path=${q(path.join(worktree, 'export.csv'))}`);
    expect(read.status).toBe(200);
  });

  it('its member reads and writes its own; everyone keeps the team’s project and sessions', async () => {
    const own = await get(CHARLIE, `/api/files/read?path=${q(path.join(worktree, 'export.csv'))}`);
    expect(own.status).toBe(200);
    expect((await post(CHARLIE, '/api/files/write', { path: path.join(worktree, 'notes.md'), content: 'mine' })).status).toBe(200);
    const ownSession = await get(CHARLIE, `/api/agents/${t.job.channelId}/files/read?path=screenshot.txt`);
    expect(ownSession.status).toBe(200);
    for (const who of [OWNER, DAVE, CHARLIE]) {
      expect((await get(who, `/api/files/read?path=${q(path.join(project, 'README.md'))}`)).status).toBe(200);
      expect((await get(who, `/api/files/list?path=${q(project)}`)).status).toBe(200);
      expect((await post(who, '/api/files/write', { path: path.join(project, `${who}.md`), content: 'x' })).status).toBe(200);
      expect((await get(who, `/api/files/list?path=/`)).status).toBe(200);
      expect((await get(who, `/api/agents/${t.teamJob.channelId}/files/read?path=notes.txt`)).status).toBe(200);
    }
  });
});
