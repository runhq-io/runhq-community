import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { disabledReport, parseSelfCheckOutput, reportFromProbes, runSelfCheck, secretLinksLine, selfCheckScript, type SelfCheckTargets } from './isolationSelfCheck.js';

const targets: SelfCheckTargets = {
  serverPid: 4242,
  secretFiles: ['/data/remote-browser.key', '/data/server.db'],
  sharedTmpCanary: '/tmp/.canary',
  foreignSocketDir: '/run/runhq/jobs/other',
  ownSocketDir: '/run/runhq/jobs/me',
  sharedTree: '/data/principals/selfcheck-tree',
};

const allOk = [
  'uid=ok', 'caps=ok', 'capbnd=ok', 'nnp=ok', 'server_environ=ok', 'hidepid=ok', 'secret_0=ok', 'secret_1=ok',
  'private_tmp=ok', 'foreign_socket=ok', 'own_socket=ok', 'shared_tree=ok', 'exec=ok',
  'protected_hardlinks=ok', 'protected_symlinks=ok', 'secret_links=ok',
].join('\n');

describe('the isolation self-check', () => {
  it('names every target in a script a real sh accepts', () => {
    const script = selfCheckScript(targets);
    expect(script).toContain('/proc/4242/environ');
    expect(script).toContain("'/data/remote-browser.key'");
    expect(script).toContain("'/run/runhq/jobs/other'");
    expect(spawnSync('/bin/sh', ['-n', '-c', script]).status).toBe(0);
  });

  it('reads a fully passing probe as the strongest level, available', () => {
    const report = reportFromProbes(parseSelfCheckOutput(allOk, 2));
    expect(report).toMatchObject({ enabled: true, level: 'uid+tmp+hidepid', available: true, reason: null });
    expect(report.probes.filter((p) => p.required).map((p) => p.name)).toEqual([
      'uid', 'caps', 'capbnd', 'nnp', 'server_environ', 'hidepid', 'private_tmp', 'foreign_socket', 'own_socket', 'shared_tree', 'exec', 'protected_hardlinks', 'protected_symlinks', 'secret_links', 'secret_0', 'secret_1',
    ]);
  });

  it('withholds browser jobs without a private /tmp (a shared /tmp leaves a job beside every other workload’s files)', () => {
    const noTmp = reportFromProbes(parseSelfCheckOutput(allOk.replace('private_tmp=ok', 'private_tmp=fail'), 2));
    expect(noTmp).toMatchObject({ available: false, level: 'none' });
    expect(noTmp.reason).toContain('private_tmp');
  });

  it('withholds browser jobs when other uids can see a job’s processes (hidepid is required: argv/cmdline leak otherwise)', () => {
    const noHide = reportFromProbes(parseSelfCheckOutput(allOk.replace('hidepid=ok', 'hidepid=fail'), 2));
    expect(noHide).toMatchObject({ available: false, level: 'none' });
    expect(noHide.reason).toContain('hidepid');
  });

  it('withholds browser jobs when a required probe fails, naming it', () => {
    const report = reportFromProbes(parseSelfCheckOutput(allOk.replace('secret_0=ok', 'secret_0=fail /data/remote-browser.key'), 2));
    expect(report.available).toBe(false);
    expect(report.level).toBe('none');
    expect(report.reason).toContain('secret_0');
    expect(report.probes.find((p) => p.name === 'secret_0')).toMatchObject({ ok: false, detail: '/data/remote-browser.key' });
  });

  it('withholds browser jobs where the kernel would let a job hardlink root’s files into a shared tree', () => {
    for (const knob of ['protected_hardlinks', 'protected_symlinks']) {
      const report = reportFromProbes(parseSelfCheckOutput(allOk.replace(`${knob}=ok`, `${knob}=fail`), 2));
      expect([knob, report.available]).toEqual([knob, false]);
    }
    expect(selfCheckScript(targets)).toContain('/proc/sys/fs/protected_hardlinks');
  });

  it('withholds them when a server secret has a second name on the volume (a copy planted before the switch)', async () => {
    expect(secretLinksLine(['/data/remote-browser.key', '/data/server.db'], (f) => (f.endsWith('.key') ? 2 : 1))).toBe(
      'secret_links=fail /data/remote-browser.key has another name on this volume',
    );
    const ok = allOk.replace('secret_links=ok\n', '').replace('\nsecret_links=ok', '');
    const planted = await runSelfCheck(targets, async () => ({ output: ok, error: null }), (f) => (f.endsWith('server.db') ? 3 : 1));
    expect(planted.available).toBe(false);
    expect(planted.reason).toContain('secret_links');
    const clean = await runSelfCheck(targets, async () => ({ output: ok, error: null }), () => 1);
    expect(clean.available).toBe(true);
  });

  it('treats a probe that never answered (the script died) as failed', () => {
    const report = reportFromProbes(parseSelfCheckOutput('uid=ok\ncaps=ok', 2));
    expect(report.available).toBe(false);
    expect(report.probes.find((p) => p.name === 'nnp')).toMatchObject({ ok: false, detail: 'no answer' });
  });

  it('reports the launcher’s own failure as the reason when nothing could run', async () => {
    const report = await runSelfCheck(targets, async () => ({ output: '', error: 'spawn setpriv ENOENT' }));
    expect(report.available).toBe(false);
    expect(report.reason).toBe('Isolation could not be checked: spawn setpriv ENOENT');
  });

  it('a disabled report carries the switch’s reason and no probes', () => {
    expect(disabledReport('Turn it on')).toMatchObject({ enabled: false, level: 'none', available: false, reason: 'Turn it on', probes: [] });
  });
});
