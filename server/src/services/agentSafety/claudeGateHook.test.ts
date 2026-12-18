import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { analyseCommand, decodeConfig, isProtectedBranch, simpleCommands, type GateConfig, type GitContext } from './standalone/claudeGateHook.mjs';
import { claudeGateSettings, protectedBranchesFor } from './coderLaunchSafety.js';
import { standaloneScript } from '../sandbox/standaloneScripts.js';

const cfg: GateConfig = {
  protectedBranches: protectedBranchesFor('develop'),
  deployCommands: ['fly deploy --app web', 'npm run deploy:prod'],
};
const onBranch = (branch: string | null): GitContext => ({ currentBranch: () => branch });
const ask = (command: string, branch: string | null = 'ticket-1') => analyseCommand(command, '/w', cfg, onBranch(branch));

describe('claude gate hook — what needs a person', () => {
  it('protects the base branch, main/master, release/** and production', () => {
    for (const b of ['develop', 'main', 'master', 'release/1.2', 'release/a/b', 'production', 'refs/heads/main']) expect(isProtectedBranch(b, cfg.protectedBranches)).toBe(true);
    for (const b of ['ticket-1', 'feature/main', 'mainline', 'releases']) expect(isProtectedBranch(b, cfg.protectedBranches)).toBe(false);
  });

  it('asks for pushes to a protected branch, however spelled', () => {
    for (const c of [
      'git push origin main',
      'git push origin HEAD:main',
      'git push origin ticket-1:refs/heads/main',
      'git -C /w push origin develop',
      'git -c core.foo=bar push origin release/2.0',
      'cd /w && git push origin main',
      'FOO=1 git push origin master',
      'env GIT_TRACE=1 git push origin main',
      'bash -c "git push origin main"',
      'sh -lc \'cd x; git push origin production\'',
      'eval git push origin main',
      'echo $(git push origin main)',
      'timeout 60 git push origin main',
    ]) expect(ask(c), c).toMatchObject({ ask: true });
  });

  it('asks for a bare push from a protected (or unknown) branch', () => {
    expect(ask('git push', 'main')).toMatchObject({ ask: true, reason: expect.stringContaining('main') });
    expect(ask('git push origin', 'develop')).toMatchObject({ ask: true });
    expect(ask('git push', null)).toMatchObject({ ask: true });
    expect(ask('git push origin HEAD', 'main')).toMatchObject({ ask: true });
  });

  it('asks for force pushes, deletes and bulk pushes on any branch', () => {
    for (const c of ['git push -f origin ticket-1', 'git push --force-with-lease origin ticket-1', 'git push origin +ticket-1', 'git push origin :ticket-1', 'git push --delete origin ticket-1', 'git push --all', 'git push --mirror', 'git push -uf origin ticket-1']) {
      expect(ask(c), c).toMatchObject({ ask: true });
    }
  });

  it('asks for the project\'s configured deploy commands', () => {
    expect(ask('fly deploy --app web')).toMatchObject({ ask: true, reason: expect.stringContaining('deploy') });
    expect(ask('npm test && npm run deploy:prod')).toMatchObject({ ask: true });
    expect(ask('/usr/local/bin/fly deploy --app web --remote-only')).toMatchObject({ ask: true });
  });

  it('lets ordinary work through', () => {
    for (const c of ['git push origin ticket-1', 'git push -u origin ticket-1', 'git push origin HEAD', 'git status', 'git commit -m "push to main later"', 'echo git push origin main', 'npm test', 'fly status', 'git push origin refs/tags/v1']) {
      expect(ask(c), c).toEqual({ ask: false });
    }
  });

  it('splits shell source the way the shell would', () => {
    expect(simpleCommands(`a 'b c' "d \\"e\\"" f\\ g; h && i | j`)).toEqual([['a', 'b c', 'd "e"', 'f g'], ['h'], ['i'], ['j']]);
  });

  it('the hook config round-trips through its base64url argument', () => {
    expect(decodeConfig(Buffer.from(JSON.stringify(cfg)).toString('base64url'))).toEqual(cfg);
  });
});

describe('claude gate hook — the real hook process, as the settings run it', () => {
  let repo: string;
  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-hook-'));
    spawnSync('git', ['init', '-q', '-b', 'main', repo]);
  });
  afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

  /** Run the hook command exactly as claude would: through a shell, the tool call on stdin. */
  function runHook(command: string, cwd: string): string {
    const settings = claudeGateSettings(cfg, { nodePath: fs.realpathSync(process.execPath), scriptPath: standaloneScript('claudeGateHook') })!;
    const hooks = (settings.hooks as { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> }).PreToolUse;
    expect(hooks[0].matcher).toBe('Bash');
    const r = spawnSync('/bin/sh', ['-c', hooks[0].hooks[0].command], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }),
      encoding: 'utf8',
    });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  }

  it('answers ask for a push from the checked-out protected branch (read from git)', () => {
    const out = JSON.parse(runHook('git push', repo));
    expect(out).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: expect.stringContaining('protected branch main') },
    });
  });

  it('says nothing for ordinary commands', () => {
    expect(runHook('git push origin ticket-1', repo)).toBe('');
    expect(runHook('ls', repo)).toBe('');
  });
});
