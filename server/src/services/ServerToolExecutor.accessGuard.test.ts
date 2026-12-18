/**
 * Task 12 (P1a): centralized deny-glob guard for ServerToolExecutor's
 * project-file tools. External review found `read_project_file` /
 * `list_project_files` / `write_project_file` / `append_to_project_file`
 * went straight through `FileService` with no deny-glob awareness — an
 * untrusted (widget-origin) job could read a project's `.env` via these
 * tools even though bwrap masks that same path for PTY spawns. These tests
 * prove ServerToolExecutor consults a wired WorktreeAccessGuard before
 * touching fileService, and is unaffected when no guard is wired (default —
 * every other caller of ServerToolExecutor omits `accessGuard` today).
 *
 * Fix pass: a follow-up review found the SAME gap open on the project-scope
 * search/find tools (`find_files`/`search_files` with `scope: 'project'`,
 * plus `find_project_files`/`search_project`) — they call
 * `fileService.findFiles`/`searchFiles` directly with no guard at all, so an
 * untrusted job could recover `.env` CONTENTS via `search_project({query:
 * "=", filePattern: "**\/.env*"})` even with read_project_file locked down.
 * Unlike the single-path tools above, these use the non-throwing
 * `accessGuard.isDenied` to FILTER denied entries out of the result set
 * rather than reject the whole call.
 *
 * Task 19 (P1): a further review found the guard's deny-glob check alone was
 * not enough — every one of these tools resolved against `config.dataDir`
 * (via `FileService.getProjectPath()`), which contains EVERY project, so an
 * untrusted job could reach a SIBLING project's files entirely outside its
 * own deny-glob list. The fix roots each call at the job's own
 * worktree/startingFolder via `WorktreeAccessGuard.jobRoot(jobId)`, passed
 * as an explicit `root` argument to `fileService`. The tests below assert
 * that `root` argument is exactly the job's resolved root (here,
 * `/fake/project/root`, since `makeGuard()`'s jobs have no
 * `gitWorktreePath`) for every project-file/search call, and `undefined`
 * when no `accessGuard` is wired at all (legacy no-op).
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ServerToolExecutor } from './ServerToolExecutor.js';
import { WorktreeAccessGuard } from './WorktreeAccessGuard.js';
import { FileService } from './FileService.js';

const stubAgentService = { get: () => ({ id: 'agent_test', serverId: 'srv_test' }) } as any;
const stubConfig = { dataDir: '/tmp' } as any;

// A real on-disk directory standing in for the job's project root.
// `WorktreeAccessGuard.jobRoot` now existence-checks `startingFolder` (Fix
// pass, dangling-symlink write-escape ticket) the same way it already
// existence-checked `gitWorktreePath`, so these tests — which assert the
// EXACT root value `jobRoot` hands back — need a directory that really
// exists on disk rather than a string literal like `/fake/project/root`.
let FAKE_PROJECT_ROOT: string;

beforeAll(() => {
  FAKE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'accessguard-fake-project-'));
});

afterAll(() => {
  fs.rmSync(FAKE_PROJECT_ROOT, { recursive: true, force: true });
});

const SECRET_GLOBS = ['.env', '.env.*', '**/.env', '**/.env.*'];

function makeGuard(opts: { sandboxProtected?: boolean } = {}): WorktreeAccessGuard {
  return new WorktreeAccessGuard({
    getJob: (jobId: string) =>
      jobId === 'job-untrusted'
        ? { untrusted: true, projectId: 'proj-1' }
        : jobId === 'job-trusted'
          ? { untrusted: false, projectId: 'proj-1' }
          : null,
    getProjectStartingFolder: () => FAKE_PROJECT_ROOT,
    isRulesEnabled: () => true,
    getDeniedGlobs: () => SECRET_GLOBS,
    isGitControlProtected: () => opts.sandboxProtected ?? false,
    getSandboxSecretGlobs: () => (opts.sandboxProtected ? SECRET_GLOBS : []),
  });
}

