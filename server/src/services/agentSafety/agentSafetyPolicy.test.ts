/**
 * The edition policies and the pieces that read them: sandbox posture
 * (sandboxParamsResolver), coder flags (coderLaunchSafety), approval gates
 * (ApprovalQueue), the egress allowlist, and the one-call wiring.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { COMMUNITY_AGENT_SAFETY_POLICY } from '../../edition/community/agentSafetyPolicy.js';
import { createSandboxParamsResolver } from '../sandbox/sandboxParamsResolver.js';
import { confined, resolverDeps } from './testing.js';
import { coderLaunchSafety } from './coderLaunchSafety.js';
import { ApprovalQueue, gateFor } from './approvalGate.js';
import { DEFAULT_EGRESS_HOSTS, gitRemoteHost, gitRemoteUrlsFromConfig, loopbackPortOf, normalizeEgressHost, projectEgressAllowlist } from '../sandbox/egressAllowlist.js';
import { createAgentSafety } from './createAgentSafety.js';
import { EgressApprovals } from '../sandbox/EgressApprovals.js';

// ---------------------------------------------------------------------------
// Sandbox posture
// ---------------------------------------------------------------------------


describe('sandbox posture by edition', () => {
  it('Community: every project is confined unless its owner marked it trusted', () => {
    const community = { sandboxPolicy: COMMUNITY_AGENT_SAFETY_POLICY.sandbox, egressPolicy: { ...COMMUNITY_AGENT_SAFETY_POLICY.egress, mode: 'open' as const } };
    expect(confined(createSandboxParamsResolver(resolverDeps(community))('p1', 'j1'))).toBe(true);
    expect(confined(createSandboxParamsResolver(resolverDeps({ ...community, flags: { enabled: false, trusted: true } }))('p1', 'j1'))).toBe(false);
    // No folder to confine to: refused (fail closed), not run unwrapped.
    const r = createSandboxParamsResolver(resolverDeps({ ...community, folder: null }))('p1', 'j1');
    expect(r?.state.projectFolder).toBe('');
  });

  it('Community: a confined run gets the egress proxy network; a trusted one does not', () => {
    const net = { mode: 'proxy' as const, proxyUser: 'u', proxyPassword: 'p', socketPath: '/s', tcpPort: 1 };
    const egressNetwork = vi.fn(() => net);
    const deps = { sandboxPolicy: COMMUNITY_AGENT_SAFETY_POLICY.sandbox, egressPolicy: COMMUNITY_AGENT_SAFETY_POLICY.egress, egressNetwork };
    expect(createSandboxParamsResolver(resolverDeps(deps))('p1', 'j1')?.state.network).toEqual(net);
    expect(egressNetwork).toHaveBeenCalledWith('p1', 'j1');
    expect(createSandboxParamsResolver(resolverDeps({ ...deps, flags: { enabled: true, trusted: true } }))('p1', 'j1')?.state.network).toBeUndefined();
    expect(() => createSandboxParamsResolver(resolverDeps({ ...deps, egressNetwork: undefined }))).toThrow(/egress/);
  });

  it('Community: an untrusted job is strict and never inherits the allowlist; a lookup failure fails closed', () => {
    const policy = COMMUNITY_AGENT_SAFETY_POLICY;
    const r = createSandboxParamsResolver(resolverDeps({ sandboxPolicy: policy.sandbox, egressPolicy: { ...policy.egress, mode: 'open' }, untrusted: true }))('p1', 'j1');
    expect(r?.state).toMatchObject({ strict: true, allowlist: [], deniedGlobs: ['.env'] });
    const broken = resolverDeps({ sandboxPolicy: COMMUNITY_AGENT_SAFETY_POLICY.sandbox });
    broken.projectService = { get: () => { throw new Error('db down'); } };
    expect(createSandboxParamsResolver(broken)('p1', 'j1')?.state).toMatchObject({ strict: true, projectFolder: '' });
  });
});

// ---------------------------------------------------------------------------
// Coder flags
// ---------------------------------------------------------------------------

describe('coderLaunchSafety', () => {
  const community = coderLaunchSafety(COMMUNITY_AGENT_SAFETY_POLICY.coderPermissions, COMMUNITY_AGENT_SAFETY_POLICY.approvals);

  it('Community: bypass only when confined', () => {
    expect(community.claudePermissionMode('bypassPermissions', false)).toBe('default');
    expect(community.claudePermissionMode('acceptEdits', false)).toBe('acceptEdits');
    expect(community.claudePermissionMode('bypassPermissions', true)).toBe('bypassPermissions');
    expect(community.claudeBypassSwitchable(true, false)).toBe(false);
    expect(community.codex({ sandbox: 'danger-full-access', approvalPolicy: 'never' }, false)).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    expect(community.codex({ sandbox: 'danger-full-access', approvalPolicy: 'never' }, true)).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
    expect(JSON.parse(community.claudeSettings(false, null)!)).toEqual({ permissions: { disableBypassPermissionsMode: 'disable' } });
    expect(community.claudeSettings(true, null)).toBeNull();
    expect(community.gatesCoderTools).toBe(true);
  });

});

// ---------------------------------------------------------------------------
// Approval gates
// ---------------------------------------------------------------------------

describe('ApprovalQueue', () => {
  afterEach(() => vi.useRealTimers());
  const req = { kind: 'egress-host' as const, projectId: 'p', jobId: 'j', subject: 'evil.example:443', summary: 's', offerAlways: true };

  it('holds until a person answers; identical requests share one approval', async () => {
    const changes: number[] = [];
    const q = new ApprovalQueue({ onChange: (p) => changes.push(p.length) });
    const a = q.request(req);
    const b = q.request(req);
    expect(q.list()).toHaveLength(1);
    expect(q.answer(q.list()[0].id, 'allowAlways')).toBe(true);
    await expect(a).resolves.toBe('allowAlways');
    await expect(b).resolves.toBe('allowAlways');
    expect(changes).toEqual([1, 0]);
    expect(q.answer('nope', 'allow')).toBe(false);
  });

  it('fails closed: unanswered = deny; "always" is downgraded where it was not offered', async () => {
    vi.useFakeTimers();
    const q = new ApprovalQueue({ timeoutMs: 1000 });
    const p = q.request(req);
    vi.advanceTimersByTime(1001);
    await expect(p).resolves.toBe('deny');
    const once = q.request({ ...req, offerAlways: false });
    q.answer(q.list()[0].id, 'allowAlways');
    await expect(once).resolves.toBe('allow');
  });

  it('gateFor: only the kinds the policy gates wait; with no queue wired they are denied', async () => {
    await expect(gateFor({ ...COMMUNITY_AGENT_SAFETY_POLICY.approvals, deploy: false }, undefined, 'deploy')({ projectId: 'p', jobId: null, subject: 'prod', summary: '' })).resolves.toBe('allow');
    await expect(gateFor(COMMUNITY_AGENT_SAFETY_POLICY.approvals, undefined, 'deploy')({ projectId: 'p', jobId: null, subject: 'prod', summary: '' })).resolves.toBe('deny');
    const q = new ApprovalQueue();
    const p = gateFor(COMMUNITY_AGENT_SAFETY_POLICY.approvals, q, 'deploy')({ projectId: 'p', jobId: null, subject: 'prod', summary: '' });
    expect(q.list()[0]).toMatchObject({ kind: 'deploy', subject: 'prod' });
    q.answer(q.list()[0].id, 'deny');
    await expect(p).resolves.toBe('deny');
  });
});

// ---------------------------------------------------------------------------
// Egress allowlist
// ---------------------------------------------------------------------------

describe('egress allowlist', () => {
  it('defaults to the package registries', () => {
    for (const h of ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'proxy.golang.org', 'rubygems.org']) expect(DEFAULT_EGRESS_HOSTS).toContain(h);
  });

  it('adds the git host, model endpoints and approved hosts; rejects IPs and junk', () => {
    const list = projectEgressAllowlist({
      defaultHosts: ['registry.npmjs.org'],
      gitRemotes: ['git@github.com:a/b.git', 'https://gitlab.example.com/a/b'],
      modelEndpoints: ['https://api.anthropic.com/v1', 'https://llm.internal.example:8443'],
      approvedHosts: ['cdn.example.com', '10.0.0.1', '*.example.org', 'not a host'],
    });
    expect(list).toEqual([
      '*.example.org', 'api.anthropic.com', 'cdn.example.com', 'codeload.github.com', 'github.com', 'gitlab.example.com',
      'llm.internal.example', 'objects.githubusercontent.com', 'registry.npmjs.org',
    ]);
    expect(normalizeEgressHost('::1')).toBeNull();
    expect(gitRemoteHost('ssh://git@host.example:22/a/b')).toBe('host.example');
    expect(gitRemoteUrlsFromConfig('[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:a/b.git\n\tpushurl = https://x.example/a\n[branch "main"]\n\turl = nope')).toEqual(['git@github.com:a/b.git', 'https://x.example/a']);
  });

  it('approved hosts persist per project in a 0600 file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-approvals-'));
    const store = new EgressApprovals(path.join(dir, 'egress'));
    store.add('p1', 'API.Example.com.');
    store.add('p1', 'api.example.com');
    expect(store.list('p1')).toEqual(['api.example.com']);
    expect(new EgressApprovals(path.join(dir, 'egress')).list('p1')).toEqual(['api.example.com']);
    expect(fs.statSync(path.join(dir, 'egress', 'approved-hosts.json')).mode & 0o777).toBe(0o600);
    expect(() => store.add('p1', '127.0.0.1')).toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// One-call wiring
// ---------------------------------------------------------------------------

describe('createAgentSafety', () => {
  const projects = [{ id: 'p1', startingFolder: '/srv/p1', baseBranch: 'develop', deployConfig: { environments: [{ command: 'fly deploy', branch: 'prod' }] } }];
  const deps = (dataDir: string) => ({
    dataDir,
    home: '/home/o',
    projects: { get: (id: string) => projects.find((p) => p.id === id) ?? null, list: () => projects },
    jobs: { get: () => ({ projectId: 'p1' }) },
  });

  it('Community: deny list, read-only checkout, a started egress proxy, gate hook for the project\'s branches and deploy commands', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-community-'));
    const s = await createAgentSafety({ ...deps(dir), policy: COMMUNITY_AGENT_SAFETY_POLICY });
    expect(s.sandboxSpawnOptions.hostDenyPaths).toEqual(expect.arrayContaining(['/home/o/.ssh', '/home/o/.aws', '/home/o/.config/gh', '/home/o/.gnupg', dir]));
    expect(s.sandboxSpawnOptions.projectCheckout).toBe('readonly');
    expect(s.sandboxSpawnOptions.helperFiles?.[0]).toMatch(/claudeGateHook\.m[jt]s$/);
    expect(s.egressNetwork!('p1', 'j1')).toMatchObject({ mode: 'proxy', socketPath: path.join(dir, 'egress', 'proxy.sock') });
    const gate = s.claudeGateSettings({ cwd: '/srv/p1/src' }) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
    const cfg = JSON.parse(Buffer.from(gate.hooks.PreToolUse[0].hooks[0].command.split(' ').pop()!, 'base64url').toString());
    expect(cfg).toEqual({ protectedBranches: expect.arrayContaining(['develop', 'main', 'prod']), deployCommands: ['fly deploy'] });
    const guard = s.coderShellGuard({ jobId: 'j', projectId: 'p1', confined: false, cwd: '/srv/p1' });
    expect(Object.keys(guard)).toEqual(['BASH_FUNC_claude%%', 'BASH_FUNC_codex%%']);
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("a project's model gateway on this machine", () => {
  it('is a loopback port to forward; any other host is not', () => {
    expect(loopbackPortOf('http://127.0.0.1:11434')).toBe(11434);
    expect(loopbackPortOf('http://localhost:11434/v1')).toBe(11434);
    expect(loopbackPortOf('http://[::1]:8080')).toBe(8080);
    expect(loopbackPortOf('http://127.0.0.1')).toBe(80);
    expect(loopbackPortOf('https://litellm.example.com')).toBeNull();
    expect(loopbackPortOf('http://10.0.0.5:11434')).toBeNull();
    expect(loopbackPortOf('not a url')).toBeNull();
  });

  it("is forwarded into that project's confined runs only", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-forward-'));
    const projects = [{ id: 'p1', startingFolder: '/srv/p1' }, { id: 'p2', startingFolder: '/srv/p2' }];
    const s = await createAgentSafety({
      dataDir: dir,
      home: '/home/o',
      projects: { get: (id: string) => projects.find((p) => p.id === id) ?? null, list: () => projects },
      jobs: { get: () => ({ projectId: 'p1' }) },
      projectModelEndpoints: (projectId) => (projectId === 'p1' ? ['http://127.0.0.1:11434', 'https://gw.example.com', 'http://localhost:11434/v1'] : []),
      policy: COMMUNITY_AGENT_SAFETY_POLICY,
    });
    expect(s.egressNetwork!('p1', 'j1')).toMatchObject({ mode: 'proxy', loopbackPorts: [11434] });
    expect(s.egressNetwork!('p2', 'j2')).toMatchObject({ mode: 'proxy', loopbackPorts: [] });
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
