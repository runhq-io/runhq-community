import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { FileService } from './FileService.js';

/**
 * Build a fresh dataDir with a sessions/agent-1 subdir already created. This
 * mirrors how the real FileService creates session dirs lazily — having it
 * exist up front lets resolvePath compute the canonical session path without
 * side effects.
 */
function makeDataDir(agentId = 'agent-1'): string {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-test-'));
  const agentDir = path.join(dataDir, 'sessions', agentId);
  fs.mkdirSync(agentDir, { recursive: true });
  return dataDir;
}

describe('FileService.resolvePath agent-dir enforcement', () => {
  it('rejects paths that escape the agent session directory', () => {
    const dataDir = makeDataDir();
    const svc = new FileService({ dataDir });
    expect(() => svc.resolvePath('agent-1', '/etc/passwd')).toThrow(
      /outside server/i
    );
  });

  it('allows paths inside the agent session directory', () => {
    const dataDir = makeDataDir();
    const svc = new FileService({ dataDir });
    const resolved = svc.resolvePath('agent-1', 'subdir/file.txt');
    expect(resolved).toBe(
      path.join(dataDir, 'sessions', 'agent-1', 'subdir', 'file.txt')
    );
  });
});

describe('FileService session-dir confinement (sandbox-agnostic)', () => {
  it('writes a pasted image into the agent session dir regardless of project sandbox state', async () => {
    // Regression for "cannot paste images in a sandboxed project": the terminal
    // image-paste handler writes to `uploads/<file>` inside the agent's OWN
    // session dir via writeBinaryFile. That dir is the agent's private scratch
    // space and is explicitly bind-mounted into the bwrap sandbox, so the write
    // must always succeed — it is never governed by the project's allowlist.
    const dataDir = makeDataDir();
    const svc = new FileService({ dataDir });
    const pngBase64 = Buffer.from('\x89PNG\r\n\x1a\n', 'binary').toString('base64');
    const absPath = await svc.writeBinaryFile('agent-1', 'uploads/pasted-image-1.png', pngBase64);
    expect(absPath).toBe(
      path.join(dataDir, 'sessions', 'agent-1', 'uploads', 'pasted-image-1.png')
    );
    expect(fs.existsSync(absPath)).toBe(true);
  });

  it('resolves ordinary session-relative paths without an allowlist gate', () => {
    // Before the fix a sandboxed (enabled+untrusted) project caused resolvePath
    // to throw "outside the project sandbox allowlist" for any session-dir path,
    // because the session dir is never inside the project folder. That gate is
    // gone: session-scoped resolution is confined to the session dir and always
    // permitted.
    const dataDir = makeDataDir();
    const svc = new FileService({ dataDir });
    expect(() => svc.resolvePath('agent-1', 'work.txt')).not.toThrow();
    expect(svc.resolvePath('agent-1', 'work.txt')).toBe(
      path.join(dataDir, 'sessions', 'agent-1', 'work.txt')
    );
  });

  it('still rejects paths that escape the session dir via traversal or absolute paths', () => {
    const dataDir = makeDataDir();
    const svc = new FileService({ dataDir });
    expect(() => svc.resolvePath('agent-1', '/etc/passwd')).toThrow(/outside server/i);
    expect(() => svc.resolvePath('agent-1', '../../etc/passwd')).toThrow(/outside server/i);
  });

  it('rejects a sibling session dir that only shares a name prefix', () => {
    // Hardening against the classic prefix-match bug: sessions/agent-1 must NOT
    // admit sessions/agent-1-evil just because the string starts the same way.
    const dataDir = makeDataDir();
    fs.mkdirSync(path.join(dataDir, 'sessions', 'agent-1-evil'), { recursive: true });
    const svc = new FileService({ dataDir });
    expect(() => svc.resolvePath('agent-1', '../agent-1-evil/secret')).toThrow(
      /outside server/i
    );
  });
});