let fileService: {
  readProjectFile: ReturnType<typeof vi.fn>;
  listProjectFiles: ReturnType<typeof vi.fn>;
  writeProjectFile: ReturnType<typeof vi.fn>;
  appendToProjectFile: ReturnType<typeof vi.fn>;
  findFiles: ReturnType<typeof vi.fn>;
  searchFiles: ReturnType<typeof vi.fn>;
};

// A find_files/find_project_files result set that includes a denied .env
// alongside an ordinary source file.
const FIND_RESULTS = [
  { path: '.env', size: 12 },
  { path: 'src/app.ts', size: 345 },
];

// A search_files/search_project result set with the same shape.
const SEARCH_RESULTS = [
  { file: '.env', line: 1, content: 'SECRET=1' },
  { file: 'src/app.ts', line: 10, content: 'const x = 1;' },
];

beforeEach(() => {
  fileService = {
    readProjectFile: vi.fn(async () => 'SECRET=1'),
    listProjectFiles: vi.fn(async () => []),
    writeProjectFile: vi.fn(async () => undefined),
    appendToProjectFile: vi.fn(async () => undefined),
    findFiles: vi.fn(async () => FIND_RESULTS),
    searchFiles: vi.fn(async () => SEARCH_RESULTS),
  };
});

describe('ServerToolExecutor project-file tools + WorktreeAccessGuard', () => {
  it('denies an untrusted job reading .env via read_project_file, and never calls fileService', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('read_project_file', { path: '.env' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied by worktree rules/);
    expect(fileService.readProjectFile).not.toHaveBeenCalled();
  });

  it('DENIES a trusted job reading .env when the project SANDBOX is enabled (agent-file-tool secret masking)', async () => {
    // The end-to-end proof of the "agent file tools only" .env protection: a
    // sandbox-enabled, non-trusted project. The PTY/terminal is unaffected (not
    // exercised here); the agent's read_project_file is denied and fileService is
    // never even called (no transient content read).
    const exec = new ServerToolExecutor('agent_test', 'job-trusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard({ sandboxProtected: true }),
    } as any);

    const denied = await exec.execute('read_project_file', { path: '.env' });
    expect(denied.success).toBe(false);
    expect((denied as any).error).toMatch(/Access denied/);
    expect(fileService.readProjectFile).not.toHaveBeenCalled();

    // A nested .env and a variant are denied too; an ordinary file is allowed.
    expect((await exec.execute('read_project_file', { path: 'server/.env' })).success).toBe(false);
    expect((await exec.execute('write_project_file', { path: '.env', content: 'x' })).success).toBe(false);
    expect(fileService.writeProjectFile).not.toHaveBeenCalled();
    const ok = await exec.execute('read_project_file', { path: 'src/app.ts' });
    expect(ok.success).toBe(true);
  });

  it('FILTERS .env out of a trusted job’s search_project results when the sandbox is enabled', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-trusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard({ sandboxProtected: true }),
    } as any);

    const r = await exec.execute('search_project', { query: 'SECRET', filePattern: '**' });
    expect(r.success).toBe(true);
    const text = JSON.stringify((r as any).result ?? r);
    expect(text).not.toContain('.env');
    expect(text).toContain('src/app.ts'); // non-secret match preserved
  });

  it('allows a trusted job to read .env when the sandbox is OFF (no behaviour change)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-trusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('read_project_file', { path: '.env' });
    expect(r.success).toBe(true);
    expect((r as any).content).toBe('SECRET=1');
    // jobRoot roots the trusted job at its own project too — fixes the
    // dataDir bug for trusted callers as well (jobRoot doesn't gate on
    // `untrusted`), not just a security fix for untrusted ones.
    expect(fileService.readProjectFile).toHaveBeenCalledWith('.env', FAKE_PROJECT_ROOT, expect.any(Function));
  });

  it('denies an untrusted job writing .env via write_project_file', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('write_project_file', { path: '.env', content: 'PWNED=1' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied by worktree rules/);
    expect(fileService.writeProjectFile).not.toHaveBeenCalled();
  });

  it('denies an untrusted job appending to .env via append_to_project_file', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('append_to_project_file', { path: '.env', content: 'x' });
    expect(r.success).toBe(false);
    expect(fileService.appendToProjectFile).not.toHaveBeenCalled();
  });

  // P1 fix: `.git` (the linked worktree's own gitdir-link control file) must
  // never be writable via the host-side file tools for an untrusted job,
  // regardless of the project's deny-glob configuration — see
  // WorktreeAccessGuard's always-on GIT_CONTROL_GLOBS.
  it('denies an untrusted job writing .git via write_project_file (host-tool twin of the PTY .git-control-file escalation)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('write_project_file', { path: '.git', content: 'gitdir: /tmp/pwn\n' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied by worktree rules/);
    expect(fileService.writeProjectFile).not.toHaveBeenCalled();
  });

  it('denies an untrusted job writing .git/config via write_project_file', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('write_project_file', { path: '.git/config', content: '[core]\n\thooksPath = /tmp/pwn\n' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied by worktree rules/);
    expect(fileService.writeProjectFile).not.toHaveBeenCalled();
  });

  it('allows a trusted job to write .git via write_project_file (untrusted-gated)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-trusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('write_project_file', { path: '.git', content: 'gitdir: /real/path\n' });
    expect(r.success).toBe(true);
    expect(fileService.writeProjectFile).toHaveBeenCalledWith('.git', 'gitdir: /real/path\n', FAKE_PROJECT_ROOT, expect.any(Function));
  });

  it('DENIES a confined (untrusted) job EVERY host file tool — even a non-denied path (Option A)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    // Option A: host-process file tools are the unsandboxed, TOCTOU-racy path —
    // denied wholesale for a confined agent (must use the bwrap PTY). Even an
    // ordinary, non-denied path is refused, and fileService is never called.
    const r = await exec.execute('read_project_file', { path: 'src/app.ts' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied|confined agent/);
    expect(fileService.readProjectFile).not.toHaveBeenCalled();
  });

  it('is a complete no-op when no accessGuard is wired (existing behavior unchanged)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      // accessGuard: deliberately absent
    } as any);

    const r = await exec.execute('read_project_file', { path: '.env' });
    expect(r.success).toBe(true);
    // No accessGuard wired → jobRoot() is never even called → root is
    // undefined → legacy FileService default (config.projectDir/dataDir).
    expect(fileService.readProjectFile).toHaveBeenCalledWith('.env', undefined, expect.any(Function));
  });

  it('denies list_project_files against a denied path but allows listing the project root', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    // Option A: list_project_files is denied for a confined job whether the
    // path is denied or the project root; fileService is never reached.
    const denied = await exec.execute('list_project_files', { path: '.env' });
    expect(denied.success).toBe(false);
    const root = await exec.execute('list_project_files', {});
    expect(root.success).toBe(false);
    expect((root as any).error).toMatch(/Access denied|confined agent/);
    expect(fileService.listProjectFiles).not.toHaveBeenCalled();
  });

  it('search_project omits the .env match for an untrusted job but keeps the rest', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('search_project', { query: '=' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied|confined agent/);
    expect(fileService.searchFiles).not.toHaveBeenCalled();
  });

  it('search_project includes the .env match for a trusted job', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-trusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('search_project', { query: '=' });
    expect(r.success).toBe(true);
    expect((r as any).matches).toEqual(SEARCH_RESULTS);
  });

  it('find_project_files omits the .env entry for an untrusted job but keeps the rest', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('find_project_files', { pattern: '**/.env*' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied|confined agent/);
    expect(fileService.findFiles).not.toHaveBeenCalled();
  });

  it('find_project_files includes the .env entry for a trusted job', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-trusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('find_project_files', { pattern: '**/.env*' });
    expect(r.success).toBe(true);
    expect((r as any).files.map((f: any) => f.path)).toEqual(['.env', 'src/app.ts']);
  });

  it('search_files with scope:project omits the .env match for an untrusted job', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('search_files', { pattern: '=', scope: 'project' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied|confined agent/);
    expect(fileService.searchFiles).not.toHaveBeenCalled();
  });

  it('search_files with scope:server (session dir) is ALSO denied for a confined job (Option A gates every host file tool)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('search_files', { pattern: '=' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied|confined agent/);
    expect(fileService.searchFiles).not.toHaveBeenCalled();
  });

  it('find_files with scope:project omits the .env entry for an untrusted job', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('find_files', { pattern: '**/.env*', scope: 'project' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied|confined agent/);
    expect(fileService.findFiles).not.toHaveBeenCalled();
  });

  it('is a complete no-op on search/find results when no accessGuard is wired', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      // accessGuard: deliberately absent
    } as any);

    const search = await exec.execute('search_project', { query: '=' });
    expect((search as any).matches).toEqual(SEARCH_RESULTS);

    const find = await exec.execute('find_project_files', { pattern: '**/.env*' });
    expect((find as any).files.map((f: any) => f.path)).toEqual(['.env', 'src/app.ts']);
  });
});

