import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SandboxSpawnService, type ProjectSandboxState } from './SandboxSpawnService.js';
import { coderHomeDirFor, prepareCoderHome, startCoderCredentialSync } from './coderHome.js';

const hasBwrap = spawnSync('which', ['bwrap']).status === 0 && new SandboxSpawnService().mode() !== 'none';

/** Replace a file the way Claude Code / Codex save a refreshed login: write a sibling, rename over. */
function saveAtomically(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe.runIf(hasBwrap)('a confined coder sees the owner\'s CURRENT sign-in (real bwrap)', () => {
  let owner: string;
  let dataDir: string;
  let proj: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    owner = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-'));
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    fs.mkdirSync(path.join(owner, '.claude'));
    fs.writeFileSync(path.join(owner, '.claude', '.credentials.json'), '{"login":"first"}', { mode: 0o600 });
    savedHome = process.env.HOME;
    process.env.HOME = owner; // the sandbox mounts the coder home at $HOME
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    for (const d of [owner, dataDir, proj]) fs.rmSync(d, { recursive: true, force: true });
  });

  // The reported bug: a long-running confined chat kept the sign-in it was
  // launched with. The owner's login was RO-bound as a single FILE, which bwrap
  // pins by inode; a token refresh saves a NEW file (rename), so the sandbox kept
  // reading the deleted original — expired access token, refresh token already
  // rotated away ⇒ "OAuth token revoked" while every unconfined coder was fine.
  it('a sign-in refreshed AFTER the sandbox started is what the confined process reads', async () => {
    const home = coderHomeDirFor(dataDir, 'agent_1');
    prepareCoderHome(home, owner, proj);
    const sync = startCoderCredentialSync({ dataDir, ownerHome: owner, intervalMs: 25 });
    try {
      const state: ProjectSandboxState = {
        projectId: 'p1', enabled: false, trusted: true, projectFolder: proj, allowlist: [], strict: true,
      };
      const wrapped = new SandboxSpawnService().wrapCommand({
        state,
        command: '/bin/sh',
        commandArgs: ['-c', 'cat "$HOME/.claude/.credentials.json"; echo; read _; cat "$HOME/.claude/.credentials.json"; echo'],
        cwd: proj,
        coderHomeDir: home,
      });
      const child = spawn(wrapped.command, wrapped.args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (b) => { out += String(b); });
      await until(() => out.includes('first'));

      // The owner's coder refreshes its token mid-run.
      saveAtomically(path.join(owner, '.claude', '.credentials.json'), '{"login":"refreshed"}');
      await until(() => fs.readFileSync(path.join(home, '.claude', '.credentials.json'), 'utf8').includes('refreshed'));

      child.stdin.end('\n');
      await new Promise((r) => child.on('close', r));
      const [, second] = out.trim().split('\n');
      expect(second).toBe('{"login":"refreshed"}');
    } finally {
      sync.stop();
    }
  });
});
