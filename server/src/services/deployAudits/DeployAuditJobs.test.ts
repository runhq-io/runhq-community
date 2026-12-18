import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DeployAudit } from '@runhq/server-protocol';
import { WorktreeManager } from '../WorktreeManager.js';
import { DeployAuditJobs, deployAuditJobName } from './DeployAuditJobs.js';
import { DeployAuditRunError } from './DeployAuditRunner.js';
import { DeployAuditSkillError } from './DeployAuditSkillStore.js';

const dirs: string[] = [];
const tmp = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

function makeRepo(): string {
  const repo = tmp('auditjob-repo-');
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'index.php'), '<?php echo 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}

/** A skill as the store resolves it: its own dir with SKILL.md, companions, a nested file, a `.git` and a symlink. */
function makeSkill() {
  const root = tmp('skill-');
  const dir = path.join(root, 'skills', 'security-audit');
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: security-audit\n---\n# Security Audit\n');
  fs.writeFileSync(path.join(dir, 'HUNTING.md'), 'hunt\n');
  fs.writeFileSync(path.join(dir, 'nested', 'report-schema.json'), '{}\n');
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref\n');
  fs.symlinkSync('/etc/passwd', path.join(dir, 'leak'));
  return { name: 'security-audit', description: 'Security guidance', dir, skillFile: path.join(dir, 'SKILL.md'), commit: 'c0ffee', staleReason: null };
}

const AUDIT = (over: Partial<DeployAudit> = {}): DeployAudit => ({
  id: 'daud_sec', name: 'Security', kind: 'security', instructions: 'find holes', scope: 'project', blockAt: 'high', enabled: true,
  skillUrl: 'https://github.com/cloudflare/security-audit-skill', ...over,
});

function setup(opts: { skill?: ReturnType<typeof makeSkill> | Error; coder?: 'claude' | 'codex' | null; startJob?: any } = {}) {
  const repo = makeRepo();
  const worktrees = new WorktreeManager(tmp('auditjob-wt-'));
  const skill = opts.skill ?? makeSkill();
  const startJob = opts.startJob ?? vi.fn(async () => ({ jobId: 'job-9' }));
  const jobs = new DeployAuditJobs({
    skills: { resolve: vi.fn(async () => { if (skill instanceof Error) throw skill; return skill; }) },
    resolveCoder: () => (opts.coder === undefined ? 'claude' : opts.coder),
    preferredCoder: () => 'codex',
    worktrees,
    startJob,
    closeJob: vi.fn(async () => undefined),
    completeJob: vi.fn(),
  });
  const req = {
    audit: AUDIT(), projectId: 'p1', projectName: 'acme-v3', folder: repo, environmentName: 'patch (staging)', branch: 'main',
    commitSha: git(repo, 'rev-parse', 'HEAD'), review: { kind: 'project' as const, widenedReason: null }, deployWaits: true,
  };
  return { repo, jobs, startJob, req };
}

describe('DeployAuditJobs.start', () => {
  it('starts the job in a snapshot holding a copy of the skill and a git-ignored output dir', async () => {
    const { repo, jobs, startJob, req } = setup();
    const started = await jobs.start(req);
    expect(started.jobId).toBe('job-9');

    const call = startJob.mock.calls[0][0];
    expect(call).toMatchObject({ projectId: 'p1', coder: 'claude', name: deployAuditJobName(req.audit, 'patch (staging)') });
    const wt = call.worktree.worktreePath;
    expect(started.worktreePath).toBe(wt);
    expect(call.worktree.branch).toMatch(/^audit-[0-9a-f]{8}$/);
    expect(fs.readFileSync(path.join(wt, 'index.php'), 'utf8')).toBe('<?php echo 1;\n');

    // The skill, copied into the job's own tree — no `.git`, no links.
    const skillDir = path.join(wt, '.runhq-audit', 'skill');
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('# Security Audit');
    expect(fs.existsSync(path.join(skillDir, 'nested', 'report-schema.json'))).toBe(true);
    expect(fs.existsSync(path.join(skillDir, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(skillDir, 'leak'))).toBe(false);
    expect(fs.existsSync(path.join(wt, '.runhq-audit', 'output'))).toBe(true);
    // Nothing of .runhq-audit is part of the tree under review.
    fs.writeFileSync(path.join(wt, '.runhq-audit', 'output', 'answer.json'), '{}');
    expect(git(wt, 'status', '--porcelain')).toBe('');

    expect(call.prompt).toContain(`${skillDir}/SKILL.md`);
    expect(call.prompt).toContain(`runhq audit report ${path.join(wt, '.runhq-audit', 'output', 'answer.json')}`);
    expect(call.prompt).toContain('acme-v3');
    // The deploy's checkout is untouched.
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses with no coder signed in, naming the one to sign in, and creates nothing', async () => {
    const { jobs, startJob, req } = setup({ coder: null });
    const err = await jobs.start(req).catch((e) => e);
    expect(err).toBeInstanceOf(DeployAuditRunError);
    expect(err.signInNeeded).toBe('codex');
    expect(startJob).not.toHaveBeenCalled();
  });

  it('a skill that cannot be fetched fails the audit before a snapshot is taken', async () => {
    const { repo, jobs, req } = setup({ skill: new DeployAuditSkillError('Could not fetch the skill: 404') });
    await expect(jobs.start(req)).rejects.toThrow('Could not fetch the skill: 404');
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('removes the snapshot when the job cannot be started', async () => {
    const startJob = vi.fn(async () => { throw new Error('Could not set up the job\'s chat'); });
    const { repo, jobs, req } = setup({ startJob });
    const err = await jobs.start(req).catch((e) => e);
    expect(err).toBeInstanceOf(DeployAuditRunError);
    expect(err.message).toMatch(/Could not start the audit job: Could not set up the job's chat/);
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(repo, 'branch', '--list', 'audit-*')).toBe('');
  });
});