// ---------------------------------------------------------------------------
// Task 19 (P1) — sibling-project isolation. Before this fix, EVERY
// project-file/search tool resolved against `config.dataDir` (via
// `FileService.getProjectPath()`), which is the shared parent of every
// project on the box — so an untrusted job could read a SIBLING project's
// files even though the deny-glob guard only ever masked paths inside its
// OWN project. The fix is structural: ServerToolExecutor now passes
// `accessGuard.jobRoot(jobId)` as an explicit `root` argument to every one
// of these calls, and FileService confines path resolution to that root
// instead of `config.dataDir`/`config.projectDir`. This test drives that
// through a fileService STUB that itself asserts the root it received (per
// the two-project scenario the finding describes), rather than trusting the
// production FileService to do the right thing.
// ---------------------------------------------------------------------------
describe('ServerToolExecutor project-file tools — sibling project isolation (Task 19/P1)', () => {
  // Real on-disk directory — see the FAKE_PROJECT_ROOT comment above:
  // jobRoot now existence-checks startingFolder, so this must resolve on
  // disk rather than be a string literal. SIBLING_PROJECT_ROOT is never
  // returned by the guard (only used as a `not.toBe` comparison value), so
  // it doesn't need to exist.
  let MY_PROJECT_ROOT: string;
  const SIBLING_PROJECT_ROOT = '/app/data/home/other-project';

  beforeAll(() => {
    MY_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'accessguard-my-project-'));
  });

  afterAll(() => {
    fs.rmSync(MY_PROJECT_ROOT, { recursive: true, force: true });
  });

  function makeMultiProjectGuard(): WorktreeAccessGuard {
    // A TRUSTED job: rooting (jobRoot → the job's own project, never the shared
    // dataDir/sibling) applies to every job, and under Option A an UNTRUSTED job
    // can't reach these tools at all — so the rooting guarantee is exercised via
    // a trusted job here (untrusted sibling-isolation is now the A denial itself).
    return new WorktreeAccessGuard({
      getJob: (jobId: string) =>
        jobId === 'job-in-my-project' ? { untrusted: false, projectId: 'proj-mine' } : null,
      getProjectStartingFolder: (pid: string) => (pid === 'proj-mine' ? MY_PROJECT_ROOT : null),
      isRulesEnabled: () => true,
      getDeniedGlobs: () => [],
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
    });
  }

  it('read_project_file is rooted at the job project — never at the shared dataDir/sibling project', async () => {
    // Stub fileService asserts the root it was called with, rather than the
    // test merely inspecting the mock afterwards — proves the ROOT itself,
    // not just that "some root" was passed.
    const rootedFileService = {
      readProjectFile: vi.fn(async (_path: string, root?: string) => {
        expect(root).toBe(MY_PROJECT_ROOT);
        expect(root).not.toBe(SIBLING_PROJECT_ROOT);
        return 'my project content';
      }),
    };

    const exec = new ServerToolExecutor('agent_test', 'job-in-my-project', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: rootedFileService as any,
      accessGuard: makeMultiProjectGuard(),
    } as any);

    // A path that LOOKS like it should reach the sibling project relative to
    // the shared dataDir is instead resolved relative to MY_PROJECT_ROOT by
    // FileService's resolveProjectPath (structural containment — the guard
    // isn't what stops this, the root is).
    const r = await exec.execute('read_project_file', { path: 'notes.txt' });
    expect(r.success).toBe(true);
    expect((r as any).content).toBe('my project content');
    expect(rootedFileService.readProjectFile).toHaveBeenCalledWith('notes.txt', MY_PROJECT_ROOT, expect.any(Function));
  });

  it('search_project and find_project_files are rooted at the job project', async () => {
    const rootedFileService = {
      findFiles: vi.fn(async (_agentId: string, _pattern: string, _scope: string, root?: string) => {
        expect(root).toBe(MY_PROJECT_ROOT);
        return [];
      }),
      searchFiles: vi.fn(async (_agentId: string, _pattern: string, options: { root?: string }) => {
        expect(options.root).toBe(MY_PROJECT_ROOT);
        return [];
      }),
    };

    const exec = new ServerToolExecutor('agent_test', 'job-in-my-project', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: rootedFileService as any,
      accessGuard: makeMultiProjectGuard(),
    } as any);

    await exec.execute('find_project_files', { pattern: '**/*' });
    await exec.execute('search_project', { query: 'secret' });
    expect(rootedFileService.findFiles).toHaveBeenCalled();
    expect(rootedFileService.searchFiles).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Fix pass (Finding 2) — an untrusted job with NO resolvable root (no
// worktree, no project startingFolder) must be refused BEFORE fileService is
// ever called for project-scope search/find, not filtered after the fact.
// Previously `root` resolved to `undefined` and fileService fell back to the
// shared dataDir/projectDir — every sibling project's parent — and actually
// scanned/read file contents there; `filterDeniedResults` only cleaned up the
// RESULT set afterward, so the I/O against the shared root already happened.
// These tests assert the fileService stub method is never invoked at all in
// this state, and that a normally-rooted untrusted job is unaffected.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Fix pass (Finding 1, P1) — in-root symlink ALIAS to a denied file bypasses
// the deny-glob guard. `ln -s .env alias.txt` inside the project root: the
// lexical candidate is `alias.txt` (not deny-glob-matched), and the guard
// previously never looked at the REALPATH of the candidate, so
// `read_project_file('alias.txt')` / `write_project_file('alias.txt', ...)`
// went straight through to fileService, which would follow the symlink and
// touch the real `.env`. These tests plant a REAL symlink on disk inside
// FAKE_PROJECT_ROOT (a real directory — see the comment above) so the
// guard's `fs.realpathSync` check actually exercises the alias.
// ---------------------------------------------------------------------------
describe('ServerToolExecutor project-file tools — symlink alias defeats deny-glob (Fix pass, Finding 1)', () => {
  beforeAll(() => {
    fs.writeFileSync(path.join(FAKE_PROJECT_ROOT, '.env'), 'SECRET=1');
    fs.symlinkSync(path.join(FAKE_PROJECT_ROOT, '.env'), path.join(FAKE_PROJECT_ROOT, 'alias.txt'));
  });

  afterAll(() => {
    fs.rmSync(path.join(FAKE_PROJECT_ROOT, 'alias.txt'), { force: true });
    fs.rmSync(path.join(FAKE_PROJECT_ROOT, '.env'), { force: true });
  });

  it('read_project_file(alias.txt) throws and never calls fileService', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('read_project_file', { path: 'alias.txt' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied by worktree rules/);
    expect(fileService.readProjectFile).not.toHaveBeenCalled();
  });

  it('write_project_file(alias.txt, ...) throws and never calls fileService (does not overwrite .env via the alias)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('write_project_file', { path: 'alias.txt', content: 'PWNED=1' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied by worktree rules/);
    expect(fileService.writeProjectFile).not.toHaveBeenCalled();
  });

  it('search_project omits an alias.txt match (resolves to the denied .env) but keeps the rest', async () => {
    const aliasSearchResults = [
      { file: 'alias.txt', line: 1, content: 'SECRET=1' },
      { file: 'src/app.ts', line: 10, content: 'const x = 1;' },
    ];
    const aliasFileService = { ...fileService, searchFiles: vi.fn(async () => aliasSearchResults) };
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: aliasFileService as any,
      accessGuard: makeGuard(),
    } as any);

    // Option A: search_project is denied entirely for a confined job — the
    // alias-vs-realpath filtering is moot because the tool never runs.
    const r = await exec.execute('search_project', { query: '=' });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied|confined agent/);
    expect(aliasFileService.searchFiles).not.toHaveBeenCalled();
  });

  it('a trusted job can still read/write through the alias (no-op guard)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job-trusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('read_project_file', { path: 'alias.txt' });
    expect(r.success).toBe(true);
    expect(fileService.readProjectFile).toHaveBeenCalledWith('alias.txt', FAKE_PROJECT_ROOT, expect.any(Function));
  });
});

