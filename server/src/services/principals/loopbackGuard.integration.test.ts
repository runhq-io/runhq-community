/**
 * The relay attack on a private job's loopback ports, with real uids and the real kernel (root only, nftables
 * present): another job's uid connects to 127.0.0.1:<port> (and ::1, and the machine's own address) of a private
 * job's listener. With the loopback guard installed it gets nothing; the job itself and root (the server's preview
 * proxy) still do. The table is a throwaway one of this test's own name, removed afterwards: the machine's guard (if
 * any) is never touched.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import { LoopbackGuard, findNft, loopbackRuleset } from './LoopbackGuard.js';

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const canRun = isRoot && !!findNft() && process.platform === 'linux';

const PRIVATE_UID = 299_991;
const OTHER_JOB_UID = 299_992;
const table = `runhq_loopback_test_${process.pid}`;
const guard = new LoopbackGuard({ table });
const kids: ChildProcess[] = [];

afterAll(() => {
  for (const k of kids) k.kill('SIGKILL');
  if (canRun) guard.remove();
});

/** A TCP server as `uid`, answering "secret" to whoever connects, on `host`. Resolves its port. */
function listener(uid: number, host: string): Promise<number> {
  const code = `const s=require('net').createServer(c=>c.end('secret')).listen(0,${JSON.stringify(host)},()=>console.log(s.address().port))`;
  const k = spawn(process.execPath, ['-e', code], { uid, gid: uid, stdio: ['ignore', 'pipe', 'inherit'] });
  kids.push(k);
  return new Promise((resolve) => k.stdout!.once('data', (d) => resolve(Number(String(d).trim()))));
}

/** What `uid` reads from host:port within 1.5 s ('' when the connection never completes). */
function readAs(uid: number, host: string, port: number): Promise<string> {
  const code = `const s=require('net').connect(${port},${JSON.stringify(host)});let d='';s.on('data',x=>d+=x);s.on('end',()=>{process.stdout.write(d);process.exit(0)});s.on('error',()=>process.exit(0));setTimeout(()=>process.exit(0),1500)`;
  const k = spawn(process.execPath, ['-e', code], { uid, gid: uid, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  k.stdout!.on('data', (d) => (out += d));
  return new Promise((resolve) => k.on('exit', () => resolve(out)));
}

function localAddress(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

describe.skipIf(!canRun)('the loopback guard (root, real uids, real kernel)', { timeout: 30_000 }, () => {
  it('without it, another job’s uid reads a private job’s port over loopback (the relay)', async () => {
    guard.remove();
    const port = await listener(PRIVATE_UID, '127.0.0.1');
    expect(await readAs(OTHER_JOB_UID, '127.0.0.1', port)).toBe('secret');
  });

  it('with it, no other uid completes a connection to a private job’s ports, on any local address; the job and root do', async () => {
    guard.install([]);
    guard.protect(PRIVATE_UID);
    expect(guard.verify()).toBeNull();
    const v4 = await listener(PRIVATE_UID, '127.0.0.1');
    expect(await readAs(OTHER_JOB_UID, '127.0.0.1', v4)).toBe('');
    expect(await readAs(PRIVATE_UID, '127.0.0.1', v4)).toBe('secret');
    expect(await readAs(0, '127.0.0.1', v4)).toBe('secret');
    const any = await listener(PRIVATE_UID, '::');
    expect(await readAs(OTHER_JOB_UID, '::1', any)).toBe('');
    const own = localAddress();
    if (own) expect(await readAs(OTHER_JOB_UID, own, any)).toBe('');
    expect(await readAs(PRIVATE_UID, '::1', any)).toBe('secret');
    // The other job's own (team) listener stays reachable to everyone, the private job included.
    const team = await listener(OTHER_JOB_UID, '127.0.0.1');
    expect(await readAs(PRIVATE_UID, '127.0.0.1', team)).toBe('secret');
  });

  it('reports a guard that lost its rules (a flushed table)', () => {
    guard.install([PRIVATE_UID]);
    expect(guard.verify()).toBeNull();
    guard.remove();
    expect(guard.verify()).toMatch(/not installed/);
  });
});

describe('the loopback ruleset', () => {
  it('records the originator, and drops a private uid’s packets on any connection it or root did not open', () => {
    const text = loopbackRuleset([200_007, 200_003], 't');
    expect(text).toContain('map originator { typeof meta skuid : ct mark; elements = { 0 : 0, 200003 : 200003, 200007 : 200007 } }');
    expect(text).toContain('set allowed { typeof meta skuid . ct mark; elements = { 200003 . 200003, 200003 . 0, 200007 . 200007, 200007 . 0 } }');
    expect(text).toContain('meta skuid @private_uids meta skuid . ct mark != @allowed counter drop');
    expect(text.indexOf('delete table inet t')).toBeLessThan(text.indexOf('table inet t {\n'));
  });
});
