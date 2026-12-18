import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  coderHomeDirFor,
  coderHomesBase,
  prepareCoderHome,
  coderHomeBindArgs,
  syncOwnerCredentials,
  startCoderCredentialSync,
  codexSessionRoots,
  claudeProjectRoots,
} from './coderHome.js';

let owner: string;
let dataDir: string;
beforeEach(() => {
  owner = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-'));
  // Owner's real coder dotfiles
  fs.mkdirSync(path.join(owner, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(owner, '.codex', 'auth.json'), '{"tok":"owner"}');
  fs.writeFileSync(path.join(owner, '.codex', 'config.toml'), 'x=1');
  fs.mkdirSync(path.join(owner, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(owner, '.claude', '.credentials.json'), '{"cred":1}');
  fs.writeFileSync(path.join(owner, '.claude.json'), '{"config":1}');
});
afterEach(() => {
  fs.rmSync(owner, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('coderHome path helpers', () => {
  it('derives a per-agent home under <dataDir>/coder-homes/<agentId>', () => {
    expect(coderHomesBase(dataDir)).toBe(path.join(dataDir, 'coder-homes'));
    expect(coderHomeDirFor(dataDir, 'agent_X')).toBe(path.join(dataDir, 'coder-homes', 'agent_X'));
  });
});

describe('prepareCoderHome', () => {
  it('creates the .codex/.claude dirs and a SEEDED .claude.json (onboarding pre-completed, never the owner\'s config)', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    expect(fs.existsSync(path.join(home, '.codex'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(true);
    // .claude.json is seeded with ONLY the onboarding flag (so Claude Code doesn't
    // re-run its theme-picker onboarding every job) — the owner's config is NEVER copied.
    const parsed = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(parsed.hasCompletedOnboarding).toBe(true);
    expect(parsed.mcpServers).toBeUndefined(); // not the owner's MCP config
    expect(parsed.projects).toBeUndefined(); // not the owner's project trust/history
    // the owner's sign-in is mirrored in as regular files (a file bind would pin a stale inode)
    expect(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8')).toBe('{"tok":"owner"}');
    expect(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).toBe('x=1');
    expect(fs.readFileSync(path.join(home, '.claude', '.credentials.json'), 'utf8')).toBe('{"cred":1}');
  });

  it('PERSISTS Claude\'s own .claude.json writes across prepares (onboarding/trust survive new jobs)', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner); // job 1 seeds it
    // Claude, during job 1, records the theme + per-project trust it just accepted.
    const afterJob1 = {
      hasCompletedOnboarding: true,
      theme: 'dark',
      projects: { '/proj': { hasTrustDialogAccepted: true } },
    };
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(afterJob1));
    prepareCoderHome(home, owner); // job 2 must NOT wipe it
    const parsed = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(parsed.theme).toBe('dark');
    expect(parsed.projects['/proj'].hasTrustDialogAccepted).toBe(true);
  });

  it('SCRUBS a pre-existing stale/owner .claude.json exactly once (migration), then persists', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    fs.mkdirSync(home, { recursive: true });
    // A home carried over from the OLD scheme that copied the owner's config in.
    fs.writeFileSync(path.join(home, '.claude.json'), fs.readFileSync(path.join(owner, '.claude.json'), 'utf8'));
    prepareCoderHome(home, owner); // first prepare under the new scheme → scrub
    const scrubbed = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(scrubbed.hasCompletedOnboarding).toBe(true);
    expect(scrubbed.mcpServers).toBeUndefined(); // the owner copy is gone
    expect(scrubbed.projects).toBeUndefined();
    // ...but a later prepare must NOT scrub Claude's own subsequent writes.
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'light' }));
    prepareCoderHome(home, owner);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).theme).toBe('light');
  });

  it('re-seeds .claude.json if it goes missing between jobs', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    fs.rmSync(path.join(home, '.claude.json'));
    prepareCoderHome(home, owner);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).hasCompletedOnboarding).toBe(true);
  });

  it('pre-accepts the folder-trust dialog for the job cwd, without wiping onboarding', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner, '/root/worktrees/ticket-abc');
    const d = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(d.hasCompletedOnboarding).toBe(true); // onboarding still seeded
    expect(d.projects['/root/worktrees/ticket-abc'].hasTrustDialogAccepted).toBe(true);
  });

  it('ACCUMULATES trust across jobs with different cwds (each ticket worktree)', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner, '/root/worktrees/ticket-a'); // job 1
    prepareCoderHome(home, owner, '/root/worktrees/ticket-b'); // job 2, different worktree
    const d = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(d.projects['/root/worktrees/ticket-a'].hasTrustDialogAccepted).toBe(true);
    expect(d.projects['/root/worktrees/ticket-b'].hasTrustDialogAccepted).toBe(true);
  });

  it('merges trust into Claude\'s own persisted .claude.json without clobbering it', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner, '/root/worktrees/ticket-a');
    // Claude, during the job, records theme + an existing project's trust.
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        hasCompletedOnboarding: true,
        theme: 'dark',
        projects: { '/root/worktrees/ticket-a': { hasTrustDialogAccepted: true, lastCost: 5 } },
      }),
    );
    prepareCoderHome(home, owner, '/root/worktrees/ticket-b'); // next job
    const d = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(d.theme).toBe('dark'); // preserved
    expect(d.projects['/root/worktrees/ticket-a'].lastCost).toBe(5); // existing entry untouched
    expect(d.projects['/root/worktrees/ticket-a'].hasTrustDialogAccepted).toBe(true);
    expect(d.projects['/root/worktrees/ticket-b'].hasTrustDialogAccepted).toBe(true);
  });

  it('seeds trust under the REALPATH when the cwd is a symlink (worktrees live under /root -> /app/data/home)', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    const real = path.join(dataDir, 'real-worktree');
    fs.mkdirSync(real, { recursive: true });
    const link = path.join(dataDir, 'link-worktree');
    fs.symlinkSync(real, link);
    prepareCoderHome(home, owner, link); // spawned with the symlink path
    const d = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    // Claude looks up trust by realpath — that key must be present.
    expect(d.projects[fs.realpathSync(link)].hasTrustDialogAccepted).toBe(true);
    expect(d.projects[real].hasTrustDialogAccepted).toBe(true);
  });

  it('records consent to the bypass-permissions disclaimer in the agent home\'s user settings', () => {
    const home = coderHomeDirFor(dataDir, 'agent-bypass');
    prepareCoderHome(home, owner, '/root/worktrees/ticket-1');
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    expect(settings).toEqual({ skipDangerousModePermissionPrompt: true });
  });

  it('adds no projects key when no trustCwd is given (backward compatible)', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects).toBeUndefined();
  });
});