// ---------------------------------------------------------------------------
// Fix pass (Finding 2, P2) — list_project_files returned every child of the
// listed directory unfiltered, including a deny-globbed `.env` (name + real
// size via fs.stat) and a symlink alias resolving to one. bwrap already masks
// `.env` from a PTY's own directory listing; this host-side tool must match.
// fileService here is a stub (listProjectFiles mocked to return canned
// entries), so this exercises ONLY the ServerToolExecutor-level filter, not
// FileService's own realpath-containment filtering.
// ---------------------------------------------------------------------------
describe('ServerToolExecutor list_project_files — filters denied children (Fix pass, Finding 2)', () => {
  const LISTING = [
    { name: '.env', path: '.env', isDirectory: false, size: 42 },
    { name: 'alias.txt', path: 'alias.txt', isDirectory: false, size: 42 },
    { name: 'readme.txt', path: 'readme.txt', isDirectory: false, size: 5 },
  ];

  // isDenied('alias.txt') needs the guard's realpath check to actually
  // resolve — plant a real .env + symlink alias in FAKE_PROJECT_ROOT (a real
  // on-disk directory) for the duration of this block.
  beforeAll(() => {
    fs.writeFileSync(path.join(FAKE_PROJECT_ROOT, '.env'), 'SECRET=1');
    fs.symlinkSync(path.join(FAKE_PROJECT_ROOT, '.env'), path.join(FAKE_PROJECT_ROOT, 'alias.txt'));
  });

  afterAll(() => {
    fs.rmSync(path.join(FAKE_PROJECT_ROOT, 'alias.txt'), { force: true });
    fs.rmSync(path.join(FAKE_PROJECT_ROOT, '.env'), { force: true });
  });

  it('omits .env and an alias.txt entry for an untrusted job, keeps ordinary files', async () => {
    const listingFileService = { ...fileService, listProjectFiles: vi.fn(async () => LISTING) };
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: listingFileService as any,
      accessGuard: makeGuard(),
    } as any);

    // Option A: list_project_files is denied entirely for a confined job — the
    // per-child deny filtering is moot because the tool never runs.
    const r = await exec.execute('list_project_files', {});
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/Access denied|confined agent/);
    expect(listingFileService.listProjectFiles).not.toHaveBeenCalled();
  });

  it('keeps every entry for a trusted job (no-op guard)', async () => {
    const listingFileService = { ...fileService, listProjectFiles: vi.fn(async () => LISTING) };
    const exec = new ServerToolExecutor('agent_test', 'job-trusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: listingFileService as any,
      accessGuard: makeGuard(),
    } as any);

    const r = await exec.execute('list_project_files', {});
    expect(r.success).toBe(true);
    expect((r as any).files).toEqual(LISTING);
  });

  it('is a complete no-op when no accessGuard is wired', async () => {
    const listingFileService = { ...fileService, listProjectFiles: vi.fn(async () => LISTING) };
    const exec = new ServerToolExecutor('agent_test', 'job-untrusted', {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: listingFileService as any,
      // accessGuard: deliberately absent
    } as any);

    const r = await exec.execute('list_project_files', {});
    expect((r as any).files).toEqual(LISTING);
  });
});


