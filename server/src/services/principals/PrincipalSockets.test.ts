import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { PrincipalSockets, socketPathFor, socketPrincipalOf, tagSocketPrincipal } from './PrincipalSockets.js';
import { jobPrincipal, memberPrincipal } from './Principal.js';

function get(socketPath: string, urlPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: urlPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('PrincipalSockets', () => {
  let sockets: PrincipalSockets | null = null;
  let root = '';
  afterEach(async () => {
    await sockets?.closeAll();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('serves the shared handler on a socket per principal and tells the handler whose socket it was', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sockets-'));
    const owned: string[] = [];
    sockets = new PrincipalSockets({
      root,
      handler: (req, res) => {
        const p = socketPrincipalOf(req);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(p ? `${p.kind}:${'id' in p ? p.id : ''}` : 'none');
      },
      // The policy's `own` makes the dir the principal's (ensureOwnedDir); here, a plain 0700 dir.
      own: (dir) => { owned.push(dir); fs.mkdirSync(dir, { recursive: true }); fs.chmodSync(dir, 0o700); },
    });
    const a = await sockets.ensure(jobPrincipal('job_a'));
    const b = await sockets.ensure(memberPrincipal('u1'));
    expect(a).toBe(socketPathFor(root, jobPrincipal('job_a')));
    expect(fs.statSync(path.dirname(a)).mode & 0o777).toBe(0o700);
    // Owned before root binds into it, and again after (the socket file itself).
    expect(owned).toEqual([path.dirname(a), path.dirname(a), path.dirname(b), path.dirname(b)]);
    expect(await get(a, '/api/whoami')).toEqual({ status: 200, body: 'job:job_a' });
    expect(await get(b, '/api/whoami')).toEqual({ status: 200, body: 'member:u1' });
    // Idempotent, and closing removes the socket file.
    expect(await sockets.ensure(jobPrincipal('job_a'))).toBe(a);
    await sockets.close(jobPrincipal('job_a'));
    expect(fs.existsSync(a)).toBe(false);
    expect(sockets.pathOf(jobPrincipal('job_a'))).toBeNull();
  });

  it('isOwn: the request’s socket principal must be this very principal', () => {
    const req = {} as http.IncomingMessage;
    expect(PrincipalSockets.isOwn(req, jobPrincipal('job_a'))).toBe(false);
    tagSocketPrincipal(req, jobPrincipal('job_a'));
    expect(PrincipalSockets.isOwn(req, jobPrincipal('job_a'))).toBe(true);
    expect(PrincipalSockets.isOwn(req, jobPrincipal('job_b'))).toBe(false);
    expect(PrincipalSockets.isOwn(undefined, jobPrincipal('job_a'))).toBe(false);
  });
});
