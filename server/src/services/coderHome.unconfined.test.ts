/**
 * An unconfined job coder starts as an unwatched `claude <task>` in the HOME its
 * shell really has. First-run screens would hold it forever (reproduced on
 * Claude Code 2.1.316 in a workspace signed in through `claude auth login`):
 * the onboarding theme picker, the "Bypass Permissions mode" disclaimer that
 * `--dangerously-skip-permissions` raises (cursor on "No, exit" — an injected
 * live message's Enter quit the coder), and the folder-trust dialog for a new
 * worktree. prepareUnconfinedCoderHome pre-accepts them — merged, nothing else
 * touched.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { prepareUnconfinedCoderHome } from './coderHome.js';

let home: string;
let worktree: string;
const claudeJson = () => path.join(home, '.claude.json');
const read = () => JSON.parse(fs.readFileSync(claudeJson(), 'utf8'));
const settingsJson = () => path.join(home, '.claude', 'settings.json');
const readSettings = () => JSON.parse(fs.readFileSync(settingsJson(), 'utf8'));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-home-'));
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-'));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(worktree, { recursive: true, force: true });
});

describe('prepareUnconfinedCoderHome', () => {
  it('marks onboarding done and trusts the worktree in a home that has never run the TUI', () => {
    prepareUnconfinedCoderHome(home, worktree);
    const j = read();
    expect(j.hasCompletedOnboarding).toBe(true);
    expect(j.projects[worktree].hasTrustDialogAccepted).toBe(true);
    expect(j.projects[fs.realpathSync(worktree)].hasTrustDialogAccepted).toBe(true);
    expect(fs.statSync(claudeJson()).mode & 0o777).toBe(0o600);
  });

  it("keeps everything else the owner's Claude Code stored", () => {
    fs.writeFileSync(claudeJson(), JSON.stringify({
      installMethod: 'native',
      mcpServers: { x: { command: 'y' } },
      projects: { '/app/data/home/my-app': { hasTrustDialogAccepted: true, allowedTools: ['Bash'] } },
    }));
    prepareUnconfinedCoderHome(home, worktree);
    const j = read();
    expect(j.installMethod).toBe('native');
    expect(j.mcpServers).toEqual({ x: { command: 'y' } });
    expect(j.projects['/app/data/home/my-app']).toEqual({ hasTrustDialogAccepted: true, allowedTools: ['Bash'] });
    expect(j.hasCompletedOnboarding).toBe(true);
    expect(j.projects[worktree].hasTrustDialogAccepted).toBe(true);
  });

  it('leaves the file untouched when both are already so (a live claude may be rewriting it)', () => {
    prepareUnconfinedCoderHome(home, worktree);
    const before = fs.statSync(claudeJson());
    prepareUnconfinedCoderHome(home, worktree);
    const after = fs.statSync(claudeJson());
    expect(after.ino).toBe(before.ino); // not replaced
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('follows a HOME that is a link to the real home (the workspace image links /root to /app/data/home)', () => {
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'links-')), 'root');
    fs.symlinkSync(home, link);
    prepareUnconfinedCoderHome(link, worktree);
    expect(read().hasCompletedOnboarding).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true); // the link itself is left as it was
  });

  it('marks onboarding without a working directory', () => {
    prepareUnconfinedCoderHome(home, undefined);
    expect(read()).toEqual({ hasCompletedOnboarding: true });
  });

  it('records consent to the bypass-permissions disclaimer in user settings', () => {
    prepareUnconfinedCoderHome(home, worktree);
    expect(readSettings()).toEqual({ skipDangerousModePermissionPrompt: true });
    expect(fs.statSync(settingsJson()).mode & 0o777).toBe(0o600);
  });

  it("keeps the owner's own user settings", () => {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(settingsJson(), JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] } }));
    prepareUnconfinedCoderHome(home, worktree);
    expect(readSettings()).toEqual({ model: 'opus', permissions: { allow: ['Bash(ls)'] }, skipDangerousModePermissionPrompt: true });
  });

  it('never replaces a settings file it cannot parse (a merge must not destroy what it merges into)', () => {
    fs.mkdirSync(path.join(home, '.claude'));
    const broken = '{ "model": "opus", // a comment JSON does not allow\n}';
    fs.writeFileSync(settingsJson(), broken);
    prepareUnconfinedCoderHome(home, worktree);
    expect(fs.readFileSync(settingsJson(), 'utf8')).toBe(broken);
    expect(read().hasCompletedOnboarding).toBe(true); // the other files are still prepared
  });
});