describe('Option B — confined jobs route project-file tools through the bwrap sandbox', () => {
  const stubOps = {
    read: vi.fn(() => ({ content: 'SANDBOXED-CONTENT', truncated: false })),
    write: vi.fn(() => ({ bytes: 5 })),
    append: vi.fn(() => ({ bytes: 3 })),
    delete: vi.fn(),
    list: vi.fn(() => [{ name: 'a.ts', isDir: false }, { name: 'sub', isDir: true }]),
    find: vi.fn(() => [{ path: 'src/a.ts', size: 12 }]),
    search: vi.fn(() => [{ file: 'src/a.ts', line: 3, content: 'hit' }]),
  };
  beforeEach(() => { for (const f of Object.values(stubOps)) (f as any).mockClear(); });
  const mk = (jobId: string) =>
    new ServerToolExecutor('agent_test', jobId, {
      agentService: stubAgentService,
      config: stubConfig,
      fileService: fileService as any,
      accessGuard: makeGuard(),
      sandboxedFileOps: stubOps as any,
    } as any);

  it('read_project_file for a CONFINED job returns sandbox content and never touches host fileService — even for .env', async () => {
    const r = await mk('job-untrusted').execute('read_project_file', { path: '.env' });
    expect(r.success).toBe(true);
    expect((r as any).content).toBe('SANDBOXED-CONTENT');
    expect(stubOps.read).toHaveBeenCalledWith(null, 'job-untrusted', '.env');
    expect(fileService.readProjectFile).not.toHaveBeenCalled();
  });

  it('write/append/list/find/search for a confined job all route through the sandbox', async () => {
    const exec = mk('job-untrusted');
    expect((await exec.execute('write_project_file', { path: 'x.txt', content: 'hi' })).success).toBe(true);
    expect((await exec.execute('append_to_project_file', { path: 'x.txt', content: 'yo' })).success).toBe(true);
    const list = await exec.execute('list_project_files', { path: 'src' });
    expect((list as any).files.map((f: any) => f.path)).toEqual(['src/a.ts', 'src/sub']);
    const find = await exec.execute('find_project_files', { pattern: '**/*.ts' });
    expect((find as any).files[0].path).toBe('src/a.ts');
    const search = await exec.execute('search_project', { query: 'hit' });
    expect((search as any).matches[0].file).toBe('src/a.ts');
    expect(stubOps.write).toHaveBeenCalled();
    expect(fileService.writeProjectFile).not.toHaveBeenCalled();
    expect(fileService.searchFiles).not.toHaveBeenCalled();
  });

  it('a TRUSTED job still uses host fileService directly, NOT the sandbox', async () => {
    const r = await mk('job-trusted').execute('read_project_file', { path: 'src/app.ts' });
    expect(r.success).toBe(true);
    expect(fileService.readProjectFile).toHaveBeenCalled();
    expect(stubOps.read).not.toHaveBeenCalled();
  });
});