// ---------------------------------------------------------------------------
// Task 19 (P1): project-file/search operations gained an optional `root`
// override so callers (ServerToolExecutor, via WorktreeAccessGuard.jobRoot)
// can confine them to a specific job's project/worktree instead of the
// legacy `config.projectDir || config.dataDir` default — which, when
// `projectDir` is unset (the real server.ts construction: `new
// FileService({ dataDir: config.dataDir })`), resolves to the shared
// `dataDir` that contains EVERY project, letting an untrusted job read a
// SIBLING project's files. These tests prove: (1) when `root` is passed, it
// wins and legacy config is ignored; (2) when omitted, legacy behavior is
// unchanged; (3) the `..`-escape clamp still applies relative to whichever
// root was actually chosen.
// ---------------------------------------------------------------------------
describe('FileService project-file root override (Task 19/P1)', () => {
  function makeTwoProjects() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-root-test-'));
    const myProject = path.join(dataDir, 'home', 'my-project');
    const siblingProject = path.join(dataDir, 'home', 'sibling-project');
    fs.mkdirSync(myProject, { recursive: true });
    fs.mkdirSync(siblingProject, { recursive: true });
    fs.writeFileSync(path.join(myProject, 'notes.txt'), 'mine');
    fs.writeFileSync(path.join(siblingProject, 'secret.txt'), 'sibling secret');
    return { dataDir, myProject, siblingProject };
  }

  it('readProjectFile reads from the passed root, not config.dataDir', async () => {
    const { dataDir, myProject } = makeTwoProjects();
    const svc = new FileService({ dataDir }); // no projectDir configured — mirrors server.ts
    const content = await svc.readProjectFile('notes.txt', myProject);
    expect(content).toBe('mine');
  });

  it('readProjectFile cannot reach a sibling project even when both live under the same dataDir', async () => {
    const { dataDir, myProject, siblingProject } = makeTwoProjects();
    const svc = new FileService({ dataDir });
    // Confined to myProject: a relative path can only ever resolve inside it
    // (there is no '../sibling-project/secret.txt' equivalent that stays
    // in-bounds), and reading the sibling's absolute path directly is refused
    // by the `..`-escape clamp since it's outside the chosen root.
    await expect(svc.readProjectFile('../sibling-project/secret.txt', myProject)).rejects.toThrow(
      /outside project/i
    );
    await expect(svc.readProjectFile(path.join(siblingProject, 'secret.txt'), myProject)).rejects.toThrow(
      /outside project/i
    );
  });

  it('readProjectFile cannot reach a SUPERSTRING sibling (e.g. my-project-evil) via prefix-match bypass', async () => {
    // Regression for the Critical finding: `resolved.startsWith(resolvedProjectDir)`
    // with no trailing-separator guard means a sibling directory whose name is a
    // superstring of the project dir's basename (`my-project-evil` vs `my-project`)
    // satisfies `.startsWith()` even though it is NOT inside the project. Unlike
    // the `sibling-project` test above (not a superstring of `my-project`), this
    // case would have PASSED the old clamp and leaked the sibling's file.
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-root-test-'));
    const myProject = path.join(dataDir, 'home', 'my-project');
    const evilSibling = path.join(dataDir, 'home', 'my-project-evil');
    fs.mkdirSync(myProject, { recursive: true });
    fs.mkdirSync(evilSibling, { recursive: true });
    fs.writeFileSync(path.join(evilSibling, 'secret'), 'evil secret');

    const svc = new FileService({ dataDir });
    await expect(svc.readProjectFile('../my-project-evil/secret', myProject)).rejects.toThrow(/outside project/i);
    await expect(svc.readProjectFile(path.join(evilSibling, 'secret'), myProject)).rejects.toThrow(/outside project/i);
  });

  it('falls back to legacy config.projectDir || config.dataDir when root is omitted', async () => {
    const { dataDir, myProject } = makeTwoProjects();
    const svc = new FileService({ dataDir, projectDir: myProject });
    const content = await svc.readProjectFile('notes.txt');
    expect(content).toBe('mine');
    expect(svc.getProjectPath()).toBe(myProject);
  });

  it('getProjectPath returns the override root when provided', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-root-test-'));
    const svc = new FileService({ dataDir });
    expect(svc.getProjectPath('/some/other/root')).toBe('/some/other/root');
  });

  it('writeProjectFile and appendToProjectFile honor the root override', async () => {
    const { dataDir, myProject } = makeTwoProjects();
    const svc = new FileService({ dataDir });
    await svc.writeProjectFile('out.txt', 'hello', myProject);
    expect(fs.readFileSync(path.join(myProject, 'out.txt'), 'utf-8')).toBe('hello');

    await svc.appendToProjectFile('out.txt', ' world', myProject);
    expect(fs.readFileSync(path.join(myProject, 'out.txt'), 'utf-8')).toBe('hello world');
  });

  it('findFiles with scope:project searches the passed root, not a sibling project', async () => {
    const { dataDir, myProject } = makeTwoProjects();
    const svc = new FileService({ dataDir });
    const matches = await svc.findFiles('agent-1', '**/*', 'project', myProject);
    expect(matches.map((m) => m.path)).toEqual(['notes.txt']);
  });

  it('searchFiles with scope:project searches the passed root, not a sibling project', async () => {
    const { dataDir, myProject } = makeTwoProjects();
    const svc = new FileService({ dataDir });
    const matches = await svc.searchFiles('agent-1', 'mine', { scope: 'project', root: myProject });
    expect(matches.map((m) => m.file)).toEqual(['notes.txt']);
  });

  it('searchFiles reports match offsets only when the caller asks for them', async () => {
    // An agent tool's result is read by a model. Offsets it will never render
    // are noise it pays for by the token, so they are opt-in — the editor's
    // route asks, the tools do not.
    const { dataDir, myProject } = makeTwoProjects();
    fs.writeFileSync(path.join(myProject, 'notes.txt'), 'mine and mine again\n');
    const svc = new FileService({ dataDir });

    const forATool = await svc.searchFiles('agent-1', 'mine', { scope: 'project', root: myProject });
    expect(forATool[0]).not.toHaveProperty('ranges');

    const forTheEditor = await svc.searchFiles('agent-1', 'mine', {
      scope: 'project',
      root: myProject,
      ranges: true,
    });
    expect(forTheEditor[0]!.ranges).toEqual([
      { start: 0, end: 4 },
      { start: 9, end: 13 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// P1a: symlink-escape (host-side file tools follow symlinks the agent plants)
//
// `resolveProjectPath`'s lexical `startsWith` clamp only inspects the
// STRING form of the resolved path — it never asks the filesystem what a
// path component actually points to. An untrusted agent confined to
// `myProject` can `ln -s <sibling> sibling-link` and then ask to read
// `sibling-link/secret.txt`; the clamp sees `<myProject>/sibling-link/secret.txt`,
// which is lexically inside `myProject`, and approves it — but `fs.readFile`
// follows the symlink and actually reads `<sibling>/secret.txt`, escaping the
// project sandbox entirely. Reproduced below against the real FileService
// (not a mock) before asserting the fix (realpath containment) blocks it.
// ---------------------------------------------------------------------------
describe('FileService symlink-escape containment (P1a)', () => {
  function makeProjectWithSymlinkedSibling() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-symlink-test-'));
    const myProject = path.join(dataDir, 'home', 'my-project');
    const sibling = path.join(dataDir, 'home', 'sibling-project');
    fs.mkdirSync(myProject, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(myProject, 'notes.txt'), 'mine');
    fs.writeFileSync(path.join(sibling, 'secret.txt'), 'sibling secret');
    // The agent, from inside its own confined project, plants a symlink
    // pointing at the sibling project directory.
    fs.symlinkSync(sibling, path.join(myProject, 'sibling-link'));
    return { dataDir, myProject, sibling };
  }

  it('readProjectFile throws when a lexically-inside path escapes via a planted symlink', async () => {
    const { dataDir, myProject } = makeProjectWithSymlinkedSibling();
    const svc = new FileService({ dataDir });
    await expect(svc.readProjectFile('sibling-link/secret.txt', myProject)).rejects.toThrow(
      /outside project/i
    );
  });

  it('a normal in-project read (no symlinks involved) still works', async () => {
    const { dataDir, myProject } = makeProjectWithSymlinkedSibling();
    const svc = new FileService({ dataDir });
    const content = await svc.readProjectFile('notes.txt', myProject);
    expect(content).toBe('mine');
  });

  it('an intra-project symlink (real target still inside the project) is still allowed', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-symlink-intra-test-'));
    const myProject = path.join(dataDir, 'home', 'my-project');
    fs.mkdirSync(path.join(myProject, 'real-dir'), { recursive: true });
    fs.writeFileSync(path.join(myProject, 'real-dir', 'file.txt'), 'hello');
    fs.symlinkSync(path.join(myProject, 'real-dir'), path.join(myProject, 'alias'));

    const svc = new FileService({ dataDir });
    const content = await svc.readProjectFile('alias/file.txt', myProject);
    expect(content).toBe('hello');
  });

  it('writeProjectFile to a NEW file under a symlinked-out directory throws (deepest-ancestor containment)', async () => {
    const { dataDir, myProject } = makeProjectWithSymlinkedSibling();
    const svc = new FileService({ dataDir });
    await expect(
      svc.writeProjectFile('sibling-link/new-secret.txt', 'leaked', myProject)
    ).rejects.toThrow(/outside project/i);
  });

  it('writeProjectFile through a DANGLING symlink (target outside project, not yet created) throws and creates nothing outside', async () => {
    // Write-escape variant of P1a: unlike the existing-target sibling-link
    // case above, here the symlink's target does not exist yet. Before the
    // lstat-based fix, `assertRealpathWithin`'s existsSync-based ancestor
    // walk treated the dangling target as "not existing", climbed past the
    // symlink to its in-root parent (which resolves fine inside the
    // project), and wrongly allowed the write — `fs.writeFile` then followed
    // the dangling symlink and created a brand-new file OUTSIDE the project
    // (e.g. in a sibling project's directory). This must now throw, and no
    // file may appear at the planted target.
    const { dataDir, myProject, sibling } = makeProjectWithSymlinkedSibling();
    const plantedTarget = path.join(sibling, 'planted-secret.txt');
    fs.symlinkSync(plantedTarget, path.join(myProject, 'dangling-link'));
    expect(fs.existsSync(plantedTarget)).toBe(false);

    const svc = new FileService({ dataDir });
    await expect(svc.writeProjectFile('dangling-link', 'x', myProject)).rejects.toThrow(
      /outside project/i
    );
    expect(fs.existsSync(plantedTarget)).toBe(false);
  });

  it('findFiles (scope: project) does not return a match reached only via a symlinked-out path', async () => {
    const { dataDir, myProject } = makeProjectWithSymlinkedSibling();
    const svc = new FileService({ dataDir });
    const matches = await svc.findFiles('agent-1', '**/*', 'project', myProject);
    const paths = matches.map((m) => m.path);
    expect(paths).toContain('notes.txt');
    expect(paths.some((p) => p.includes('sibling-link'))).toBe(false);
  });

  it('searchFiles (scope: project) does not read or return a match reached only via a symlinked-out path', async () => {
    const { dataDir, myProject } = makeProjectWithSymlinkedSibling();
    const svc = new FileService({ dataDir });
    const matches = await svc.searchFiles('agent-1', 'secret', { scope: 'project', root: myProject });
    expect(matches.some((m) => m.file.includes('sibling-link'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P1b: session-scope symlink-escape (resolvePath had the lexical clamp but no
// realpath containment). Unlike the project scope, the session dir is
// bind-mounted WRITABLE straight into the untrusted agent's OWN bwrap
// confinement (SandboxSpawnService binds `sessionDir`) — so the agent that
// will later call read_file/write_file is the SAME agent that can plant the
// symlink in the first place. `ln -s <sibling> link` inside the session dir,
// then `read_file('link/secret.txt')` followed the symlink and returned the
// sibling's content; `write_file('dangling', …)` through a dangling symlink
// created a file OUTSIDE the session root entirely. Reproduced against the
// real FileService before asserting the fix (assertRealpathWithin, mirroring
// resolveProjectPath) blocks both directions.
// ---------------------------------------------------------------------------
describe('FileService session-scope symlink-escape containment (P1b)', () => {
  function makeSessionWithSymlinkedSibling(agentId = 'agent-1') {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-session-symlink-test-'));
    const sessionDir = path.join(dataDir, 'sessions', agentId);
    const sibling = path.join(dataDir, 'sibling-dir');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'secret.txt'), 'sibling secret');
    // The agent, from inside its OWN writable session dir, plants a symlink
    // pointing at a sibling directory under the shared dataDir.
    fs.symlinkSync(sibling, path.join(sessionDir, 'link'));
    return { dataDir, sessionDir, sibling, agentId };
  }

  it('readFile throws (not the sibling secret) when the path escapes via a planted symlink', async () => {
    const { dataDir, agentId } = makeSessionWithSymlinkedSibling();
    const svc = new FileService({ dataDir });
    await expect(svc.readFile(agentId, 'link/secret.txt')).rejects.toThrow(/outside server/i);
  });

  it('writeFile through a DANGLING symlink throws and creates no file outside the session root', async () => {
    const { dataDir, sessionDir, sibling, agentId } = makeSessionWithSymlinkedSibling();
    const plantedTarget = path.join(sibling, 'planted-secret.txt');
    fs.symlinkSync(plantedTarget, path.join(sessionDir, 'dangling'));
    expect(fs.existsSync(plantedTarget)).toBe(false);

    const svc = new FileService({ dataDir });
    await expect(svc.writeFile(agentId, 'dangling', 'leaked')).rejects.toThrow(/outside server/i);
    expect(fs.existsSync(plantedTarget)).toBe(false);
  });

  it('a normal session read/write of the agent\'s own file still works', async () => {
    const { dataDir, agentId } = makeSessionWithSymlinkedSibling();
    const svc = new FileService({ dataDir });
    await svc.writeFile(agentId, 'notes.txt', 'mine');
    expect(await svc.readFile(agentId, 'notes.txt')).toBe('mine');
  });

  it('image-paste-style write to uploads/img.png still works', async () => {
    const { dataDir, agentId } = makeSessionWithSymlinkedSibling();
    const svc = new FileService({ dataDir });
    const pngBase64 = Buffer.from('\x89PNG\r\n\x1a\n', 'binary').toString('base64');
    const absPath = await svc.writeBinaryFile(agentId, 'uploads/img.png', pngBase64);
    expect(fs.existsSync(absPath)).toBe(true);
  });

  it('a fresh session (dir not yet created) does not crash resolvePath', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-session-fresh-test-'));
    const svc = new FileService({ dataDir });
    expect(() => svc.resolvePath('brand-new-agent', 'work.txt')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// P1b (continued): the auto memory/todo helpers build a FIXED filename
// (todo.md / context.md) inside the session dir. Before this fix they used a
// bare `path.join` rather than the guarded `resolvePath`, so the fixed
// filename itself could be a planted symlink escaping the session dir — the
// read/write calls that followed it would still be reading/writing outside
// the sandbox even though the request never mentioned an escaping path.
// ---------------------------------------------------------------------------
describe('FileService todo/context helpers route through the guarded resolver (P1b)', () => {
  function makeSessionDir(agentId = 'agent-1') {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-todo-symlink-test-'));
    const sessionDir = path.join(dataDir, 'sessions', agentId);
    fs.mkdirSync(sessionDir, { recursive: true });
    return { dataDir, sessionDir, agentId };
  }

  it('readAgentTodo/appendToAgentContext on a NORMAL todo.md/context.md still work', async () => {
    const { dataDir, agentId } = makeSessionDir();
    const svc = new FileService({ dataDir });

    await svc.appendToAgentTodo(agentId, 'do the thing');
    const todo = await svc.readAgentTodo(agentId);
    expect(todo).toContain('do the thing');

    await svc.appendToAgentContext(agentId, 'facts', 'the sky is blue');
    const ctx = await svc.readAgentContext(agentId);
    expect(ctx).toContain('the sky is blue');
  });

  it('writeAgentTodo throws when todo.md is planted as a symlink escaping the session dir', async () => {
    const { dataDir, sessionDir, agentId } = makeSessionDir();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-todo-outside-'));
    fs.symlinkSync(path.join(outside, 'todo.md'), path.join(sessionDir, 'todo.md'));

    const svc = new FileService({ dataDir });
    await expect(svc.writeAgentTodo(agentId, '# Tasks')).rejects.toThrow(/outside server/i);
    expect(fs.existsSync(path.join(outside, 'todo.md'))).toBe(false);
  });

  it('readAgentTodo degrades to null (does not throw) when todo.md is a planted escaping symlink', async () => {
    const { dataDir, sessionDir, agentId } = makeSessionDir();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-todo-outside-read-'));
    fs.writeFileSync(path.join(outside, 'todo.md'), 'stolen from elsewhere');
    fs.symlinkSync(path.join(outside, 'todo.md'), path.join(sessionDir, 'todo.md'));

    const svc = new FileService({ dataDir });
    await expect(svc.readAgentTodo(agentId)).resolves.toBeNull();
  });

  it('appendToAgentContext throws when context.md is planted as a symlink escaping the session dir', async () => {
    const { dataDir, sessionDir, agentId } = makeSessionDir();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-context-outside-'));
    fs.symlinkSync(path.join(outside, 'context.md'), path.join(sessionDir, 'context.md'));

    const svc = new FileService({ dataDir });
    await expect(svc.appendToAgentContext(agentId, 'facts', 'x')).rejects.toThrow(/outside server/i);
    expect(fs.existsSync(path.join(outside, 'context.md'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P1c: server-scope find/search/list symlink-escape. `scope: 'server'` is the
// DEFAULT scope for search_files/find_files (ServerToolExecutor) and globs
// against the agent's own writable session dir. Before this fix,
// findFiles/searchFiles only applied `assertRealpathWithin` when
// `scope === 'project'`, so an agent could `ln -s /etc/passwd leak.txt` (or a
// symlink at a sibling dir under the shared dataDir) inside its OWN session
// dir and have searchFiles/findFiles happily stat/read straight through it —
// an arbitrary-file-read primitive requiring no project sandbox at all, just
// a confined agent writing to its own session dir. listFiles had the
// analogous metadata-leak: `fs.stat` on a symlinked-out entry discloses the
// target's size/existence even without reading its content.
// ---------------------------------------------------------------------------
describe('FileService server-scope find/search/list symlink-escape containment (P1c)', () => {
  // Matches the exact Critical-finding scenario: the agent plants a symlink
  // to a FILE (not a directory) inside its own session dir — `ln -s
  // /etc/passwd leak.txt` — which glob matches directly as a top-level file
  // entry (unlike a symlinked DIRECTORY, which glob's default `follow: false`
  // does not traverse into), so this is what actually drives fs.stat/readFile
  // through the escape for search_files/find_files/list_files.
  function makeSessionWithSymlinkedSiblingFile(agentId = 'agent-1') {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-session-search-symlink-test-'));
    const sessionDir = path.join(dataDir, 'sessions', agentId);
    const sibling = path.join(dataDir, 'sibling-dir');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'secret.txt'), 'sibling secret content');
    // The agent, from inside its OWN writable session dir, plants a symlink
    // whose target is a sibling FILE under the shared dataDir.
    fs.symlinkSync(path.join(sibling, 'secret.txt'), path.join(sessionDir, 'leak.txt'));
    return { dataDir, sessionDir, sibling, agentId };
  }

  it('searchFiles (scope: server) does NOT return the sibling secret\'s content via a session-planted symlinked file', async () => {
    const { dataDir, agentId } = makeSessionWithSymlinkedSiblingFile();
    const svc = new FileService({ dataDir });
    // RED before the fix: this returned a match whose `content` was the
    // sibling's secret, read straight through the planted `leak.txt` symlink.
    const matches = await svc.searchFiles(agentId, 'sibling secret content', { scope: 'server' });
    expect(matches.some((m) => m.content.includes('sibling secret content'))).toBe(false);
    expect(matches.some((m) => m.file === 'leak.txt')).toBe(false);
  });

  it('findFiles (scope: server) omits a match reached only via a session-planted symlinked file', async () => {
    const { dataDir, agentId } = makeSessionWithSymlinkedSiblingFile();
    const svc = new FileService({ dataDir });
    const matches = await svc.findFiles(agentId, '**/*', 'server');
    expect(matches.some((m) => m.path === 'leak.txt')).toBe(false);
  });

  it('listFiles (server root) omits a symlinked-out entry', async () => {
    const { dataDir, agentId } = makeSessionWithSymlinkedSiblingFile();
    const svc = new FileService({ dataDir });
    const files = await svc.listFiles(agentId);
    expect(files.some((f) => f.name === 'leak.txt')).toBe(false);
  });

  it('legit in-session files, subdirs, and intra-session symlinks are still found/searched/listed', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-session-legit-test-'));
    const agentId = 'agent-1';
    const sessionDir = path.join(dataDir, 'sessions', agentId);
    fs.mkdirSync(path.join(sessionDir, 'subdir'), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'root.txt'), 'hello from root');
    fs.writeFileSync(path.join(sessionDir, 'subdir', 'nested.txt'), 'hello from nested');
    // An intra-session symlink whose real target still resolves inside the
    // session dir must remain allowed — only cross-boundary escapes are cut.
    fs.symlinkSync(path.join(sessionDir, 'subdir'), path.join(sessionDir, 'alias'));

    const svc = new FileService({ dataDir });

    const listed = await svc.listFiles(agentId);
    const names = listed.map((f) => f.name).sort();
    expect(names).toEqual(['alias', 'root.txt', 'subdir']);

    // glob's default `follow: false` means it doesn't recurse INTO a
    // symlinked directory to find nested matches (that's pre-existing glob
    // behavior, unrelated to this fix) — but the symlinked entry itself is
    // still a valid match, and since its real target (subdir) resolves
    // INSIDE the session dir, the realpath containment must not reject it.
    const found = await svc.findFiles(agentId, '**/*', 'server');
    const paths = found.map((m) => m.path).sort();
    expect(paths).toContain('root.txt');
    expect(paths).toContain('subdir/nested.txt');
    expect(paths).toContain('alias');

    // Two separate searchFiles calls (rather than one pattern matched against
    // both files). This used to be load-bearing to dodge the shared
    // `RegExp.lastIndex` state of the `gi`-flagged regex searchFiles reused
    // across files (see the search-oracle fix's regex-statelessness tests
    // below, which cover that directly) — now fixed, but kept as two calls
    // here since that's not what THIS test is about.
    const rootMatches = await svc.searchFiles(agentId, 'from root', { scope: 'server' });
    expect(rootMatches.some((m) => m.file === 'root.txt')).toBe(true);
    const nestedMatches = await svc.searchFiles(agentId, 'from nested', { scope: 'server' });
    expect(nestedMatches.some((m) => m.file === 'subdir/nested.txt')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// P1d: listProjectFiles had the same metadata-leak as listFiles (P1c) — the
// target dir is realpath-guarded via resolveProjectPath, but the per-entry
// loop stat'd `fullPath` with no per-entry realpath check, so a symlinked-out
// entry planted in the project root was followed by fs.stat, disclosing the
// target's size/existence. Reproduced against the real FileService before
// asserting the fix (the same per-entry assertRealpathWithin filter as
// listFiles) blocks it.
// ---------------------------------------------------------------------------
describe('FileService project-scope list symlink-escape containment (P1d)', () => {
  function makeProjectWithSymlinkedSiblingFile() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-project-list-symlink-test-'));
    const myProject = path.join(dataDir, 'home', 'my-project');
    const sibling = path.join(dataDir, 'home', 'sibling-project');
    fs.mkdirSync(myProject, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'secret.txt'), 'sibling secret content');
    // The agent, from inside its own confined project, plants a symlink whose
    // target is a sibling FILE outside the project.
    fs.symlinkSync(path.join(sibling, 'secret.txt'), path.join(myProject, 'leak.txt'));
    return { dataDir, myProject, sibling };
  }

  it('listProjectFiles omits a symlinked-out entry', async () => {
    const { dataDir, myProject } = makeProjectWithSymlinkedSiblingFile();
    const svc = new FileService({ dataDir });
    // RED before the fix: this returned an entry named 'leak.txt' whose
    // `size` was the sibling secret's size, disclosed via fs.stat following
    // the planted symlink straight through to the sibling project.
    const files = await svc.listProjectFiles('.', myProject);
    expect(files.some((f) => f.name === 'leak.txt')).toBe(false);
  });

  it('legit in-project files and intra-project symlinks are still listed', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-project-list-legit-test-'));
    const myProject = path.join(dataDir, 'home', 'my-project');
    fs.mkdirSync(path.join(myProject, 'subdir'), { recursive: true });
    fs.writeFileSync(path.join(myProject, 'notes.txt'), 'mine');
    // An intra-project symlink whose real target still resolves inside the
    // project must remain allowed — only cross-boundary escapes are cut.
    fs.symlinkSync(path.join(myProject, 'subdir'), path.join(myProject, 'alias'));

    const svc = new FileService({ dataDir });
    const files = await svc.listProjectFiles('.', myProject);
    const names = files.map((f) => f.name).sort();
    expect(names).toEqual(['alias', 'notes.txt', 'subdir']);
  });
});

// ---------------------------------------------------------------------------
// Search-oracle fix (P1): `searchFiles` created a SINGLE `g`-flagged RegExp
// and reused it via `.test()` across every line of every file. The `g` flag
// makes `.test()` stateful — it advances `regex.lastIndex` on a match, and
// the NEXT `.test()` call (on a different line, even a different file)
// resumes searching from that offset instead of position 0. A denied file
// (e.g. `.env`) is read+searched by `searchFiles` before the caller filters
// it out of the result array, so a match inside `.env` could perturb
// `lastIndex` and flip whether an unrelated ALLOWED file's matching line
// came back — an untrusted agent could use "does probe.txt appear in my
// results?" as a yes/no oracle for guessed `.env` substrings. The fix drops
// the `g` flag (`.test()` never needs `lastIndex` here — there's no `.exec`
// loop, just a per-line boolean check), making every call search from
// position 0, independent of any prior file/line.
// ---------------------------------------------------------------------------
describe('FileService.searchFiles regex statelessness (search-oracle fix)', () => {
  it('a match in one file does not suppress an identical match in another file', async () => {
    const dataDir = makeDataDir();
    const sessionDir = path.join(dataDir, 'sessions', 'agent-1');
    // Both files are a single line consisting of EXACTLY the search token
    // (length 5). Under the old `gi`-flagged shared regex, whichever of
    // these two files glob happens to process FIRST leaves
    // `regex.lastIndex === 5` (the end of its own "TOKEN" match) — and since
    // the second file's line is also exactly 5 characters long, the next
    // `.test()` call starts searching from index 5 (the very end of the
    // string) and finds nothing, incorrectly dropping a real match. This
    // reproduces regardless of which of the two files glob returns first
    // (verified: `/TOKEN/gi.test('TOKEN')` alternates true/false/true across
    // repeated identical inputs), so the test doesn't depend on glob's
    // (unspecified, filesystem-dependent) result ordering.
    fs.writeFileSync(path.join(sessionDir, 'file1.txt'), 'TOKEN');
    fs.writeFileSync(path.join(sessionDir, 'file2.txt'), 'TOKEN');

    const svc = new FileService({ dataDir });
    const matches = await svc.searchFiles('agent-1', 'TOKEN', { scope: 'server' });
    const files = matches.map((m) => m.file).sort();
    // RED under the old `gi` regex (one of the two is silently dropped);
    // GREEN once searchFiles uses a non-global regex.
    expect(files).toEqual(['file1.txt', 'file2.txt']);
  });

  it('a match inside a denied .env-shaped file does not perturb whether an allowed file\'s match is returned', async () => {
    // Mirrors the real oracle shape: a project-scope search over a would-be
    // denied `.env` (searched here without a `deny` predicate, standing in
    // for the pre-filter read that used to happen before
    // ServerToolExecutor's after-the-fact `filterDeniedResults`) and an
    // allowed `probe.txt`. Both contain the query as their entire (5-char)
    // content, so the same lastIndex-exhaustion mechanic as the test above
    // applies regardless of which file is processed first. `glob` matches
    // dotfiles only when the pattern explicitly spells the leading dot (this
    // mirrors the real exploit shape noted in
    // ServerToolExecutor.accessGuard.test.ts: `search_project({query: "=",
    // filePattern: "**/.env*"})`), so the pattern here explicitly includes
    // `**/.*` alongside the default `**/*` to reach both files.
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-project-oracle-test-'));
    const myProject = path.join(dataDir, 'home', 'my-project');
    fs.mkdirSync(myProject, { recursive: true });
    fs.writeFileSync(path.join(myProject, '.env'), 'TOKEN');
    fs.writeFileSync(path.join(myProject, 'probe.txt'), 'TOKEN');

    const svc = new FileService({ dataDir });
    const matches = await svc.searchFiles('agent-1', 'TOKEN', {
      scope: 'project',
      root: myProject,
      glob: '{**/*,**/.*}',
    });
    const files = matches.map((m) => m.file).sort();
    expect(files).toEqual(['.env', 'probe.txt']);
  });
});

// ---------------------------------------------------------------------------
// Search-oracle fix (P1), part 2: skip denied files BEFORE they are ever
// stat'd/read, not just filter them out of the returned array afterward.
// `ServerToolExecutor` threads a `deny` predicate (backed by
// `WorktreeAccessGuard.isDenied`) into `findFiles`/`searchFiles` for
// untrusted project-scope callers; these tests exercise `deny` directly
// against `FileService` so the file-read-skipping behavior is proven at the
// unit closest to the actual fs calls. (`fs/promises`'s exports aren't
// spy-configurable under Vitest's ESM interop, so — per the task's fallback
// — these prove the skip-before-read behavior via content: `.env` holds a
// value that WOULD match/appear if it were read, and it's still absent from
// every result.)
// ---------------------------------------------------------------------------
describe('FileService deny predicate — skip denied files before read (search-oracle fix)', () => {
  function makeProjectWithEnvAndProbe() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-project-deny-test-'));
    const myProject = path.join(dataDir, 'home', 'my-project');
    fs.mkdirSync(myProject, { recursive: true });
    fs.writeFileSync(path.join(myProject, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(myProject, 'probe.txt'), 'SECRET=1');
    return { dataDir, myProject };
  }

  it('findFiles omits a denied .env entry entirely', async () => {
    const { dataDir, myProject } = makeProjectWithEnvAndProbe();
    const svc = new FileService({ dataDir });

    const matches = await svc.findFiles('agent-1', '{**/*,**/.*}', 'project', myProject, (rel) => rel === '.env');
    const paths = matches.map((m) => m.path).sort();
    expect(paths).toEqual(['probe.txt']);
  });

  it('searchFiles omits a denied .env match entirely even though its content matches the query', async () => {
    const { dataDir, myProject } = makeProjectWithEnvAndProbe();
    const svc = new FileService({ dataDir });

    const matches = await svc.searchFiles('agent-1', 'SECRET', {
      scope: 'project',
      root: myProject,
      glob: '{**/*,**/.*}',
      deny: (rel) => rel === '.env',
    });
    const files = matches.map((m) => m.file).sort();
    // The denied file's content ('SECRET=1', which DOES match the query) is
    // never in the result — the deny predicate drops it before it's ever
    // stat'd/read, not just filtered from the return value afterward.
    expect(files).toEqual(['probe.txt']);
  });
});

describe('FileService — check-after-open closes the symlink TOCTOU (F1)', () => {
  it('readProjectFile re-verifies the OPENED fd real path, so a symlink to a denied file is caught', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-toctou-'));
    const proj = path.join(dataDir, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, '.env'), 'SECRET=leak');
    fs.symlinkSync('.env', path.join(proj, 'probe')); // probe -> .env (in-root)
    fs.writeFileSync(path.join(proj, 'ok.txt'), 'fine');
    const svc = new FileService({ dataDir });

    // verify denies any opened inode whose realpath basename is `.env`
    const deny = (real: string): void => {
      if (path.basename(real) === '.env') throw new Error('Access denied by worktree rules');
    };
    // reading the symlink resolves (post-open) to .env -> denied
    await expect(svc.readProjectFile('probe', proj, deny)).rejects.toThrow(/denied/i);
    // a normal file still reads, with verify run on its own (allowed) realpath
    await expect(svc.readProjectFile('ok.txt', proj, deny)).resolves.toBe('fine');

    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('writeProjectFile opens without truncation and re-checks before writing (no clobber of a denied symlink target)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-toctou-w-'));
    const proj = path.join(dataDir, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'secret'), 'ORIGINAL');
    fs.symlinkSync('secret', path.join(proj, 'alias')); // alias -> secret
    const svc = new FileService({ dataDir });
    const deny = (real: string): void => {
      if (path.basename(real) === 'secret') throw new Error('Access denied by worktree rules');
    };
    await expect(svc.writeProjectFile('alias', 'HACKED', proj, deny)).rejects.toThrow(/denied/i);
    // the denied target must be UNTOUCHED (not truncated/clobbered)
    expect(fs.readFileSync(path.join(proj, 'secret'), 'utf8')).toBe('ORIGINAL');

    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('FileService — session-tool readFile check-after-open (F1 gap-1)', () => {
  it('readFile re-verifies the opened inode stays in the session dir (symlink-escape caught)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-sess-toctou-'));
    const svc = new FileService({ dataDir });
    const sessionDir = path.join(dataDir, 'sessions', 'agent-1');
    fs.mkdirSync(sessionDir, { recursive: true });
    const outside = path.join(dataDir, 'outside-secret.env');
    fs.writeFileSync(outside, 'SECRET=leak');
    fs.symlinkSync(outside, path.join(sessionDir, 'escape')); // escape -> ../outside-secret.env
    fs.writeFileSync(path.join(sessionDir, 'ok.txt'), 'fine');

    // reading a symlink that escapes the session dir must be rejected (post-open)
    await expect(svc.readFile('agent-1', 'escape')).rejects.toThrow(/outside/i);
    // a normal in-session file still reads
    await expect(svc.readFile('agent-1', 'ok.txt')).resolves.toBe('fine');

    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
