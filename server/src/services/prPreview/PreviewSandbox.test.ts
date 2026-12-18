// server/src/services/prPreview/PreviewSandbox.test.ts
import { describe, it, expect, vi } from 'vitest';
import { wrapCommand, netnsName, subnetFor, provision, type SandboxSpec, type ExecFn } from './PreviewSandbox.js';

const spec: SandboxSpec = {
  jobId: 'job_abc',
  worktreePath: '/wt/job_abc',
  dataDir: '/data/job_abc',
  port: 3101,
  netns: 'preview_job_abc',
  previewId: 'pv_123',
  proxyUrl: 'http://10.200.1.1:8080',
};

describe('wrapCommand', () => {
  it('runs inside the netns then bwrap, FS-confined to worktree + data', () => {
    const { exec, args } = wrapCommand(spec, 'npm run dev');
    expect(exec).toBe('ip');
    expect(args.slice(0, 3)).toEqual(['netns', 'exec', 'preview_job_abc']);
    expect(args).toContain('bwrap');
    // worktree + data bound rw; system dirs ro
    expect(args).toEqual(expect.arrayContaining(['--bind', '/wt/job_abc', '/work']));
    expect(args).toEqual(expect.arrayContaining(['--bind', '/data/job_abc', '/data']));
    expect(args).toEqual(expect.arrayContaining(['--ro-bind', '/usr', '/usr']));
  });

  it('clears env and injects ONLY safe vars (no host secrets pass through)', () => {
    const { args } = wrapCommand(spec, 'npm run dev');
    expect(args).toContain('--clearenv');
    expect(args).toEqual(expect.arrayContaining(['--setenv', 'PREVIEW_ID', 'pv_123']));
    expect(args).toEqual(expect.arrayContaining(['--setenv', 'RUNHQ_PREVIEW', '1']));
    // PORT is exported inside the inner shell command (not as a bwrap setenv) so the dev server sees it
    const inner = args[args.length - 1];
    expect(inner).toContain('export PORT=3101;');
    expect(inner).toContain('npm run dev');
  });

  it('sets proxy env vars so egress routes through the allowlist proxy', () => {
    const { args } = wrapCommand(spec, 'npm run dev');
    expect(args).toEqual(
      expect.arrayContaining(['--setenv', 'HTTPS_PROXY', 'http://10.200.1.1:8080']),
    );
    expect(args).toEqual(
      expect.arrayContaining(['--setenv', 'HTTP_PROXY', 'http://10.200.1.1:8080']),
    );
  });

  it('does NOT pass --unshare-net (network ns is supplied by ip netns exec)', () => {
    const { args } = wrapCommand(spec, 'npm run dev');
    expect(args).not.toContain('--unshare-net');
  });

  it('invokes bash -lc with the inner command', () => {
    const { args } = wrapCommand(spec, 'npm run dev');
    const bashIdx = args.indexOf('/bin/bash');
    expect(bashIdx).toBeGreaterThan(-1);
    expect(args[bashIdx + 1]).toBe('-lc');
    expect(args[bashIdx + 2]).toContain('npm run dev');
  });

  it('netnsName is deterministic and namespaced', () => {
    expect(netnsName('job_abc')).toBe('preview_job_abc');
  });

  it('netnsName sanitizes non-alphanumeric characters', () => {
    expect(netnsName('job-abc/xyz')).toBe('preview_job_abc_xyz');
  });
});

describe('provision (fail-closed)', () => {
  it('rejects when the namespace cannot be verified, even though `netns add` is swallowed', async () => {
    // Mirrors a host without CAP_SYS_ADMIN: `ip netns add` "succeeds" as far as
    // tryRun is concerned (its error is swallowed for idempotency), but the
    // namespace is not actually usable. The verification no-op must surface that
    // as a thrown error so the caller fails CLOSED rather than handing back a
    // broken `ip netns exec` command.
    const run: ExecFn = vi.fn(async (cmd, args) => {
      if (cmd === 'ip' && args[0] === 'netns' && args[1] === 'exec' && args[args.length - 1] === 'true') {
        throw new Error('Cannot open network namespace "preview_job_abc": No such file or directory');
      }
      // `ip netns add` and everything else "succeed" (swallowed by tryRun anyway).
    });

    await expect(provision(spec, [], run)).rejects.toThrow(/Cannot open network namespace/);

    // It must abort at the verification step — never reaching veth/proxy setup.
    const calls = (run as unknown as { mock: { calls: [string, string[]][] } }).mock.calls;
    expect(calls.some(([, args]) => args.includes('veth'))).toBe(false);
  });
});

describe('subnetFor', () => {
  it('is deterministic — same jobId always returns the same subnet', () => {
    const a = subnetFor('job_abc');
    const b = subnetFor('job_abc');
    expect(a).toEqual(b);
  });

  it('gives distinct /30 subnets for distinct jobIds', () => {
    // These two jobIds should hash to different buckets
    const a = subnetFor('job_aaa');
    const b = subnetFor('job_bbb');
    expect(a.subnet).not.toBe(b.subnet);
    expect(a.n).not.toBe(b.n);
  });

  it('returns well-formed IP addresses and subnet', () => {
    const { n, hostIp, nsIp, subnet } = subnetFor('job_xyz');
    expect(hostIp).toBe(`10.200.${n}.1`);
    expect(nsIp).toBe(`10.200.${n}.2`);
    expect(subnet).toBe(`10.200.${n}.0/30`);
  });

  it('vethHost and vethNs are at most 15 chars (kernel limit)', () => {
    // Test a large sample of job IDs to ensure no veth name exceeds 15 chars
    const jobs = [
      'a', 'b', 'job_abc', 'job_xyz', 'some-very-long-job-id-that-is-quite-descriptive',
      '123', 'preview_test', 'ws_example2_bbbbbb', 'pr_preview_job_001',
    ];
    for (const jobId of jobs) {
      const { vethHost, vethNs } = subnetFor(jobId);
      expect(vethHost.length).toBeLessThanOrEqual(15);
      expect(vethNs.length).toBeLessThanOrEqual(15);
    }
  });

  it('n is in the range 1..254', () => {
    const jobs = Array.from({ length: 20 }, (_, i) => `job_${i}`);
    for (const jobId of jobs) {
      const { n } = subnetFor(jobId);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n).toBeLessThanOrEqual(254);
    }
  });

  it('proxyPort is unique per subnet (derived from n)', () => {
    const a = subnetFor('job_aaa');
    const b = subnetFor('job_bbb');
    // Since proxyPort = 18000 + n and n differs, proxyPorts must differ too
    expect(a.proxyPort).not.toBe(b.proxyPort);
  });

  it('vethHost is prefixed with vh_ and vethNs with vn_', () => {
    const { n, vethHost, vethNs } = subnetFor('job_abc');
    expect(vethHost).toBe(`vh_${n}`);
    expect(vethNs).toBe(`vn_${n}`);
  });
});
