import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, readdirSync, statSync, lstatSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { installRunhqCli, shouldInstallGlobalCli, readyForReviewWrapper, runhqCliScript } from './runhqCli.js';

const RUNHQ_CLI_SCRIPT = runhqCliScript();

/**
 * The regression these tests pin down: a coder's final `runhq ready-for-review` —
 * the only call that marks a job done — died with "command not found", so the
 * job sat in the list looking stuck and the user had to tell the agent to mark
 * it done by hand.
 *
 * Cause: the machine-global `/usr/local/bin/runhq` was a SYMLINK into the
 * writing server's `<dataDir>/bin`, and this install path runs in every server
 * process on the box — including ephemeral ones (a deploy-preflight snapshot
 * worktree, an integration suite under `os.tmpdir()/srv-test-*`) whose data dir
 * is deleted when they finish. The last such process to boot repointed the
 * global name at its own throwaway tree; the tree went; the link dangled for
 * every coder on the box.
 */
describe('installRunhqCli', () => {
  let root: string;
  let binDir: string;
  let globalBinDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'runhq-cli-test-'));
    binDir = join(root, 'data', 'bin');
    globalBinDir = join(root, 'usr-local-bin');
    mkdirSync(globalBinDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('installs an executable CLI in both the data bin dir and the global one', () => {
    const { binPath, warnings } = installRunhqCli(binDir, { globalBinDir, installGlobal: true });

    expect(warnings).toEqual([]);
    expect(binPath).toBe(join(binDir, 'runhq'));
    for (const dir of [binDir, globalBinDir]) {
      for (const name of ['runhq', 'runhq-ready-for-review']) {
        const p = join(dir, name);
        expect(existsSync(p), `${p} missing`).toBe(true);
        // Owner-executable — a 0644 shim is "command not found" wearing a hat.
        expect(statSync(p).mode & 0o111).toBeGreaterThan(0);
      }
    }
    expect(readFileSync(join(globalBinDir, 'runhq'), 'utf8')).toBe(RUNHQ_CLI_SCRIPT);
  });

  // THE REGRESSION. An ephemeral server (preflight snapshot / integration suite)
  // installs the CLI and its whole data dir is then removed. The global CLI must
  // still be a working file, not a link into the hole that dir left behind.
  it('survives the writer’s data dir being deleted', () => {
    installRunhqCli(binDir, { globalBinDir, installGlobal: true });
    rmSync(join(root, 'data'), { recursive: true, force: true });

    const globalCli = join(globalBinDir, 'runhq');
    expect(lstatSync(globalCli).isSymbolicLink()).toBe(false);
    // statSync follows links: on the old symlink install this threw ENOENT.
    expect(statSync(globalCli).isFile()).toBe(true);
    expect(readFileSync(globalCli, 'utf8')).toBe(RUNHQ_CLI_SCRIPT);
  });

  it('points the global ready-for-review wrapper at its own sibling, not the data dir', () => {
    installRunhqCli(binDir, { globalBinDir, installGlobal: true });
    rmSync(join(root, 'data'), { recursive: true, force: true });

    const wrapper = readFileSync(join(globalBinDir, 'runhq-ready-for-review'), 'utf8');
    expect(wrapper).toBe(readyForReviewWrapper(join(globalBinDir, 'runhq')));
    expect(wrapper).not.toContain(binDir);
  });

  it('replaces a dangling symlink left by an older server instead of writing through it', () => {
    // Exactly the state found on a live box: the global name is a symlink into a
    // preflight snapshot that has since been `git worktree remove --force`d.
    const goneBinDir = join(root, 'preflight-snapshot', 'server', 'data', 'bin');
    symlinkSync(join(goneBinDir, 'runhq'), join(globalBinDir, 'runhq'));
    symlinkSync(join(goneBinDir, 'runhq-ready-for-review'), join(globalBinDir, 'runhq-ready-for-review'));

    const { warnings } = installRunhqCli(binDir, { globalBinDir, installGlobal: true });

    expect(warnings).toEqual([]);
    expect(lstatSync(join(globalBinDir, 'runhq')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(globalBinDir, 'runhq'), 'utf8')).toBe(RUNHQ_CLI_SCRIPT);
    // Nothing was resurrected inside the deleted tree by following the link.
    expect(existsSync(goneBinDir)).toBe(false);
  });

  it('rewrites a stale copy left by a previous boot', () => {
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(globalBinDir, 'runhq'), '#!/bin/sh\necho ancient\n');

    installRunhqCli(binDir, { globalBinDir, installGlobal: true });

    expect(readFileSync(join(globalBinDir, 'runhq'), 'utf8')).toBe(RUNHQ_CLI_SCRIPT);
  });

  it('keeps booting when the global bin dir cannot be written, and says so', () => {
    const readOnlyGlobal = join(root, 'no-such-dir', 'usr-local-bin');

    const { binPath, warnings } = installRunhqCli(binDir, { globalBinDir: readOnlyGlobal, installGlobal: true });

    // The data-dir copy — the one the server puts on the terminal PATH — still landed.
    expect(readFileSync(binPath, 'utf8')).toBe(RUNHQ_CLI_SCRIPT);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(readOnlyGlobal);
  });

  it('writes a CLI that is self-contained — nothing about the process that wrote it', () => {
    installRunhqCli(binDir, { globalBinDir, installGlobal: true });

    const script = readFileSync(join(globalBinDir, 'runhq'), 'utf8');
    expect(script).not.toContain(root);
    expect(script).not.toContain(binDir);
    // The signals it does depend on come from the terminal env the server stamps.
    expect(script).toContain('process.env.RUNHQ_JOB_ID');
    expect(script).toContain('process.env.RUNHQ_READY_TOKEN');
    expect(script).toContain('/ready-for-review');
  });

  // ── Codex review, finding 2 ───────────────────────────────────────────────
  // `/usr/local/bin` is shared by every process on the box, and this install
  // path runs inside the test suite (tools.integration.test.ts boots a real
  // server; deploy-preflight.sh runs that suite inside a worktree snapshot it
  // then deletes). A suite run from an older checkout re-installing ITS CLI
  // over the live server's is the original failure all over again.
  it('does not touch the global bin dir from a test process', () => {
    expect(shouldInstallGlobalCli()).toBe(false); // this very run is one

    const { warnings } = installRunhqCli(binDir, { globalBinDir });

    expect(warnings).toEqual([]);
    expect(readFileSync(join(binDir, 'runhq'), 'utf8')).toBe(RUNHQ_CLI_SCRIPT);
    expect(readdirSync(globalBinDir)).toEqual([]);
  });

  it('leaves an existing global CLI untouched when it may not claim it', () => {
    const globalCli = join(globalBinDir, 'runhq');
    writeFileSync(globalCli, '#!/bin/sh\necho installed by the real server\n');

    installRunhqCli(binDir, { globalBinDir });

    expect(readFileSync(globalCli, 'utf8')).toBe('#!/bin/sh\necho installed by the real server\n');
  });

  // ── Codex review, finding 1 ───────────────────────────────────────────────
  // The replacement is a rename over a sibling temp file, so the destination is
  // never absent, never half-written and never briefly at the umask's mode.
  // The race itself can't be observed from a single-threaded harness; what can
  // be pinned is that the mechanism leaves nothing behind and that the file is
  // executable the instant it exists.
  it('replaces without leaving temp files behind, in either bin dir', () => {
    installRunhqCli(binDir, { globalBinDir, installGlobal: true });
    installRunhqCli(binDir, { globalBinDir, installGlobal: true }); // a second boot

    for (const dir of [binDir, globalBinDir]) {
      expect(readdirSync(dir).sort()).toEqual(['runhq', 'runhq-ready-for-review']);
    }
  });

  it('cleans up its temp file when the replacement cannot complete', () => {
    // A directory at the destination: the rename fails (EISDIR/ENOTEMPTY) after
    // the temp file has already been written.
    mkdirSync(join(globalBinDir, 'runhq'), { recursive: true });
    writeFileSync(join(globalBinDir, 'runhq', 'occupied'), 'x');

    const { warnings } = installRunhqCli(binDir, { globalBinDir, installGlobal: true });

    expect(warnings).toHaveLength(1);
    expect(readdirSync(globalBinDir)).toEqual(['runhq']); // no .tmp- residue
  });

  it('installs at 0755 even under a restrictive umask', () => {
    const previous = process.umask(0o077);
    try {
      installRunhqCli(binDir, { globalBinDir, installGlobal: true });
      expect(statSync(join(globalBinDir, 'runhq')).mode & 0o777).toBe(0o755);
    } finally {
      process.umask(previous);
    }
  });
});