describe('coderHomeBindArgs', () => {
  it('binds the per-agent dirs and seeded config RW, and never a single file of the owner\'s', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    const args = coderHomeBindArgs(owner, home);

    // .codex persistent RW bind (per-agent -> owner-home path)
    const codexBind = args.indexOf(path.join(home, '.codex'));
    expect(codexBind).toBeGreaterThan(-1);
    expect(args[codexBind - 1]).toBe('--bind');
    expect(args[codexBind + 1]).toBe(path.join(owner, '.codex'));

    // No file bind of the owner's sign-in: bwrap pins a file bind's inode, so a
    // token refresh (rename-over) would never reach a running coder.
    expect(args).not.toContain('--ro-bind');
    expect(args).not.toContain(path.join(owner, '.codex', 'auth.json'));
    expect(args).not.toContain(path.join(owner, '.claude', '.credentials.json'));

    // seeded .claude.json bound RW
    const cj = args.indexOf(path.join(home, '.claude.json'));
    expect(cj).toBeGreaterThan(-1);
    expect(args[cj - 1]).toBe('--bind');
    expect(args[cj + 1]).toBe(path.join(owner, '.claude.json'));

    // never a tmpfs (that's the ephemeral fallback path, not this one)
    expect(args).not.toContain('--tmpfs');
  });
});

describe('syncOwnerCredentials', () => {
  const ownerCreds = () => path.join(owner, '.claude', '.credentials.json');
  const agentCreds = (home: string) => path.join(home, '.claude', '.credentials.json');

  it('REPLACES the copy (new inode) when the owner\'s changes, so a directory-bound sandbox sees it', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    const before = fs.statSync(agentCreds(home)).ino;
    fs.writeFileSync(ownerCreds(), '{"cred":2}');
    syncOwnerCredentials(owner, home);
    expect(fs.readFileSync(agentCreds(home), 'utf8')).toBe('{"cred":2}');
    expect(fs.statSync(agentCreds(home)).ino).not.toBe(before);
    expect(fs.statSync(agentCreds(home)).mode & 0o777).toBe(0o600);
  });

  it('leaves an identical copy untouched (no mtime churn ⇒ no needless re-read by the coder)', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    const before = fs.statSync(agentCreds(home));
    syncOwnerCredentials(owner, home);
    const after = fs.statSync(agentCreds(home));
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('puts the owner\'s version back over whatever the agent wrote to its copy', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    fs.writeFileSync(agentCreds(home), '{"agent":"tampered"}');
    syncOwnerCredentials(owner, home);
    expect(fs.readFileSync(agentCreds(home), 'utf8')).toBe('{"cred":1}');
  });

  it('removes the copy when the owner signs out', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    fs.rmSync(ownerCreds());
    syncOwnerCredentials(owner, home);
    expect(fs.existsSync(agentCreds(home))).toBe(false);
  });

  it('replaces a symlink the agent planted at the copy instead of writing through it', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner);
    const victim = path.join(dataDir, 'victim');
    fs.writeFileSync(victim, 'untouched');
    fs.rmSync(agentCreds(home));
    fs.symlinkSync(victim, agentCreds(home));
    syncOwnerCredentials(owner, home);
    expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');
    expect(fs.lstatSync(agentCreds(home)).isFile()).toBe(true);
    expect(fs.readFileSync(agentCreds(home), 'utf8')).toBe('{"cred":1}');
  });

  it('does not write into a home whose coder dir is a symlink', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(home, '.claude'));
    syncOwnerCredentials(owner, home);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  it('leaves unprepared homes alone', () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    syncOwnerCredentials(owner, home);
    expect(fs.existsSync(home)).toBe(false);
  });
});

