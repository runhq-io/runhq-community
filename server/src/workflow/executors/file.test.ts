import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { FileNodeExecutor } from './file.js';
import { WorktreeAccessGuard, WorktreeAccessDeniedError } from '../../services/WorktreeAccessGuard.js';
import type { WorkflowNode } from '@runhq/server-protocol';

let root: string;
let exec: FileNodeExecutor;

const fileNode = (data: any): Extract<WorkflowNode, { type: 'file' }> => ({
  id: 'f', type: 'file', position: { x: 0, y: 0 }, data,
});
const baseCtx = () => ({
  runId: 'r', jobId: 'j', agentId: 'a', ctx: {},
  signal: new AbortController().signal,
  emit: () => {},
  getOutgoingEdges: () => [],
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'wf-'));
  exec = new FileNodeExecutor(() => root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('FileNodeExecutor', () => {
  it('writes and reads back', async () => {
    await exec.execute(fileNode({ op: 'write', path: 'a.txt', content: 'hi' }), baseCtx());
    const r = await exec.execute(fileNode({ op: 'read', path: 'a.txt' }), baseCtx());
    expect(r).toEqual({ content: 'hi' });
  });

  it('appends to existing file', async () => {
    writeFileSync(path.join(root, 'log'), 'a');
    await exec.execute(fileNode({ op: 'append', path: 'log', content: 'b' }), baseCtx());
    const r = await exec.execute(fileNode({ op: 'read', path: 'log' }), baseCtx());
    expect(r).toEqual({ content: 'ab' });
  });

  it('lists directory entries', async () => {
    writeFileSync(path.join(root, 'x.txt'), '');
    mkdirSync(path.join(root, 'sub'));
    const r = await exec.execute(fileNode({ op: 'list', path: '.' }), baseCtx()) as any;
    const names = r.entries.map((e: any) => e.name).sort();
    expect(names).toEqual(['sub', 'x.txt']);
    expect(r.entries.find((e: any) => e.name === 'sub').isDir).toBe(true);
    expect(r.entries.find((e: any) => e.name === 'x.txt').isDir).toBe(false);
  });

  it('deletes a file', async () => {
    writeFileSync(path.join(root, 'gone.txt'), '');
    const r = await exec.execute(fileNode({ op: 'delete', path: 'gone.txt' }), baseCtx());
    expect(r).toEqual({ ok: true });
  });

  it('rejects path traversal', async () => {
    await expect(
      exec.execute(fileNode({ op: 'read', path: '../../etc/passwd' }), baseCtx())
    ).rejects.toThrow(/sandbox/i);
  });

  it('rejects null bytes in path', async () => {
    await expect(
      exec.execute(fileNode({ op: 'read', path: 'a\x00.txt' }), baseCtx())
    ).rejects.toThrow(/null byte/i);
  });

  it('write requires content', async () => {
    await expect(
      exec.execute(fileNode({ op: 'write', path: 'a.txt' }), baseCtx())
    ).rejects.toThrow(/content/i);
  });

  it('returns byte count on write', async () => {
    const r = await exec.execute(fileNode({ op: 'write', path: 'b.txt', content: 'hello' }), baseCtx());
    expect((r as any).bytes).toBe(5);
  });

  // Regression: the design
  // agent emitted a file node with `path = "/app/data/home/blog/{{slug}}.md"`
  // — a multi-level nested path under a directory that didn't exist yet. The
  // file_write tool called `fs.writeFile` directly, which fails with ENOENT
  // when any intermediate directory is missing. The agent then fumbled for
  // several turns trying alternate paths (project/blog/, .gitkeep, etc.)
  // before eventually writing to an existing-already-by-luck location.
  // `mkdir -p`-style auto-creation makes the tool match what every modern
  // file-write API does and removes the entire fumble.
  it('writes to a path whose parent directory does not yet exist (auto-creates parent dirs)', async () => {
    const r = await exec.execute(
      fileNode({ op: 'write', path: 'nested/sub/dir/deep.txt', content: 'ok' }),
      baseCtx(),
    );
    expect((r as any).bytes).toBe(2);
    expect(readFileSync(path.join(root, 'nested/sub/dir/deep.txt'), 'utf8')).toBe('ok');
  });

  it('appends to a path whose parent directory does not yet exist (auto-creates parent dirs)', async () => {
    // Append + missing parent dir used to fail with the same ENOENT shape as
    // write. The auto-mkdir contract has to apply symmetrically or callers
    // would still hit the fumble path on append-mode file nodes.
    const r = await exec.execute(
      fileNode({ op: 'append', path: 'logs/2026/05/daily.log', content: 'first\n' }),
      baseCtx(),
    );
    expect((r as any).bytes).toBe(6);
    expect(readFileSync(path.join(root, 'logs/2026/05/daily.log'), 'utf8')).toBe('first\n');
  });

  it('writes to an absolute path that includes the sandbox-root prefix (path is normalized, parent dirs auto-created)', async () => {
    // Mirrors the regression: design agent set `data.path` to an absolute
    // string starting with the sandbox root. After the pathSandbox
    // normalization fix the path resolves to a real fs location under the
    // sandbox; combined with auto-mkdir, the write just works.
    const absPath = `${root}/blog/2026-05-20-hello.md`;
    const r = await exec.execute(
      fileNode({ op: 'write', path: absPath, content: '# hi' }),
      baseCtx(),
    );
    expect((r as any).bytes).toBe(4);
    expect(readFileSync(path.join(root, 'blog/2026-05-20-hello.md'), 'utf8')).toBe('# hi');
  });

  // ---------------------------------------------------------------------------
  // Agentic mode — contract with AgentRun. Loop internals are tested in
  // src/agent/; here we only verify the executor configures AgentRun
  // correctly. The five file_* tools each get an AdditionalTool exposed; the
  // sandboxing semantics are verified at the tool-handler level below.
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Task 12 (P1a) — centralized deny-glob guard wiring. External review found
  // that the File node executor read/wrote straight through Node `fs` on
  // `resolveSafePath` alone, with no deny-glob awareness — an untrusted
  // (widget-origin) job could read a project's `.env` via a File node even
  // though bwrap masks that same path for PTY spawns. These tests prove the
  // executor consults a WorktreeAccessGuard, when wired, both in deterministic
  // mode and in the agentic file_* tool handlers.
  // ---------------------------------------------------------------------------
  describe('deny-glob guard (Task 12)', () => {
    function makeGuard(): WorktreeAccessGuard {
      return new WorktreeAccessGuard({
        getJob: (jobId: string) =>
          jobId === 'job-untrusted'
            ? { untrusted: true, projectId: 'proj-1' }
            : jobId === 'job-trusted'
              ? { untrusted: false, projectId: 'proj-1' }
              : null,
        getProjectStartingFolder: () => root,
        isRulesEnabled: () => true,
        getDeniedGlobs: () => ['.env', '.env.*', '**/.env', '**/.env.*'],
        isGitControlProtected: () => false,
        getSandboxSecretGlobs: () => [],
      });
    }

    it('deterministic mode: denies an untrusted job reading .env', async () => {
      writeFileSync(path.join(root, '.env'), 'SECRET=1');
      const guarded = new FileNodeExecutor({ resolveRoot: () => root, accessGuard: makeGuard() });
      await expect(
        guarded.execute(fileNode({ op: 'read', path: '.env' }), { ...baseCtx(), jobId: 'job-untrusted' }),
      ).rejects.toThrow(WorktreeAccessDeniedError);
    });

    it('deterministic mode: allows a trusted job reading .env', async () => {
      writeFileSync(path.join(root, '.env'), 'SECRET=1');
      const guarded = new FileNodeExecutor({ resolveRoot: () => root, accessGuard: makeGuard() });
      const r = await guarded.execute(
        fileNode({ op: 'read', path: '.env' }),
        { ...baseCtx(), jobId: 'job-trusted' },
      );
      expect(r).toEqual({ content: 'SECRET=1' });
    });

    it('deterministic mode: DENIES a confined (untrusted) job every op, even a non-denied path (Option A)', async () => {
      writeFileSync(path.join(root, 'a.txt'), 'hi');
      const guarded = new FileNodeExecutor({ resolveRoot: () => root, accessGuard: makeGuard() });
      // Option A: the File node does host-process fs — denied wholesale for a
      // confined agent (use the PTY). Even an ordinary file is refused.
      await expect(guarded.execute(
        fileNode({ op: 'read', path: 'a.txt' }),
        { ...baseCtx(), jobId: 'job-untrusted' },
      )).rejects.toThrow(/Access denied|confined agent/);
    });

    it('agentic mode: file_read tool returns a clean denial for an untrusted job on .env, not a crash', async () => {
      writeFileSync(path.join(root, '.env'), 'SECRET=1');
      const calls: any[] = [];
      const runAgent = vi.fn(async (opts: any) => {
        calls.push(opts);
        return {
          result: Promise.resolve({
            finalText: 'ok', tokensConsumed: 10, toolCallCount: 1, failureCount: 0,
            takenEdgeId: 'eOk', chatPostedIncrementally: false,
          }),
          queueUserMessage: vi.fn(), abort: vi.fn(), on: vi.fn(() => () => {}),
        };
      });
      const stubAgent = { id: 'agent-1', name: 'a', serverId: 'srv', systemPrompt: '', jobTitle: '', config: null };
      const guarded = new FileNodeExecutor({
        resolveRoot: () => root,
        runAgent,
        resolveAgent: vi.fn(() => stubAgent),
        accessGuard: makeGuard(),
      });
      await guarded.execute(
        fileNode({ op: 'read', path: '.env', instructions: 'read the env file' }) as any,
        {
          ...baseCtx(),
          jobId: 'job-untrusted',
          runId: 'run-1',
          agentId: 'agent-1',
          emit: vi.fn(),
          emitEvent: vi.fn(),
          emitToolEvent: vi.fn(),
          getOutgoingEdges: vi.fn().mockReturnValue([{ id: 'eOk', source: 'n1', target: 'n2', data: {} }]),
        } as any,
      );
      const fileReadTool = calls[0].additionalTools.find((t: any) => t.definition.name === 'file_read');
      const result = await fileReadTool.handle({ path: '.env' });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Access denied by worktree rules/);
    });

    // -------------------------------------------------------------------------
    // Fix pass (Finding 1, P1) — in-root symlink alias (`ln -s .env alias.txt`)
    // defeats the deny-glob guard: the lexical name isn't deny-globbed, but
    // the real target is. WorktreeAccessGuard now also realpath-resolves the
    // candidate, so this must throw the same as a direct `.env` read.
    // -------------------------------------------------------------------------
    it('deterministic mode: denies an untrusted job reading alias.txt (symlink to denied .env)', async () => {
      writeFileSync(path.join(root, '.env'), 'SECRET=1');
      symlinkSync(path.join(root, '.env'), path.join(root, 'alias.txt'));
      const guarded = new FileNodeExecutor({ resolveRoot: () => root, accessGuard: makeGuard() });
      await expect(
        guarded.execute(fileNode({ op: 'read', path: 'alias.txt' }), { ...baseCtx(), jobId: 'job-untrusted' }),
      ).rejects.toThrow(WorktreeAccessDeniedError);
    });

    // -------------------------------------------------------------------------
    // Fix pass (Finding 2, P2) — the deterministic 'list' op only guarded the
    // LISTED directory itself; without a per-child filter, a deny-globbed
    // `.env` (and a symlink alias resolving to one) still showed up in the
    // returned entries for an untrusted job.
    // -------------------------------------------------------------------------
    it('deterministic mode: list op is DENIED for a confined job (Option A)', async () => {
      writeFileSync(path.join(root, '.env'), 'SECRET=1');
      symlinkSync(path.join(root, '.env'), path.join(root, 'alias.txt'));
      writeFileSync(path.join(root, 'readme.txt'), 'hi');
      const guarded = new FileNodeExecutor({ resolveRoot: () => root, accessGuard: makeGuard() });
      await expect(guarded.execute(
        fileNode({ op: 'list', path: '.' }),
        { ...baseCtx(), jobId: 'job-untrusted' },
      )).rejects.toThrow(/Access denied|confined agent/);
    });

    it('deterministic mode: list op keeps every entry for a trusted job (no regression)', async () => {
      writeFileSync(path.join(root, '.env'), 'SECRET=1');
      symlinkSync(path.join(root, '.env'), path.join(root, 'alias.txt'));
      writeFileSync(path.join(root, 'readme.txt'), 'hi');
      const guarded = new FileNodeExecutor({ resolveRoot: () => root, accessGuard: makeGuard() });
      const r = await guarded.execute(
        fileNode({ op: 'list', path: '.' }),
        { ...baseCtx(), jobId: 'job-trusted' },
      ) as any;
      const names = r.entries.map((e: any) => e.name).sort();
      expect(names).toEqual(['.env', 'alias.txt', 'readme.txt']);
    });

    it('agentic mode: file_list tool output omits .env and an alias entry for an untrusted job', async () => {
      writeFileSync(path.join(root, '.env'), 'SECRET=1');
      symlinkSync(path.join(root, '.env'), path.join(root, 'alias.txt'));
      writeFileSync(path.join(root, 'readme.txt'), 'hi');
      const calls: any[] = [];
      const runAgent = vi.fn(async (opts: any) => {
        calls.push(opts);
        return {
          result: Promise.resolve({
            finalText: 'ok', tokensConsumed: 10, toolCallCount: 1, failureCount: 0,
            takenEdgeId: 'eOk', chatPostedIncrementally: false,
          }),
          queueUserMessage: vi.fn(), abort: vi.fn(), on: vi.fn(() => () => {}),
        };
      });
      const stubAgent = { id: 'agent-1', name: 'a', serverId: 'srv', systemPrompt: '', jobTitle: '', config: null };
      const guarded = new FileNodeExecutor({
        resolveRoot: () => root,
        runAgent,
        resolveAgent: vi.fn(() => stubAgent),
        accessGuard: makeGuard(),
      });
      await guarded.execute(
        fileNode({ op: 'list', path: '.', instructions: 'list the directory' }) as any,
        {
          ...baseCtx(),
          jobId: 'job-untrusted',
          runId: 'run-1',
          agentId: 'agent-1',
          emit: vi.fn(),
          emitEvent: vi.fn(),
          emitToolEvent: vi.fn(),
          getOutgoingEdges: vi.fn().mockReturnValue([{ id: 'eOk', source: 'n1', target: 'n2', data: {} }]),
        } as any,
      );
      // Option A: the file_* tools are denied for a confined agent (every op
      // runs `check`, which fails closed). The tool returns a clean denial.
      const fileListTool = calls[0].additionalTools.find((t: any) => t.definition.name === 'file_list');
      const result = await fileListTool.handle({ path: '.' });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Access denied|confined agent/);
    });
  });

  describe('agentic mode', () => {
    const stubAgent = {
      id: 'agent-1', name: 'a', serverId: 'srv', systemPrompt: '', jobTitle: '', config: null,
    };

    function makeAgenticDeps(over: Record<string, unknown> = {}) {
      const calls: any[] = [];
      const runAgent = vi.fn(async (opts: any) => {
        calls.push(opts);
        return {
          result: Promise.resolve({
            finalText: 'ok',
            tokensConsumed: 100,
            toolCallCount: 1,
            failureCount: 0,
            takenEdgeId: 'eOk',
            chatPostedIncrementally: false,
          }),
          queueUserMessage: vi.fn(),
          abort: vi.fn(),
          on: vi.fn(() => () => {}),
        };
      });
      return {
        resolveRoot: () => root,
        runAgent,
        resolveAgent: vi.fn(() => stubAgent),
        calls,
        ...over,
      };
    }

    function makeAgenticExec(over: Record<string, unknown> = {}) {
      return {
        ...baseCtx(),
        runId: 'run-1',
        jobId: 'job-1',
        agentId: 'agent-1',
        emit: vi.fn(),
        emitEvent: vi.fn(),
        emitToolEvent: vi.fn(),
        getOutgoingEdges: vi.fn().mockReturnValue([
          { id: 'eOk', source: 'n1', target: 'n2', data: { description: 'done' } },
        ]),
        ...over,
      };
    }

    it('calls runAgent with workflow-node surface when instructions is set', async () => {
      const deps = makeAgenticDeps();
      const agenticExec = new FileNodeExecutor(deps);
      const result = await agenticExec.execute(
        fileNode({ op: 'read', path: 'a.txt', instructions: 'inspect a.txt' }) as any,
        makeAgenticExec() as any,
      );
      expect(deps.runAgent).toHaveBeenCalledTimes(1);
      expect(deps.calls[0].surface).toBe('workflow-node');
      expect(result).toMatchObject({ takenEdgeId: 'eOk' });
    });

    it('exposes all five file_* tools as additionalTools', async () => {
      const deps = makeAgenticDeps();
      const agenticExec = new FileNodeExecutor(deps);
      await agenticExec.execute(
        fileNode({ op: 'read', path: 'a.txt', instructions: 'check' }) as any,
        makeAgenticExec() as any,
      );
      const names = (deps.calls[0].additionalTools ?? []).map((t: any) => t.definition.name);
      expect(names).toEqual(expect.arrayContaining(['file_read', 'file_write', 'file_append', 'file_delete', 'file_list']));
    });

    it('falls back to deterministic mode when runAgent is missing', async () => {
      writeFileSync(`${root}/a.txt`, 'content', 'utf8');
      const agenticExec = new FileNodeExecutor({ resolveRoot: () => root });
      const result = await agenticExec.execute(
        fileNode({ op: 'read', path: 'a.txt', instructions: 'check' }) as any,
        makeAgenticExec() as any,
      );
      expect((result as any).content).toBe('content');
    });
  });

});
