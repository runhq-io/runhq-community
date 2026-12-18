import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DeployAudit } from '@runhq/server-protocol';
import { DEPLOY_AUDIT_RESULT_SCHEMA } from '@runhq/server-protocol';
import { DeployAuditRunner, DeployAuditRunError } from './DeployAuditRunner.js';
import { HeadlessCoderError, HeadlessCoderSignInError } from '../headlessCoder.js';
import { DeployAuditSkillStore, DeployAuditSkillError, findSkillFiles, parseSkillFrontMatter } from './DeployAuditSkillStore.js';
import { buildDeployAuditPrompt } from './deployAuditPrompt.js';
import { buildDeployAuditJobBrief } from './deployAuditJobBrief.js';

const AUDIT = (over: Partial<DeployAudit> = {}): DeployAudit => ({
  id: 'daud_sec', name: 'Security', kind: 'security', instructions: 'Find vulnerabilities.', scope: 'changes',
  blockAt: 'high', enabled: true, ...over,
});

const tmpDirs: string[] = [];
const tmp = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

/** A local repo laid out like cloudflare/security-audit-skill: skills/<name>/SKILL.md + companions. */
function makeSkillRepo(skills: Array<{ dir: string; name: string; description?: string }>): string {
  const repo = tmp('skill-repo-');
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), '# skills\n');
  for (const s of skills) {
    const dir = path.join(repo, 'skills', s.dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${s.name}\n${s.description ? `description: ${s.description}\n` : ''}---\n\n# ${s.name}\n`);
    fs.writeFileSync(path.join(dir, 'HUNTING.md'), 'how to hunt\n');
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}

describe('DeployAuditSkillStore', () => {
  it('clones the skill repo once, then refreshes it, and finds the skill by name', async () => {
    const repo = makeSkillRepo([{ dir: 'security-audit', name: 'security-audit', description: 'Security guidance' }, { dir: 'other', name: 'other' }]);
    const dataDir = tmp('data-');
    // A file:// URL stands in for https here; the store itself does not judge URLs (the config normalizer does).
    const store = new DeployAuditSkillStore({ dataDir });

    const first = await store.resolve(`file://${repo}`, 'security-audit');
    expect(first.name).toBe('security-audit');
    expect(first.description).toBe('Security guidance');
    expect(fs.readFileSync(first.skillFile, 'utf8')).toContain('# security-audit');
    expect(fs.existsSync(path.join(first.dir, 'HUNTING.md'))).toBe(true);
    expect(first.staleReason).toBeNull();

    // The published skill changes → the next run follows the new version.
    fs.writeFileSync(path.join(repo, 'skills', 'security-audit', 'HUNTING.md'), 'v2\n');
    git(repo, 'commit', '-qam', 'v2');
    const second = await store.resolve(`file://${repo}`, 'security-audit');
    expect(fs.readFileSync(path.join(second.dir, 'HUNTING.md'), 'utf8')).toBe('v2\n');
    expect(second.commit).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it('uses the first skill when none is named, and names the choices when the named one is missing', async () => {
    const repo = makeSkillRepo([{ dir: 'b', name: 'beta' }, { dir: 'a', name: 'alpha' }]);
    const store = new DeployAuditSkillStore({ dataDir: tmp('data-') });
    expect((await store.resolve(`file://${repo}`)).name).toBe('alpha');
    await expect(store.resolve(`file://${repo}`, 'gamma')).rejects.toThrow(/no skill named "gamma" — it has "alpha", "beta"/);
  });

  it('keeps using the cached copy when a refresh fails, and says so', async () => {
    const repo = makeSkillRepo([{ dir: 's', name: 's' }]);
    const dataDir = tmp('data-');
    const url = `file://${repo}`;
    await new DeployAuditSkillStore({ dataDir }).resolve(url);
    fs.rmSync(repo, { recursive: true, force: true }); // the network went away
    const again = await new DeployAuditSkillStore({ dataDir }).resolve(url);
    expect(again.name).toBe('s');
    expect(again.staleReason).toMatch(/could not fetch the latest version/);
  });

  it('fails clearly when the repo cannot be fetched the first time', async () => {
    const store = new DeployAuditSkillStore({ dataDir: tmp('data-') });
    await expect(store.resolve(`file://${path.join(os.tmpdir(), 'no-such-skill-repo-xyz')}`)).rejects.toBeInstanceOf(DeployAuditSkillError);
  });

  it('reads front matter and orders SKILL.md files shallowest first', () => {
    expect(parseSkillFrontMatter('---\nname: "x"\ndescription: Does y\n---\nbody')).toEqual({ name: 'x', description: 'Does y' });
    expect(parseSkillFrontMatter('no front matter')).toEqual({ name: null, description: null });
    const root = tmp('skills-');
    fs.mkdirSync(path.join(root, 'skills', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills', 'deep', 'SKILL.md'), '');
    fs.writeFileSync(path.join(root, 'SKILL.md'), '');
    expect(findSkillFiles(root).map((f) => path.relative(root, f))).toEqual(['SKILL.md', path.join('skills', 'deep', 'SKILL.md')]);
  });
});

describe('buildDeployAuditPrompt', () => {
  const skill = { name: 'security-audit', description: null, dir: '/cache/s', skillFile: '/cache/s/SKILL.md', commit: 'c', staleReason: null };

  it('scopes a changes audit to the shipped commits, with the diff and the skill to follow', () => {
    const prompt = buildDeployAuditPrompt({
      audit: AUDIT(), folder: '/repo', environmentName: 'production', branch: 'main', commitSha: 'bbbbbbbbbbbbbbbb',
      changes: { fromSha: 'aaaaaaaaaaaaaaaa', toSha: 'bbbbbbbbbbbbbbbb', since: 'deploy', files: [{ path: 'src/a.ts', added: 3, deleted: 1 }], fileCount: 1, diff: '+x', truncated: false },
      skill,
    });
    expect(prompt).toContain('"Security" audit on code that is about to be deployed to production');
    expect(prompt).toContain('Find vulnerabilities.');
    expect(prompt).toContain('aaaaaaaaaaaa...bbbbbbbbbbbb since the last successful deploy to production');
    expect(prompt).toContain('- src/a.ts (+3 -1)');
    expect(prompt).toContain('```diff\n+x\n```');
    expect(prompt).toContain('Its instructions are in /cache/s/SKILL.md');
    expect(prompt).toContain('do not create output directories or report files');
  });

  it('says a changes audit reviews from its own last pass when it has one', () => {
    const prompt = buildDeployAuditPrompt({
      audit: AUDIT(), folder: '/repo', environmentName: 'production', branch: 'main', commitSha: 'bbbbbbbbbbbbbbbb',
      changes: { fromSha: 'aaaaaaaaaaaaaaaa', toSha: 'bbbbbbbbbbbbbbbb', since: 'audit', files: [], fileCount: 0, diff: '', truncated: false },
      skill: null,
    });
    expect(prompt).toContain('aaaaaaaaaaaa...bbbbbbbbbbbb since this audit last passed.');
  });

  it('asks for the coverage, with a partial review saying it is partial', () => {
    const prompt = buildDeployAuditPrompt({
      audit: AUDIT(), folder: '/repo', environmentName: 'staging', branch: 'main', commitSha: 'b'.repeat(16),
      changes: { fromSha: 'a'.repeat(16), toSha: 'b'.repeat(16), since: 'deploy', files: [], fileCount: 0, diff: '', truncated: false },
      skill: null,
    });
    expect(prompt).toContain('`coverage`');
    expect(prompt).toContain('`complete: true` only when you reviewed every changed file');
    expect(prompt).toContain('a partial review must say it is partial');
    expect(prompt).not.toContain('## Skill');
  });
});

describe('buildDeployAuditJobBrief', () => {
  const base = {
    audit: AUDIT({ scope: 'project' }), projectName: 'acme-v3', environmentName: 'patch (staging)', branch: 'main',
    commitSha: '67ef1125f85ef6de', worktreePath: '/root/worktrees/audit-1a2b3c4d', dirty: true,
    review: { kind: 'project' as const, widenedReason: null },
    outputDir: '/root/worktrees/audit-1a2b3c4d/.runhq-audit/output', answerFile: '/root/worktrees/audit-1a2b3c4d/.runhq-audit/output/answer.json',
    deployWaits: true,
  };

  it('asks for the skill\'s complete workflow with sub-agents, an output dir, and a report through runhq audit report', () => {
    const brief = buildDeployAuditJobBrief({
      ...base,
      skill: { name: 'security-audit', description: null, staleReason: null, dir: '/root/worktrees/audit-1a2b3c4d/.runhq-audit/skill', skillFile: '/root/worktrees/audit-1a2b3c4d/.runhq-audit/skill/SKILL.md' },
    });
    expect(brief).toContain('Review the WHOLE project');
    expect(brief).toContain('its commit plus the uncommitted and untracked files');
    expect(brief).toContain('The deploy is waiting for your report');
    expect(brief).toContain('run the skill\'s full workflow, every phase, delegating to sub-agents');
    expect(brief).toContain('Its output directory is /root/worktrees/audit-1a2b3c4d/.runhq-audit/output');
    expect(brief).toContain('Do not change, commit or push');
    expect(brief).toContain('`runhq audit report /root/worktrees/audit-1a2b3c4d/.runhq-audit/output/answer.json`');
    expect(brief).toContain('`coverage`');
    // Nothing of the inline pass's read-only fallback.
    expect(brief).not.toContain('do not create output directories');
  });

  it('says why a changes audit widened, and that a report-only deploy does not wait', () => {
    const brief = buildDeployAuditJobBrief({ ...base, dirty: false, deployWaits: false, skill: null, review: { kind: 'project', widenedReason: 'it has not passed before' } });
    expect(brief).toContain('but it has not passed before');
    expect(brief).toContain('the deploy does not wait for it');
    expect(brief).not.toContain('uncommitted');
    expect(brief).not.toContain('## Skill');
  });

  it('scopes a changes job to the shipped commits, says why it is a job, and holds coverage to every changed file', () => {
    const brief = buildDeployAuditJobBrief({
      ...base, skill: null,
      review: { kind: 'changes', fromSha: '5ce131d4aaaaaaaa', toSha: 'dc7919a7bbbbbbbb', since: 'audit', fileCount: 376, why: 'They are more than one quick read-only pass can review, so they are reviewed by a job.' },
    });
    expect(brief).toContain('Review the changes this deploy ships: the commits 5ce131d4aaaa...dc7919a7bbbb since this audit last passed, 376 changed files');
    expect(brief).toContain('`git diff --stat 5ce131d4aaaa...HEAD`');
    expect(brief).toContain('`git status` lists the untracked files');
    expect(brief).toContain('more than one quick read-only pass can review');
    expect(brief).toContain('`complete: true` only when you reviewed every changed file');
    expect(brief).not.toContain('WHOLE project');
  });
});

describe('buildDeployAuditJobBrief: a whole-project audit between whole-project reviews', () => {
  const skill = { name: 'security-audit', description: null, staleReason: null, dir: '/wt/.runhq-audit/skill', skillFile: '/wt/.runhq-audit/skill/SKILL.md' };
  const open = { severity: 'high' as const, title: 'Token in URL', file: 'api/auth.ts', line: 12, detail: 'Leaks via Referer.' };
  const input = (review: any, dirty = false) => ({
    audit: AUDIT({ scope: 'project' }), projectName: 'Acme', environmentName: 'release patch', branch: 'main', commitSha: 'b'.repeat(40),
    worktreePath: '/wt', dirty, review, skill, outputDir: '/wt/.runhq-audit/output', answerFile: '/wt/.runhq-audit/output/answer.json', deployWaits: true,
  });
  const changes = (over: object = {}) => ({
    kind: 'changes', fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40), since: 'review', fileCount: 7, why: 'Whole project reviewed at T; next full review from D.',
    recheck: { findings: [open], fullReviewAt: 0, fullReviewDueAt: 1 }, ...over,
  });

  it('reviews the commits since its latest review with the skill\'s change review, not its complete codebase audit', () => {
    const brief = buildDeployAuditJobBrief(input(changes()));
    expect(brief).toContain('the commits aaaaaaaaaaaa...bbbbbbbbbbbb since this audit last reviewed the code, 7 changed files');
    expect(brief).toContain('not a complete codebase audit: follow what the skill says for reviewing a change');
    expect(brief).not.toContain('every phase');
    expect(brief).not.toContain('WHOLE project');
  });

  it('lists the open blocking findings to check again, and holds coverage to them', () => {
    const brief = buildDeployAuditJobBrief(input(changes()));
    expect(brief).toContain('## Open findings to check again');
    expect(brief).toContain('- [high] Token in URL (api/auth.ts:12)\n  Leaks via Referer.');
    expect(brief).toContain('Report it again');
    expect(brief).toContain('every changed file and what the changes make reachable, and every open finding listed above');
  });

  it('says plainly when the commit is the one it last reviewed: only the re-check (and uncommitted files) are left', () => {
    const brief = buildDeployAuditJobBrief(input(changes({ fromSha: 'b'.repeat(40), fileCount: 0 }), true));
    expect(brief).toContain('ships commit bbbbbbbbbbbb, the same commit as when this audit last reviewed the code: no commits to review; `git status` lists');
    expect(brief).toContain('## Open findings to check again');
  });

  it('a whole-project review is still told to run the complete workflow', () => {
    expect(buildDeployAuditJobBrief(input({ kind: 'project', widenedReason: null }))).toContain('run the skill\'s full workflow, every phase');
  });
});

describe('DeployAuditRunner', () => {
  const skills = { resolve: vi.fn() };
  const CHANGES = {
    fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40), since: 'deploy' as const,
    files: [{ path: 'src/a.ts', added: 3, deleted: 1 }, { path: 'img.png', added: null, deleted: null }], fileCount: 2, diff: '+x', truncated: false,
  };

  it('plans a changes audit as the diff since its base, and the whole project when it has nothing to diff against', async () => {
    const git = vi.fn(async (_cwd: string, args: string[]) => (args[1] === '--numstat' ? '3\t1\tsrc/a.ts\n-\t-\timg.png\n' : 'diff --git a/src/a.ts\n'));
    const runner = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: vi.fn(), git });
    const from = { sha: 'a'.repeat(40), since: 'deploy' as const };

    expect(await runner.plan({ audit: AUDIT({ scope: 'project' }), folder: '/repo', commitSha: 'b'.repeat(40), reviewFrom: from }))
      .toEqual({ review: 'job', job: { kind: 'project', widenedReason: null } });
    const none = await runner.plan({ audit: AUDIT(), folder: '/repo', commitSha: 'b'.repeat(40), reviewFrom: null });
    expect(none).toMatchObject({ review: 'job', job: { kind: 'project', widenedReason: expect.stringContaining('no earlier successful deploy') } });
    expect(await runner.plan({ audit: AUDIT(), folder: '/repo', commitSha: 'a'.repeat(40), reviewFrom: from }))
      .toMatchObject({ review: 'inline', changes: { files: [], fileCount: 0, diff: '' } });

    const plan = await runner.plan({ audit: AUDIT(), folder: '/repo', commitSha: 'b'.repeat(40), reviewFrom: from });
    expect(git).toHaveBeenCalledWith('/repo', ['diff', '--numstat', '--no-renames', `${'a'.repeat(40)}...${'b'.repeat(40)}`]);
    expect(plan).toMatchObject({ review: 'inline', changes: { fileCount: 2, files: [{ path: 'src/a.ts', added: 3, deleted: 1 }, { path: 'img.png', added: null, deleted: null }] } });

    const broken = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: vi.fn(), git: vi.fn().mockRejectedValue(new Error('bad object')) });
    expect(await broken.plan({ audit: AUDIT(), folder: '/repo', commitSha: 'b'.repeat(40), reviewFrom: from }))
      .toMatchObject({ review: 'job', job: { kind: 'project', widenedReason: expect.stringContaining('could not be read') } });
  });

  it('plans a whole-project audit between whole-project reviews as a job on the changes since, re-checking open findings', async () => {
    const git = vi.fn(async (_cwd: string, args: string[]) => (args[1] === '--numstat' ? '3\t1\tsrc/a.ts\n' : 'diff --git a/src/a.ts\n'));
    const runner = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: vi.fn(), git });
    const open = { severity: 'high' as const, title: 'Token in URL', detail: 'Leaks.' };
    const at = Date.parse('2026-12-13T16:10:00Z');
    const projectReview = { kind: 'changes' as const, fromSha: 'a'.repeat(40), fullReviewAt: at, fullReviewDueAt: at + 120 * 3_600_000, recheck: [open] };
    const req = { audit: AUDIT({ scope: 'project' }), folder: '/repo', commitSha: 'b'.repeat(40), reviewFrom: null, projectReview };

    expect(await runner.plan(req)).toEqual({
      review: 'job',
      job: {
        kind: 'changes', fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40), since: 'review', fileCount: 1,
        why: 'This audit reviewed the whole project at 2026-12-13 16:10 UTC and reviews all of it again from 2026-12-18 16:10 UTC; until then each deploy reviews what changed.',
        recheck: { findings: [open], fullReviewAt: at, fullReviewDueAt: at + 120 * 3_600_000 },
      },
    });
    // The commit it last reviewed: nothing to diff, a job still re-checks.
    git.mockClear();
    expect(await runner.plan({ ...req, commitSha: 'a'.repeat(40) })).toMatchObject({ review: 'job', job: { kind: 'changes', fileCount: 0, recheck: { findings: [open] } } });
    expect(git).not.toHaveBeenCalled();
    // Due, or the commits since unreadable: the whole project.
    expect(await runner.plan({ ...req, projectReview: { kind: 'full' } })).toEqual({ review: 'job', job: { kind: 'project', widenedReason: null } });
    const broken = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: vi.fn(), git: vi.fn().mockRejectedValue(new Error('bad object')) });
    expect(await broken.plan(req)).toEqual({ review: 'job', job: { kind: 'project', widenedReason: null } });
  });

  it('plans changes whose diff does not fit one inline pass as a job over those changes', async () => {
    const from = { sha: 'a'.repeat(40), since: 'audit' as const };
    const numstat = Array.from({ length: 376 }, (_, i) => `1\t0\tsrc/f${i}.ts`).join('\n');
    const huge = vi.fn(async (_cwd: string, args: string[]) => (args[1] === '--numstat' ? numstat : 'x'.repeat(200_000)));
    const runner = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: vi.fn(), git: huge });
    expect(await runner.plan({ audit: AUDIT(), folder: '/repo', commitSha: 'b'.repeat(40), reviewFrom: from })).toEqual({
      review: 'job',
      job: { kind: 'changes', fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40), since: 'audit', fileCount: 376, why: expect.stringContaining('more than one quick read-only pass') },
    });

    // More files than the prompt lists is past one pass too, however small the diff.
    const many = Array.from({ length: 600 }, (_, i) => `1\t0\tf${i}`).join('\n');
    const wide = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: vi.fn(),
      git: vi.fn(async (_cwd: string, args: string[]) => (args[1] === '--numstat' ? many : '+x')) });
    expect(await wide.plan({ audit: AUDIT(), folder: '/repo', commitSha: 'b'.repeat(40), reviewFrom: from })).toMatchObject({ review: 'job', job: { kind: 'changes', fileCount: 600 } });
  });

  it('runs the coder read-only in the project folder with the skill dir readable, and sanitizes the answer', async () => {
    const skillInfo = { name: 's', description: null, dir: '/cache/s', skillFile: '/cache/s/SKILL.md', commit: null, staleReason: null };
    skills.resolve.mockResolvedValueOnce(skillInfo);
    const runInTerminal = vi.fn().mockImplementation(async (run) => {
      run.onSession('term-7');
      return {
        summary: 'one issue',
        findings: [{ severity: 'bogus', title: 'x', detail: 'y' }, { severity: 'high', title: 'SQLi', file: 'a.ts', line: 3, detail: 'd', fix: null }],
        coverage: { complete: true, notReviewed: null },
      };
    });
    const onSession = vi.fn();
    const runner = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal });

    const answer = await runner.run({
      audit: AUDIT({ skillUrl: 'https://github.com/x/y' }), folder: '/repo', environmentName: 'prod', branch: 'main',
      commitSha: 'b'.repeat(40), changes: CHANGES, agentId: 'deploy-p1', onSession,
    });

    const run = runInTerminal.mock.calls[0][0];
    expect(run).toMatchObject({ kind: 'claude', callSource: 'deploy_audit', cwd: '/repo', tools: 'readonly', addDirs: ['/cache/s'], agentId: 'deploy-p1', schema: DEPLOY_AUDIT_RESULT_SCHEMA });
    expect(run.prompt).toContain('- src/a.ts (+3 -1)');
    expect(run.prompt).toContain('- img.png (binary)');
    expect(onSession).toHaveBeenCalledWith('term-7');
    // The unknown severity is dropped, not guessed.
    expect(answer).toEqual({
      summary: 'one issue',
      findings: [{ severity: 'high', title: 'SQLi', file: 'a.ts', line: 3, detail: 'd' }],
      coverage: { complete: true, notReviewed: null },
    });
  });

  it('reads an answer that does not say what it covered as not complete', async () => {
    const runner = new DeployAuditRunner({
      terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude',
      runInTerminal: vi.fn().mockResolvedValue({ summary: 'looked around', findings: [] }),
    });
    const answer = await runner.run({ audit: AUDIT(), folder: '/repo', environmentName: 'prod', branch: 'main', commitSha: null, changes: CHANGES, agentId: 'a', onSession: vi.fn() });
    expect(answer.coverage).toEqual({ complete: false, notReviewed: 'The auditor did not say how much of the scope it reviewed.' });
  });

  it('refuses to run with no coder signed in, naming the coder to sign in', async () => {
    const runner = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => null, preferredCoder: () => 'codex', runInTerminal: vi.fn() });
    const err = await runner.run({
      audit: AUDIT(), folder: '/repo', environmentName: 'prod', branch: 'main', commitSha: null, changes: CHANGES, agentId: 'a', onSession: vi.fn(),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DeployAuditRunError);
    expect(err.message).toMatch(/No coder is signed in/);
    expect(err.signInNeeded).toBe('codex');
  });

  it('names the coder whose sign-in refused the run, and no coder for any other failure', async () => {
    const req = { audit: AUDIT(), folder: '/repo', environmentName: 'prod', branch: 'main', commitSha: null, changes: CHANGES, agentId: 'a', onSession: vi.fn() };
    const expired = vi.fn().mockRejectedValue(new HeadlessCoderSignInError('claude failed: Failed to authenticate', 'claude'));
    const signedOut = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: expired });
    const err = await signedOut.run(req).catch((e) => e);
    expect(err).toBeInstanceOf(DeployAuditRunError);
    expect(err.signInNeeded).toBe('claude');

    const timedOut = vi.fn().mockRejectedValue(new HeadlessCoderError('claude timed out after 1800s'));
    const other = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: timedOut });
    expect((await other.run(req).catch((e) => e)).signInNeeded).toBeNull();
  });

  it('reports a skill that cannot be loaded, and a coder failure, as audit errors', async () => {
    skills.resolve.mockRejectedValueOnce(new DeployAuditSkillError('Could not fetch the skill at https://x: 404'));
    const failing = vi.fn().mockRejectedValue(new Error('claude timed out after 1800s'));
    const runner = new DeployAuditRunner({ terminal: {} as any, skills, resolveCoder: () => 'codex', preferredCoder: () => 'claude', runInTerminal: failing });
    const req = { folder: '/repo', environmentName: 'prod', branch: 'main', commitSha: null, changes: CHANGES, agentId: 'a', onSession: vi.fn() };
    await expect(runner.run({ ...req, audit: AUDIT({ skillUrl: 'https://x' }) })).rejects.toThrow('Could not fetch the skill at https://x: 404');
    await expect(runner.run({ ...req, audit: AUDIT() })).rejects.toBeInstanceOf(DeployAuditRunError);
  });
});