describe('startCoderCredentialSync', () => {
  const until = async (cond: () => boolean) => {
    const end = Date.now() + 5000;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it('mirrors a refreshed owner sign-in into EVERY prepared agent home', async () => {
    const a = coderHomeDirFor(dataDir, 'agent_a');
    const b = coderHomeDirFor(dataDir, 'agent_b');
    prepareCoderHome(a, owner);
    prepareCoderHome(b, owner);
    const sync = startCoderCredentialSync({ dataDir, ownerHome: owner, intervalMs: 10 });
    try {
      const file = path.join(owner, '.claude', '.credentials.json');
      fs.writeFileSync(`${file}.new`, '{"cred":"refreshed"}');
      fs.renameSync(`${file}.new`, file);
      for (const home of [a, b]) {
        await until(() => fs.readFileSync(path.join(home, '.claude', '.credentials.json'), 'utf8') === '{"cred":"refreshed"}');
      }
    } finally {
      sync.stop();
    }
  });

  it('catches a refresh that lands the instant the sync starts', () => {
    // fs.watchFile took its baseline stat asynchronously: a refresh before that
    // stat became the baseline and was never mirrored. The baseline must be read
    // when the sync starts, so the very next poll sees the change.
    vi.useFakeTimers();
    const home = coderHomeDirFor(dataDir, 'agent_a');
    prepareCoderHome(home, owner);
    const sync = startCoderCredentialSync({ dataDir, ownerHome: owner, intervalMs: 10 });
    try {
      const file = path.join(owner, '.claude', '.credentials.json');
      fs.writeFileSync(`${file}.new`, '{"cred":"refreshed"}');
      fs.renameSync(`${file}.new`, file);
      vi.advanceTimersByTime(10);
      expect(fs.readFileSync(path.join(home, '.claude', '.credentials.json'), 'utf8')).toBe('{"cred":"refreshed"}');
    } finally {
      sync.stop();
      vi.useRealTimers();
    }
  });

  it('brings homes left stale by an earlier server run up to date on start', () => {
    const home = coderHomeDirFor(dataDir, 'agent_a');
    prepareCoderHome(home, owner);
    fs.writeFileSync(path.join(owner, '.codex', 'auth.json'), '{"tok":"newer"}');
    const sync = startCoderCredentialSync({ dataDir, ownerHome: owner, intervalMs: 10 });
    sync.stop();
    expect(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8')).toBe('{"tok":"newer"}');
  });

  it('picks up a first sign-in whose dir did not exist when the sync started', async () => {
    fs.rmSync(path.join(owner, '.codex'), { recursive: true });
    const home = coderHomeDirFor(dataDir, 'agent_a');
    prepareCoderHome(home, owner);
    const sync = startCoderCredentialSync({ dataDir, ownerHome: owner, intervalMs: 10 });
    try {
      fs.mkdirSync(path.join(owner, '.codex'));
      fs.writeFileSync(path.join(owner, '.codex', 'auth.json'), '{"tok":"first"}');
      await until(() => fs.existsSync(path.join(home, '.codex', 'auth.json')));
      expect(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8')).toBe('{"tok":"first"}');
    } finally {
      sync.stop();
    }
  });
});

describe('codexSessionRoots', () => {
  it('lists <dataDir>/coder-homes/<agent>/.codex/sessions for every agent home', () => {
    prepareCoderHome(coderHomeDirFor(dataDir, 'agent_A'), owner);
    prepareCoderHome(coderHomeDirFor(dataDir, 'agent_B'), owner);
    const roots = codexSessionRoots(dataDir);
    expect(roots).toContain(path.join(dataDir, 'coder-homes', 'agent_A', '.codex', 'sessions'));
    expect(roots).toContain(path.join(dataDir, 'coder-homes', 'agent_B', '.codex', 'sessions'));
  });

  it('returns [] when no coder-homes base exists yet', () => {
    expect(codexSessionRoots(path.join(dataDir, 'nope'))).toEqual([]);
  });
});

describe('claudeProjectRoots', () => {
  it('lists <dataDir>/coder-homes/<agent>/.claude/projects for every agent home', () => {
    prepareCoderHome(coderHomeDirFor(dataDir, 'agent_A'), owner);
    prepareCoderHome(coderHomeDirFor(dataDir, 'agent_B'), owner);
    const roots = claudeProjectRoots(dataDir);
    expect(roots).toContain(path.join(dataDir, 'coder-homes', 'agent_A', '.claude', 'projects'));
    expect(roots).toContain(path.join(dataDir, 'coder-homes', 'agent_B', '.claude', 'projects'));
  });

  it('returns [] when no coder-homes base exists yet', () => {
    expect(claudeProjectRoots(path.join(dataDir, 'nope'))).toEqual([]);
  });
});
