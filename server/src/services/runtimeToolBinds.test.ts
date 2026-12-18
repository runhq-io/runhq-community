import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveRuntimeToolBinds, type ToolResolver } from './runtimeToolBinds.js';

describe('resolveRuntimeToolBinds', () => {
  it('walks a symlink chain and returns the real target dir + each hop dir', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtimebinds-'));
    const realDir = path.join(root, 'real');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(realDir);
    fs.mkdirSync(binDir);
    const realTool = path.join(realDir, 'foo');
    fs.writeFileSync(realTool, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    const symlinkTool = path.join(binDir, 'foo');
    fs.symlinkSync(realTool, symlinkTool);

    const resolve: ToolResolver = (tool) => (tool === 'foo' ? symlinkTool : null);
    const dirs = resolveRuntimeToolBinds(['foo'], resolve);

    expect(dirs).toContain(realDir);
    expect(dirs).toContain(binDir);

    fs.rmSync(root, { recursive: true, force: true });
  });

  it('when a hop resolves directly to a directory, binds that directory itself', () => {
    // Per the addDirOf design: a hop whose ultimate stat target is a directory
    // (not a file) contributes "the dir itself" rather than its dirname —
    // this is the `(a dir)` branch called out in the module's own comment.
    // (Empirically, on the real Fly host, runhq/claude/codex all resolve to
    // FILE targets — see the previous test — so this branch is exercised only
    // by tools that happen to symlink straight at a directory.)
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtimebinds-'));
    const versionDir = path.join(root, 'versions', 'v1');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(versionDir, { recursive: true });
    fs.mkdirSync(binDir);
    const symlinkTool = path.join(binDir, 'claude');
    fs.symlinkSync(versionDir, symlinkTool);

    const resolve: ToolResolver = (tool) => (tool === 'claude' ? symlinkTool : null);
    const dirs = resolveRuntimeToolBinds(['claude'], resolve);

    expect(dirs).toContain(versionDir);
    expect(dirs).toContain(symlinkTool);

    fs.rmSync(root, { recursive: true, force: true });
  });

  it('excludes SYSTEM_ROOTS dirs even if a tool resolves directly under one', () => {
    // /etc is itself a system root — a real, non-symlinked file living
    // straight in a too-broad dir must not have its dir collected.
    const resolve: ToolResolver = (tool) => (tool === 'passwd' ? '/etc/passwd' : null);
    const dirs = resolveRuntimeToolBinds(['passwd'], resolve);
    expect(dirs).not.toContain('/etc');
  });

  it('refuses bare system roots but allows their subdirectories', () => {
    const resolveAtRoot: ToolResolver = (tool) => (tool === 'bashrc' ? '/root/.bashrc' : null);
    const dirsAtRoot = resolveRuntimeToolBinds(['bashrc'], { resolver: resolveAtRoot });
    expect(dirsAtRoot).not.toContain('/root');

    // A subdirectory of a root that exists on every host (collected dirs must exist on disk).
    const resolveBelow: ToolResolver = (tool) => (tool === 'foo' ? '/usr/bin/foo' : null);
    const dirsBelow = resolveRuntimeToolBinds(['foo'], { resolver: resolveBelow });
    expect(dirsBelow).toContain('/usr/bin');
  });

  it('with the default project base dir, refuses /app/data/home and /app/data, but allows a subdir below the base', () => {
    const resolveHome: ToolResolver = (tool) =>
      (tool === 'atroot' ? '/app/data/home/atroot' : null);
    const dirsAtRoot = resolveRuntimeToolBinds(['atroot'], { resolver: resolveHome });
    expect(dirsAtRoot).not.toContain('/app/data/home');
    expect(dirsAtRoot).not.toContain('/app/data');

    // No host has to have /app/data: an extra dir skips the existence check but not the refusal rule.
    const dirsBelow = resolveRuntimeToolBinds([], { extraDirs: ['/app/data/home/.npm-global/bin', '/app/data/home', '/app/data'] });
    expect(dirsBelow).toEqual(['/app/data/home/.npm-global/bin']);
  });

  it('with an overridden projectBaseDir, refuses the base dir and its ancestors, but allows a subdir below the base', () => {
    // Real synthetic layout so the "allowed" case survives the final
    // fs.existsSync() collection filter (refused candidates are dropped
    // before that filter even runs, so they don't need to exist on disk).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtimebinds-pbd-'));
    const base = path.join(root, 'projects');
    const toolsBin = path.join(base, '.tools', 'bin');
    fs.mkdirSync(toolsBin, { recursive: true });

    const resolveAtBase: ToolResolver = (tool) =>
      (tool === 'atbase' ? path.join(base, 'atbase') : null);
    const dirsAtBase = resolveRuntimeToolBinds(['atbase'], {
      resolver: resolveAtBase,
      projectBaseDir: base,
    });
    expect(dirsAtBase).not.toContain(base);

    const resolveAncestor: ToolResolver = (tool) =>
      (tool === 'atancestor' ? path.join(root, 'atancestor') : null);
    const dirsAtAncestor = resolveRuntimeToolBinds(['atancestor'], {
      resolver: resolveAncestor,
      projectBaseDir: base,
    });
    expect(dirsAtAncestor).not.toContain(root);

    const resolveBelow: ToolResolver = (tool) =>
      (tool === 'toolbin' ? path.join(toolsBin, 'toolbin') : null);
    const dirsBelow = resolveRuntimeToolBinds(['toolbin'], {
      resolver: resolveBelow,
      projectBaseDir: base,
    });
    expect(dirsBelow).toContain(toolsBin);

    fs.rmSync(root, { recursive: true, force: true });
  });

  it('excludes non-existent tools (resolver returns null)', () => {
    const resolve: ToolResolver = () => null;
    const dirs = resolveRuntimeToolBinds(['nope'], resolve);
    expect(dirs).toEqual([]);
  });

  it('excludes tools whose resolved path no longer exists on disk', () => {
    const resolve: ToolResolver = () => '/definitely/does/not/exist/tool';
    const dirs = resolveRuntimeToolBinds(['ghost'], resolve);
    expect(dirs).toEqual([]);
  });

  it('collapses nested dirs to their containing superset', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtimebinds-'));
    const parentDir = path.join(root, 'parent');
    const childDir = path.join(parentDir, 'child');
    fs.mkdirSync(childDir, { recursive: true });
    const parentTool = path.join(parentDir, 'a');
    const childTool = path.join(childDir, 'b');
    fs.writeFileSync(parentTool, 'x');
    fs.writeFileSync(childTool, 'x');

    const resolve: ToolResolver = (tool) => {
      if (tool === 'a') return parentTool;
      if (tool === 'b') return childTool;
      return null;
    };
    const dirs = resolveRuntimeToolBinds(['a', 'b'], resolve);

    expect(dirs).toContain(parentDir);
    expect(dirs).not.toContain(childDir);

    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('extraDirs', () => {
    it('includes an extraDir even when it does not exist on disk yet', () => {
      // Mirrors the runhq helper bin dir: not created until deep into the
      // `httpServer.listen` callback, long after this function runs at
      // service-construction time — bwrap's --ro-bind-try makes binding a
      // not-yet-existing dir a harmless no-op until it shows up.
      const resolve: ToolResolver = () => null;
      const notYetCreated = '/app/data/bin-does-not-exist-yet';
      const dirs = resolveRuntimeToolBinds([], { resolver: resolve, extraDirs: [notYetCreated] });
      expect(dirs).toContain(notYetCreated);
    });

    it('still refuses an extraDir that is a system root or an ancestor of the project base dir', () => {
      const resolve: ToolResolver = () => null;
      const dirsRoot = resolveRuntimeToolBinds([], { resolver: resolve, extraDirs: ['/app/data'] });
      expect(dirsRoot).not.toContain('/app/data');

      const dirsAncestor = resolveRuntimeToolBinds([], {
        resolver: resolve,
        extraDirs: ['/app/data/home'],
        projectBaseDir: '/app/data/home/some-project',
      });
      expect(dirsAncestor).not.toContain('/app/data/home');
    });

    it('leaves existing tool-dir behavior unchanged and unions in the extraDir', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtimebinds-extra-'));
      const realDir = path.join(root, 'real');
      fs.mkdirSync(realDir);
      const realTool = path.join(realDir, 'foo');
      fs.writeFileSync(realTool, '#!/bin/sh\necho hi\n', { mode: 0o755 });
      const extraDir = path.join(root, 'runhq-bin-not-created-yet');

      const resolve: ToolResolver = (tool) => (tool === 'foo' ? realTool : null);
      const dirs = resolveRuntimeToolBinds(['foo'], { resolver: resolve, extraDirs: [extraDir] });

      expect(dirs).toContain(realDir);
      expect(dirs).toContain(extraDir);

      fs.rmSync(root, { recursive: true, force: true });
    });

    it('collapses an extraDir nested under an already-collected tool dir', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtimebinds-extra-nest-'));
      const parentDir = path.join(root, 'parent');
      const nestedExtra = path.join(parentDir, 'nested-extra');
      fs.mkdirSync(parentDir, { recursive: true });
      const parentTool = path.join(parentDir, 'a');
      fs.writeFileSync(parentTool, 'x');

      const resolve: ToolResolver = (tool) => (tool === 'a' ? parentTool : null);
      const dirs = resolveRuntimeToolBinds(['a'], { resolver: resolve, extraDirs: [nestedExtra] });

      expect(dirs).toContain(parentDir);
      expect(dirs).not.toContain(nestedExtra);

      fs.rmSync(root, { recursive: true, force: true });
    });
  });
});
