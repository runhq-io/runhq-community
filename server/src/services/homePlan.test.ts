/**
 * Root never writes into a home it does not own by path (homePlan.ts): a job's links in its own HOME cannot send the
 * server's writes (the mirrored sign-in, the seeded config, the trust list) anywhere else. Real files, real uids:
 * runs only as root on Linux with setpriv (skips elsewhere).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applyHomePlan } from './homePlan.js';
import { prepareCoderHome, syncOwnerCredentials } from './coderHome.js';

const asRoot = process.platform === 'linux' && process.geteuid?.() === 0 && ['/usr/bin/setpriv', '/bin/setpriv'].some((p) => fs.existsSync(p));
const JOB_UID = 231_907;

describe.skipIf(!asRoot)('a job-owned home, written by root', () => {
  let base: string;
  let home: string;
  let ownerHome: string;
  let victims: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-plan-'));
    fs.chmodSync(base, 0o755);
    // What only root may write: a directory and a file the job's links point at.
    victims = path.join(base, 'root-only');
    fs.mkdirSync(victims, { mode: 0o755 });
    fs.writeFileSync(path.join(victims, 'passwd'), '{"precious":true}\n', { mode: 0o644 });
    ownerHome = path.join(base, 'owner');
    fs.mkdirSync(path.join(ownerHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(ownerHome, '.claude', '.credentials.json'), '{"token":"owner-signin"}');
    home = path.join(base, 'job-home');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.chownSync(home, JOB_UID, JOB_UID);
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  const asJob = (fn: () => void) => {
    // Plant as the job would (the files are the job's own).
    fn();
    for (const name of fs.readdirSync(home)) fs.lchownSync(path.join(home, name), JOB_UID, JOB_UID);
  };

  it('a planted ~/.claude -> root dir: the mirrored sign-in never lands there', () => {
    asJob(() => fs.symlinkSync(victims, path.join(home, '.claude')));
    expect(() => syncOwnerCredentials(ownerHome, home)).not.toThrow(); // .claude is no directory of the home: skipped
    expect(() => prepareCoderHome(home, ownerHome)).toThrow(/as its owner failed/);
    expect(fs.readdirSync(victims)).toEqual(['passwd']);
  });

  it('a planted ~/.claude.json -> root file: neither seeded nor trust-merged through', () => {
    asJob(() => fs.symlinkSync(path.join(victims, 'passwd'), path.join(home, '.claude.json')));
    prepareCoderHome(home, ownerHome, '/srv/project');
    expect(fs.readFileSync(path.join(victims, 'passwd'), 'utf8')).toBe('{"precious":true}\n');
    // The link was replaced (renamed over), not written through: the job's own file now.
    const st = fs.lstatSync(path.join(home, '.claude.json'));
    expect(st.isFile()).toBe(true);
    expect(st.uid).toBe(JOB_UID);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects['/srv/project'].hasTrustDialogAccepted).toBe(true);
    // The sign-in mirrored, owned by the job, unreadable to others.
    const cred = path.join(home, '.claude', '.credentials.json');
    expect(fs.readFileSync(cred, 'utf8')).toBe('{"token":"owner-signin"}');
    expect([fs.statSync(cred).uid, fs.statSync(cred).mode & 0o777]).toEqual([JOB_UID, 0o600]);
  });

  it('a dangling ~/.profile -> a new root path: nothing is created there', () => {
    const target = path.join(victims, 'cron-job');
    asJob(() => fs.symlinkSync(target, path.join(home, '.profile')));
    applyHomePlan(home, [{ op: 'write', rel: '.profile', b64: Buffer.from('echo hi\n').toString('base64'), mode: 0o600, when: 'absent' }]);
    applyHomePlan(home, [{ op: 'write', rel: '.bashrc', b64: Buffer.from('x').toString('base64'), mode: 0o600, when: 'always' }]);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('a plan that names a path outside the home is refused', () => {
    expect(() => applyHomePlan(home, [{ op: 'write', rel: '../root-only/passwd', b64: '', mode: 0o600, when: 'always' }])).toThrow(/outside the home/);
    expect(fs.readFileSync(path.join(victims, 'passwd'), 'utf8')).toBe('{"precious":true}\n');
  });
});
