import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PreviewSlotService, type PreviewSlotServiceDeps, PR_PREVIEW_IDLE_MS, PREVIEW_CONCURRENCY_CAP } from './PreviewSlotService.js';
import type { SandboxSpec } from './PreviewSandbox.js';

const SERVER_ID = 'srv_1';
const JOB = {
  id: 'job_1', projectId: 'proj_1', channelId: 'chan_job',
  gitBranch: 'session/job_1/ticket-deadbeef', gitWorktreePath: '/home/sessions/job_1',
};
// PR preview requires a dedicated project-level command (no fallback to tabs).
const PROJECT = {
  id: 'proj_1',
  // The real checkout field. `projectPath` never existed on Project — reading
  // it silently disabled the env copy for every project while
  // this suite kept passing.
  startingFolder: '/app/data/home/myproj',
  // Copying is opt-in; this fixture opts in so the pipeline test exercises it.
  previewCopyPaths: ['.env'],
  prPreviewStartCommand: 'pnpm dev' as string | null,
};
// The channel now only carries optional setup/env-copy tuning.
const PREVIEW_CHANNEL = {
  id: 'chan_prev',
  agentConfig: {
    previewSetupCommand: 'pnpm install',
    previewCopyGlobs: null,
  },
  previewUrl: null,
};

/**
 * Default fake previewSandbox used by all tests.  Avoids requiring `ip`, `bwrap`,
 * or `iptables` in the test environment while still exercising the wiring:
 *   - wrapCommand produces a single wrapped line containing both PORT and the command
 *   - provision/teardown are no-ops that resolve immediately
 */
function makeFakeSandbox(overrides: Partial<PreviewSlotServiceDeps['previewSandbox']> = {}): NonNullable<PreviewSlotServiceDeps['previewSandbox']> {
  return {
    netnsName: (jobId: string) => `preview_${jobId.replace(/[^a-zA-Z0-9_]/g, '_')}`,
    wrapCommand: (spec: SandboxSpec, cmd: string) => ({
      exec: 'ip',
      args: ['netns', 'exec', spec.netns, 'bwrap', '--', 'bash', '-lc', `export PORT=${spec.port}; ${cmd}`],
    }),
    provision: vi.fn(async () => ({ proxy: { close: async () => {} } })),
    teardown: vi.fn(async () => {}),
    ...overrides,
  } as any;
}

function makeDeps(overrides: Partial<PreviewSlotServiceDeps> = {}): PreviewSlotServiceDeps & {
  emitted: Array<{ event: string; payload: any }>;
  sessions: { created: any[]; written: Array<[string, string]>; closed: string[] };
  clock: { t: number };
} {
  const emitted: Array<{ event: string; payload: any }> = [];
  const clock = { t: 1_000_000 };
  const sessions = { created: [] as any[], written: [] as Array<[string, string]>, closed: [] as string[] };
  let nextSession = 1;
  return {
    serverId: SERVER_ID,
    jobService: {
      getByGitBranch: vi.fn((_s: string, b: string) => (b === JOB.gitBranch ? { ...JOB } : null)),
      setPreview: vi.fn(),
    } as any,
    projectService: { get: vi.fn(() => ({ ...PROJECT })), update: vi.fn(), list: vi.fn(() => []) } as any,
    channelService: { list: vi.fn(() => [PREVIEW_CHANNEL]) } as any,
    previewManager: {
      allocatePort: vi.fn(async () => 3101),
      allocatePortBlock: vi.fn(async () => 3101),
      releasePort: vi.fn(),
    } as any,
    terminalManager: {
      createSession: vi.fn((agentId: string, opts: any) => {
        sessions.created.push({ agentId, ...opts });
        return `terminal-${nextSession++}`;
      }),
      write: vi.fn((id: string, data: string) => { sessions.written.push([id, data]); }),
      close: vi.fn((id: string) => { sessions.closed.push(id); }),
    } as any,
    eventBus: { emit: vi.fn((event: string, payload: any) => { emitted.push({ event, payload }); }) } as any,
    // injected effects — instant fakes
    worktreeExists: vi.fn(() => true),
    copyEnvFiles: vi.fn(async () => ['.env']),
    runSetup: vi.fn(async () => ({ ok: true, output: '' })),
    setupAlreadyDone: vi.fn(() => false),
    recordSetupDone: vi.fn(async () => {}),
    probe: vi.fn(async () => true),
    sleep: vi.fn(async () => {}),
    now: () => clock.t,
    // Default sandbox fake — tests that care about specifics can override via previewSandbox.
    // sandboxEnabled defaults ON here so existing sandbox-asserting tests exercise the wrapped
    // path against the fake; the legacy unsandboxed path is covered by its own test below.
    previewSandbox: makeFakeSandbox(),
    sandboxEnabled: true,
    // Avoid real filesystem I/O in tests: just return a deterministic path without mkdir
    mkDataDir: vi.fn(async (jobId: string) => `/tmp/preview-data/${jobId}`),
    emitted, sessions, clock,
    ...overrides,
  } as any;
}

async function flush(): Promise<void> {
  // let the fire-and-forget pipeline settle
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe('PreviewSlotService.start', () => {
  it('runs the full pipeline: copy env → setup → spawn PTY in worktree with PORT → ready', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    const result = await svc.start('proj_1', JOB.gitBranch);
    expect(result.ok).toBe(true);
    await flush();

    expect(deps.copyEnvFiles).toHaveBeenCalledWith('/app/data/home/myproj', JOB.gitWorktreePath, ['.env']);
    // The setup is the worktree's own code: it runs as the job.
    expect(deps.runSetup).toHaveBeenCalledWith('pnpm install', JOB.gitWorktreePath, expect.any(Function), { jobId: JOB.id });
    // PTY spawned in the worktree, attributed to the job's channel
    expect(deps.sessions.created[0]).toMatchObject({
      agentId: 'chan_job', cwd: JOB.gitWorktreePath, source: 'pr-preview', jobId: 'job_1',
    });
    // The sandbox-wrapped command is a single PTY write that includes both PORT
    // and the dev command (no longer two separate writes).
    const sessionId = 'terminal-1';
    const writesForSession = deps.sessions.written.filter(([id]) => id === sessionId);
    const wrappedWrite = writesForSession.find(([, d]) => d.includes('pnpm dev'));
    expect(wrappedWrite).toBeDefined();
    // PORT= appears in the same write as the command (bwrap --setenv PORT and/or inner bash -lc)
    expect(wrappedWrite![1]).toContain('PORT=3101');
    // job preview fields set → proxy port→project resolution works
    expect(deps.jobService.setPreview).toHaveBeenCalledWith('job_1', 'http://localhost:3101', 3101);

    const statuses = deps.emitted.filter((e) => e.event === 'pr-preview:status').map((e) => e.payload.status);
    // The final-flush emitState after setup adds an extra 'preparing' before 'starting';
    // 'starting' is emitted twice — once on entering the phase, once with the spawned
    // session ids (see the terminal-ids test below).
    expect(statuses).toEqual(['preparing', 'preparing', 'starting', 'starting', 'ready']);
    expect(svc.getState('proj_1')).toMatchObject({ status: 'ready', port: 3101, jobId: 'job_1', branch: JOB.gitBranch });
  });

  it('broadcasts the spawned terminal session ids while still starting, not only once ready', async () => {
    // The probe loop is the longest phase of a preview start — the whole point of
    // the terminal is watching the dev server boot *during* it. If the session ids
    // only reach the client on 'ready', there is nothing to open while it hangs.
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    const starting = deps.emitted
      .filter((e) => e.event === 'pr-preview:status' && e.payload.status === 'starting')
      .map((e) => e.payload);
    expect(starting.at(-1)!.terminalSessionIds).toEqual(['terminal-1']);
  });

  it('broadcasts every start command’s session id while the FIRST probe is still pending', async () => {
    // Asserting on the event history after the pipeline settles is not enough: an
    // implementation that emitted only once the probe loop ended would satisfy it
    // while users stayed blind for the real two-minute wait. So the first probe is
    // held open, and the assertion runs while it hangs.
    let releaseProbe: (reachable: boolean) => void = () => {};
    const firstProbe = new Promise<boolean>((resolve) => { releaseProbe = resolve; });
    let probeCalls = 0;

    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({
        ...PROJECT,
        prPreviewStartCommand: null,
        prPreviewStartCommands: [
          { id: 'c1', name: 'web', command: 'pnpm dev' },
          { id: 'c2', name: 'api', command: 'pnpm api' },
        ],
      })) } as any,
      probe: vi.fn(() => (probeCalls++ === 0 ? firstProbe : Promise.resolve(true))),
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    // Mid-start: the probe has not answered, so the preview is still 'starting'.
    expect(svc.getState('proj_1')!.status).toBe('starting');
    const midStart = deps.emitted
      .filter((e) => e.event === 'pr-preview:status' && e.payload.status === 'starting')
      .map((e) => e.payload);
    expect(midStart.at(-1)!.terminalSessionIds).toEqual(['terminal-1', 'terminal-2']);

    releaseProbe(true);
    await flush();
    expect(svc.getState('proj_1')!.status).toBe('ready');
  });

  it('runs the dedicated prPreviewStartCommand as the single start command', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ ...PROJECT, prPreviewStartCommand: 'cd client && npm run dev -- --port $PORT' })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    const result = await svc.start('proj_1', JOB.gitBranch);
    expect(result.ok).toBe(true);
    await flush();
    expect(deps.sessions.created).toHaveLength(1);
    const cmdWrites = deps.sessions.written.filter(([, d]) => d.includes('npm run dev -- --port $PORT'));
    expect(cmdWrites).toHaveLength(1);
  });

  it('runs every prPreviewStartCommands entry, one terminal each, all binding $PORT', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({
        ...PROJECT,
        prPreviewStartCommand: null,
        prPreviewStartCommands: [
          { id: 'c1', name: 'web', command: 'cd client && npm run dev -- --port $PORT' },
          { id: 'c2', name: 'api', command: 'cd server && npm start' },
        ],
      })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    const result = await svc.start('proj_1', JOB.gitBranch);
    expect(result.ok).toBe(true);
    await flush();
    // One PTY session per command, each labeled + tagged by its stable id.
    expect(deps.sessions.created).toHaveLength(2);
    expect(deps.sessions.created.map((s) => s.commandId)).toEqual(['pr-preview:c1', 'pr-preview:c2']);
    expect(deps.sessions.created.map((s) => s.label)).toEqual(['PR preview: web', 'PR preview: api']);
    // Both commands were actually written into their terminals.
    expect(deps.sessions.written.some(([, d]) => d.includes('npm run dev -- --port $PORT'))).toBe(true);
    expect(deps.sessions.written.some(([, d]) => d.includes('cd server && npm start'))).toBe(true);
    // A contiguous port block sized to the command count is reserved so the
    // backend can safely bind $((PORT+1)) without racing another allocation.
    expect(deps.previewManager.allocatePortBlock).toHaveBeenCalledWith('pr-preview:job_1#1', 2);
  });

  it('reserves a single-port block for a one-command preview', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({
        ...PROJECT,
        prPreviewStartCommand: null,
        prPreviewStartCommands: [{ id: 'c1', command: 'pnpm dev -- --port $PORT' }],
      })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(deps.previewManager.allocatePortBlock).toHaveBeenCalledWith('pr-preview:job_1#1', 1);
  });

  it('prefers prPreviewStartCommands over the legacy single prPreviewStartCommand', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({
        ...PROJECT,
        prPreviewStartCommand: 'pnpm legacy-dev',
        prPreviewStartCommands: [{ id: 'c1', command: 'pnpm new-dev -- --port $PORT' }],
      })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(deps.sessions.created).toHaveLength(1);
    expect(deps.sessions.written.some(([, d]) => d.includes('pnpm new-dev'))).toBe(true);
    expect(deps.sessions.written.some(([, d]) => d.includes('pnpm legacy-dev'))).toBe(false);
  });

  it('falls back to the legacy single command when prPreviewStartCommands is empty', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({
        ...PROJECT,
        prPreviewStartCommand: 'pnpm dev -- --port $PORT',
        prPreviewStartCommands: [],
      })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    expect((await svc.start('proj_1', JOB.gitBranch)).ok).toBe(true);
    await flush();
    expect(deps.sessions.created).toHaveLength(1);
    expect(deps.sessions.written.some(([, d]) => d.includes('pnpm dev -- --port $PORT'))).toBe(true);
  });

  it('drops blank-command entries and fails with no_start_command when all are blank', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({
        ...PROJECT,
        prPreviewStartCommand: null,
        prPreviewStartCommands: [{ id: 'c1', command: '   ' }, { id: 'c2', command: '' }],
      })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    expect(await svc.start('proj_1', JOB.gitBranch)).toMatchObject({ ok: false, code: 'no_start_command' });
    expect(deps.sessions.created).toHaveLength(0);
  });

  it('fails FAST with no_start_command when no dedicated command is set (no fallback to tabs)', async () => {
    // Even if the project has normal preview/terminal tabs, PR preview must not
    // run them — they target the main checkout on fixed ports, not the worktree
    // on $PORT. Without a dedicated command it returns immediately (no probe).
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ id: 'proj_1', projectPath: null, prPreviewStartCommand: null, tabs: [{ id: 'tab-term', type: 'terminal', command: 'pnpm dev' }] })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    expect(await svc.start('proj_1', JOB.gitBranch)).toMatchObject({ ok: false, code: 'no_start_command' });
    // No PTY session spawned, no probe — it bailed before the pipeline.
    expect(deps.sessions.created).toHaveLength(0);
    expect(deps.probe).not.toHaveBeenCalled();
  });

  it('treats a blank/whitespace prPreviewStartCommand as unset (no_start_command)', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ ...PROJECT, prPreviewStartCommand: '   ' })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    expect(await svc.start('proj_1', JOB.gitBranch)).toMatchObject({ ok: false, code: 'no_start_command' });
  });

  it('GitHub-linked project (no local checkout): skips env copy and still previews', async () => {
    // GitHub projects have no shared main checkout — startingFolder is null and
    // each job clones into its own worktree. Secrets flow via the job env, not
    // env-file copy, so a missing mainRepoPath must NOT hard-fail the preview.
    const deps = makeDeps({
      projectService: {
        get: vi.fn(() => ({ ...PROJECT, startingFolder: null })),
        update: vi.fn(), list: vi.fn(() => []),
      } as any,
    });
    const svc = new PreviewSlotService(deps);
    const result = await svc.start('proj_1', JOB.gitBranch);
    expect(result.ok).toBe(true);
    await flush();
    expect(deps.copyEnvFiles).not.toHaveBeenCalled();
    expect(svc.getState('proj_1')).toMatchObject({ status: 'ready', port: 3101, jobId: 'job_1' });
  });

  it('still fails with project_not_found when the project itself is missing', async () => {
    const deps = makeDeps({ projectService: { get: vi.fn(() => null) } as any });
    const svc = new PreviewSlotService(deps);
    expect(await svc.start('proj_1', JOB.gitBranch)).toMatchObject({ ok: false, code: 'project_not_found' });
  });

  it('fails with job_not_found / no_worktree appropriately', async () => {
    const svc1 = new PreviewSlotService(makeDeps());
    expect(await svc1.start('proj_1', 'unknown-branch')).toMatchObject({ ok: false, code: 'job_not_found' });
    const svc2 = new PreviewSlotService(makeDeps({ worktreeExists: vi.fn(() => false) } as any));
    expect(await svc2.start('proj_1', JOB.gitBranch)).toMatchObject({ ok: false, code: 'no_worktree' });
  });

  // Regression: Preview mode "Always on" (split), Preview tabs = a web
  // tab on localhost:8000, a MySQL command tab and a dev-server command tab; the
  // PR preview sub-tab left empty. The widget's "Open preview" (a PR preview of
  // the ticket's branch) is refused: split mode reads only the PR preview's own
  // commands, never the Preview tabs.
  it('a split-mode project whose Preview tabs run the stack but whose PR preview has no commands cannot start a PR preview', () => {
    const project = {
      id: 'proj_1', startingFolder: '/app/data/home/acme', previewMode: 'split' as const,
      prPreviewStartCommand: null, prPreviewStartCommands: [],
      tabs: [
        { id: 't-web', type: 'web', name: 'http://localhost:8000', url: 'http://localhost:8000' },
        { id: 't-mysql', type: 'terminal', name: 'MySQL', command: 'docker compose up -d mysql' },
        { id: 't-dev', type: 'terminal', name: 'Dev server', command: 'composer install && npm install && php artisan key:generate && php artisan migrate && composer run dev' },
      ],
    };
    const split = new PreviewSlotService(makeDeps({ projectService: { get: vi.fn(() => project), update: vi.fn(), list: vi.fn(() => []) } as any }));
    expect(split.startability('proj_1', JOB.gitBranch)).toMatchObject({ ok: false, code: 'no_start_command' });
    // The same tabs in slot mode ARE the PR preview's commands.
    const slot = new PreviewSlotService(makeDeps({ projectService: { get: vi.fn(() => ({ ...project, previewMode: 'slot' })), update: vi.fn(), list: vi.fn(() => []) } as any }));
    const ok = slot.startability('proj_1', JOB.gitBranch);
    expect(ok.ok).toBe(true);
    expect(ok.ok && ok.startCommands.map((c) => c.id)).toEqual(['t-mysql', 't-dev']);
  });

  it('startability answers exactly what start would, without launching anything', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    expect(svc.startability('proj_1', JOB.gitBranch)).toMatchObject({ ok: true });
    expect(svc.startability('proj_1', 'unknown-branch')).toMatchObject({ ok: false, code: 'job_not_found' });
    const gone = new PreviewSlotService(makeDeps({ worktreeExists: vi.fn(() => false) } as any));
    expect(gone.startability('proj_1', JOB.gitBranch)).toMatchObject({ ok: false, code: 'no_worktree' });
    expect(svc.getState('proj_1')).toBeNull();
    expect(deps.copyEnvFiles).not.toHaveBeenCalled();
  });

  it('refuses a branch whose job belongs to a different project', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    const result = await svc.start('proj_OTHER', JOB.gitBranch);
    expect(result).toMatchObject({ ok: false, code: 'job_not_found' });
    expect((result as { error: string }).error).toMatch(/different project/);
    expect(deps.copyEnvFiles).not.toHaveBeenCalled();
  });

  it('marks failed (with log tail) when the setup command fails', async () => {
    const deps = makeDeps({ runSetup: vi.fn(async () => ({ ok: false, output: 'ERR_PNPM boom' })) } as any);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ status: 'failed', logTail: 'ERR_PNPM boom' });
    expect(deps.sessions.created).toHaveLength(0);
  });

  it('probe-timeout: marks failed, keeps sessions open, releases port', async () => {
    const deps = makeDeps({ probe: vi.fn(async () => false), maxProbeAttempts: 3 } as any);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    const state = svc.getState('proj_1')!;
    expect(state.status).toBe('failed');
    expect(state.port).toBeNull(); // port released
    expect(state.error).toMatch(/did not start listening/);
    // Sessions kept open — logs remain accessible in the UI
    expect(deps.sessions.closed).toHaveLength(0);
    expect(state.terminalSessionIds).toHaveLength(1);
    // Port allocation IS released
    expect(deps.previewManager.releasePort).toHaveBeenCalledTimes(1);
    // Job preview cleared
    expect(deps.jobService.setPreview).toHaveBeenLastCalledWith('job_1', null, null);
  });

  it('starting a second preview stops the first (sessions closed, port released, preview cleared)', async () => {
    const job2 = { ...JOB, id: 'job_2', gitBranch: 'session/job_2/ticket-cafebabe', gitWorktreePath: '/home/sessions/job_2' };
    const deps = makeDeps();
    (deps.jobService.getByGitBranch as any).mockImplementation((_s: string, b: string) =>
      b === JOB.gitBranch ? { ...JOB } : b === job2.gitBranch ? job2 : null);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    await svc.start('proj_1', job2.gitBranch);
    await flush();
    expect(deps.sessions.closed).toEqual(['terminal-1']);
    expect(deps.previewManager.releasePort).toHaveBeenCalledWith('pr-preview:job_1#1');
    expect(deps.jobService.setPreview).toHaveBeenCalledWith('job_1', null, null);
    expect(svc.getState('proj_1')).toMatchObject({ jobId: 'job_2', status: 'ready' });
  });

  it('start on the already-previewing branch is idempotent (no restart)', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    const result = await svc.start('proj_1', JOB.gitBranch);
    expect(result.ok).toBe(true);
    expect(deps.sessions.created).toHaveLength(1); // not respawned
  });

  it('prefers the project-level prPreviewSetupCommand over the legacy channel setup', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ ...PROJECT, prPreviewSetupCommand: 'pnpm i' })) } as any,
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    // project field wins over the channel's 'pnpm install'
    expect(deps.runSetup).toHaveBeenCalledWith('pnpm i', JOB.gitWorktreePath, expect.any(Function), { jobId: JOB.id });
  });

  it('skips setup when the worktree marker already exists', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ ...PROJECT, prPreviewSetupCommand: 'pnpm i' })) } as any,
      setupAlreadyDone: vi.fn(() => true),
      recordSetupDone: vi.fn(async () => {}),
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(deps.runSetup).not.toHaveBeenCalled();
    expect(deps.recordSetupDone).not.toHaveBeenCalled();
    // still reaches ready
    expect(svc.getState('proj_1')).toMatchObject({ status: 'ready' });
  });

  it('runs setup then records the marker when it is not yet done', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ ...PROJECT, prPreviewSetupCommand: 'pnpm i' })) } as any,
      setupAlreadyDone: vi.fn(() => false),
      recordSetupDone: vi.fn(async () => {}),
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(deps.runSetup).toHaveBeenCalledWith('pnpm i', JOB.gitWorktreePath, expect.any(Function), { jobId: JOB.id });
    expect(deps.recordSetupDone).toHaveBeenCalledWith(JOB.gitWorktreePath);
  });

  it('fails before allocating a port or spawning start when setup fails, and does NOT record the marker', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ ...PROJECT, prPreviewSetupCommand: 'pnpm i' })) } as any,
      setupAlreadyDone: vi.fn(() => false),
      recordSetupDone: vi.fn(async () => {}),
      runSetup: vi.fn(async () => ({ ok: false, output: 'npm ERR! boom' })),
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(deps.previewManager.allocatePortBlock).not.toHaveBeenCalled();
    expect(deps.sessions.created).toHaveLength(0);
    expect(deps.recordSetupDone).not.toHaveBeenCalled();
    expect(svc.getState('proj_1')).toMatchObject({ status: 'failed', error: 'Setup command failed', logTail: 'npm ERR! boom' });
  });

  it('streams setup output into the preview logTail during preparing', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ ...PROJECT, prPreviewSetupCommand: 'pnpm i' })) } as any,
      setupAlreadyDone: vi.fn(() => false),
      runSetup: vi.fn(async (_cmd: string, _cwd: string, onData?: (t: string) => void) => {
        onData?.('Progress: resolved 10 packages');
        return { ok: true, output: 'done' };
      }),
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    const preparing = deps.emitted
      .filter((e) => e.event === 'pr-preview:status' && e.payload.status === 'preparing')
      .map((e) => e.payload.logTail);
    expect(preparing).toContain('Progress: resolved 10 packages');
  });

  it('treats a whitespace-only project setup command as unset and runs no setup (no legacy channel here)', async () => {
    const deps = makeDeps({
      projectService: { get: vi.fn(() => ({ ...PROJECT, prPreviewSetupCommand: '   ' })) } as any,
      channelService: { list: vi.fn(() => []) } as any, // no legacy fallback
      setupAlreadyDone: vi.fn(() => false),
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(deps.runSetup).not.toHaveBeenCalled();
    expect(svc.getState('proj_1')).toMatchObject({ status: 'ready' });
  });

  it('generation-scoped port key: stale allocatePort resolve does not free successor allocation', async () => {
    // Set up a deferred allocatePortBlock so we can control when it resolves.
    let resolveFirstAlloc!: (port: number) => void;
    const firstAllocPromise = new Promise<number>((res) => { resolveFirstAlloc = res; });

    let allocCallCount = 0;
    const deps = makeDeps({
      previewManager: {
        allocatePort: vi.fn(async () => 3101),
        allocatePortBlock: vi.fn(() => {
          allocCallCount++;
          if (allocCallCount === 1) return firstAllocPromise;
          return Promise.resolve(3102); // second generation
        }),
        releasePort: vi.fn(),
      } as any,
    });

    const svc = new PreviewSlotService(deps);

    // Start gen 1 — pipeline is suspended at allocatePort
    void svc.start('proj_1', JOB.gitBranch);
    await flush(); // pipeline reaches allocatePort and awaits

    // Stop gen 1 mid-flight (bumps generation to 2)
    svc.stop('proj_1');
    await flush();

    // Start gen 2 — pipeline proceeds normally (instant allocate)
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    // Gen 2 is ready
    expect(svc.getState('proj_1')).toMatchObject({ status: 'ready' });
    const gen2ReleaseCallsBefore = (deps.previewManager.releasePort as any).mock.calls.length;

    // Now resolve gen 1's stale allocate
    resolveFirstAlloc(3101);
    await flush();

    // releasePort must have been called with gen 1's key (not gen 2's)
    const newCalls = (deps.previewManager.releasePort as any).mock.calls.slice(gen2ReleaseCallsBefore);
    expect(newCalls).toHaveLength(1);
    expect(newCalls[0][0]).toBe('pr-preview:job_1#1');

    // Gen 2's allocation must survive (port still active)
    expect(svc.getState('proj_1')).not.toBeNull();
    // Gen 2's key was never released
    const allReleaseCalls: string[] = (deps.previewManager.releasePort as any).mock.calls.map((c: string[]) => c[0]);
    expect(allReleaseCalls).not.toContain('pr-preview:job_1#2');
  });

  it('writes a sandbox-wrapped dev-server command and provisions the netns', async () => {
    const provisioned: string[] = [];
    const fakeSandbox: NonNullable<PreviewSlotServiceDeps['previewSandbox']> = {
      netnsName: (id: string) => `preview_${id}`,
      wrapCommand: (spec: SandboxSpec, cmd: string) => ({
        exec: 'ip',
        args: ['netns', 'exec', spec.netns, 'bwrap', '--', 'bash', '-lc', `export PORT=${spec.port}; ${cmd}`],
      }),
      provision: async (spec: SandboxSpec) => { provisioned.push(spec.netns); return { proxy: { close: async () => {} } }; },
      teardown: async () => {},
    };
    const deps = makeDeps({ previewSandbox: fakeSandbox });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    // provision was called with the netns for this job
    expect(provisioned).toContain(`preview_${JOB.id}`);

    // The PTY received the sandbox-wrapped command (contains ip netns exec … bwrap …)
    const written = deps.sessions.written.map(([, d]) => d).join('\n');
    expect(written).toContain(`ip`);
    expect(written).toContain(`netns`);
    expect(written).toContain(`exec`);
    expect(written).toContain(`preview_${JOB.id}`);
    expect(written).toContain('bwrap');
    expect(written).toContain('pnpm dev');
  });

  it('sandbox OFF (default): does NOT provision and writes the legacy export PORT + raw command', async () => {
    const provisioned: string[] = [];
    const fakeSandbox = makeFakeSandbox({
      provision: vi.fn(async (spec: SandboxSpec) => { provisioned.push(spec.netns); return { proxy: { close: async () => {} } }; }),
    });
    const deps = makeDeps({ previewSandbox: fakeSandbox, sandboxEnabled: false });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    // No sandbox provisioning when the kill-switch is off.
    expect(provisioned).toHaveLength(0);

    // The PTY received the legacy unsandboxed form: export PORT then the raw command, no bwrap/netns.
    const written = deps.sessions.written.map(([, d]) => d).join('\n');
    expect(written).toContain('export PORT=');
    expect(written).toContain('pnpm dev');
    expect(written).not.toContain('bwrap');
    expect(written).not.toContain('netns');
  });

  it('start({ sandbox: true }) forces the sandbox path even when sandboxEnabled is false', async () => {
    const provisioned: string[] = [];
    const fakeSandbox = makeFakeSandbox({
      provision: vi.fn(async (spec: SandboxSpec) => { provisioned.push(spec.netns); return { proxy: { close: async () => {} } }; }),
    });
    // sandboxEnabled is explicitly false at the deps level (global kill-switch OFF)
    const deps = makeDeps({ previewSandbox: fakeSandbox, sandboxEnabled: false });
    const svc = new PreviewSlotService(deps);

    // The per-call override must flip the branch to sandboxed even though the global is off.
    await svc.start('proj_1', JOB.gitBranch, { sandbox: true });
    await flush();

    // Sandbox was provisioned (proves we entered the sandboxed branch)
    expect(provisioned).toHaveLength(1);
    expect(provisioned[0]).toContain(JOB.id.replace(/[^a-zA-Z0-9_]/g, '_'));

    // The PTY received a sandbox-wrapped command (bwrap/netns), NOT the legacy export PORT form
    const written = deps.sessions.written.map(([, d]) => d).join('\n');
    expect(written).toContain('bwrap');
    expect(written).toContain('netns');
    expect(written).not.toMatch(/^export PORT=/m);
  });

  it('fail-closed: when provision rejects the dev-server command is never written and status is failed', async () => {
    const failingSandbox = makeFakeSandbox({
      provision: vi.fn(async () => { throw new Error('netns creation failed'); }),
    });
    const deps = makeDeps({ previewSandbox: failingSandbox });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    // The dev-server command must never reach the PTY — security guarantee.
    const devServerWrites = deps.sessions.written.filter(([, d]) => d.includes('bwrap') || d.includes('pnpm dev'));
    expect(devServerWrites).toHaveLength(0);

    // Preview ends in failed state, not ready/starting.
    expect(svc.getState('proj_1')).toMatchObject({ status: 'failed' });
    expect(svc.getState('proj_1')?.error).toMatch(/netns creation failed/);
  });

  it('teardown: sandbox.teardown is called when the preview is stopped', async () => {
    const teardownCalls: string[] = [];
    const fakeSandbox: NonNullable<PreviewSlotServiceDeps['previewSandbox']> = {
      netnsName: (id: string) => `preview_${id}`,
      wrapCommand: (_spec: SandboxSpec, cmd: string) => ({ exec: 'bash', args: ['-c', cmd] }),
      provision: async (spec: SandboxSpec) => { return { proxy: { close: async () => {} } }; },
      teardown: async (spec: SandboxSpec) => { teardownCalls.push(spec.jobId); },
    };
    const deps = makeDeps({ previewSandbox: fakeSandbox });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ status: 'ready' });

    svc.stop('proj_1');
    // teardown is async/best-effort; flush microtasks so the promise resolves
    await flush();
    expect(teardownCalls).toContain(JOB.id);
  });
});

describe('teardown paths', () => {
  let deps: ReturnType<typeof makeDeps>;
  let svc: PreviewSlotService;
  beforeEach(async () => {
    deps = makeDeps();
    svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
  });

  it('stop() closes sessions, releases the port, clears job preview, emits stopped', () => {
    svc.stop('proj_1');
    expect(deps.sessions.closed).toEqual(['terminal-1']);
    expect(deps.previewManager.releasePort).toHaveBeenCalledWith('pr-preview:job_1#1');
    expect(deps.jobService.setPreview).toHaveBeenLastCalledWith('job_1', null, null);
    expect(deps.emitted.at(-1)).toMatchObject({ event: 'pr-preview:status', payload: { status: 'stopped' } });
    expect(svc.getState('proj_1')).toBeNull();
  });

  it('stopForBranch only stops a matching branch', () => {
    svc.stopForBranch('proj_1', 'some-other-branch', 'pr_closed');
    expect(svc.getState('proj_1')).not.toBeNull();
    svc.stopForBranch('proj_1', JOB.gitBranch, 'pr_closed');
    expect(svc.getState('proj_1')).toBeNull();
  });

  it('a READY preview is NEVER torn down on a timer — however idle, however old', () => {
    // Waiting-based features (schedulers, backfills) produce no proxy traffic
    // for long stretches; a timer that kills the preview mid-wait is exactly
    // the surprise this system exists to prevent. Days of idle: still up.
    const t0 = 1_000_000;
    svc.checkIdle(t0 + 31 * 60_000);
    expect(svc.getState('proj_1')).not.toBeNull();
    svc.checkIdle(t0 + 5 * 60 * 60_000); // 5 hours — past the old 4h ceiling
    expect(svc.getState('proj_1')).not.toBeNull();
    svc.checkIdle(t0 + 7 * 24 * 60 * 60_000); // a week
    expect(svc.getState('proj_1')).not.toBeNull();
  });

  it('touchPort updates lastActivityAt for the matching port only', () => {
    const before = svc.getState('proj_1')!.lastActivityAt;
    deps.clock.t = 1_000_000 + 5 * 60_000;
    svc.touchPort(9999); // unrelated port — no effect
    expect(svc.getState('proj_1')!.lastActivityAt).toBe(before);
    svc.touchPort(3101);
    expect(svc.getState('proj_1')!.lastActivityAt).toBe(deps.clock.t);
  });

  it('checkIdle reaps a failed preview after the idle timeout', async () => {
    // Set up a fresh service where probe fails (keepSessions path)
    const failDeps = makeDeps({ probe: vi.fn(async () => false), maxProbeAttempts: 1 } as any);
    const failSvc = new PreviewSlotService(failDeps);
    await failSvc.start('proj_1', JOB.gitBranch);
    await flush();

    // Should be failed with sessions kept
    const state = failSvc.getState('proj_1')!;
    expect(state.status).toBe('failed');
    expect(state.terminalSessionIds).toHaveLength(1);

    // Before idle timeout elapses — should NOT reap
    failSvc.checkIdle(failDeps.clock.t + PR_PREVIEW_IDLE_MS - 1);
    expect(failSvc.getState('proj_1')).not.toBeNull();

    // After idle timeout — should reap (close sessions, set state null)
    failSvc.checkIdle(failDeps.clock.t + PR_PREVIEW_IDLE_MS + 1);
    expect(failSvc.getState('proj_1')).toBeNull();
    // Sessions now closed by reap
    expect(failDeps.sessions.closed).toHaveLength(1);
  });
});

describe('no lifetime ceiling', () => {
  it('recent-activity or not, a ready preview survives any age', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ status: 'ready' });

    const t0 = deps.clock.t;
    // Zero traffic since start, checked far past the old 4h TTL: still up.
    svc.checkIdle(t0 + 100 * 60 * 60_000);
    expect(svc.getState('proj_1')).not.toBeNull();
    expect(deps.sessions.closed).toHaveLength(0);
  });

  it('failed-preview cleanup is logged as cleanup, never as an eviction of live work', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const failDeps = makeDeps({ probe: vi.fn(async () => false), maxProbeAttempts: 1 } as any);
      const failSvc = new PreviewSlotService(failDeps);
      await failSvc.start('proj_1', JOB.gitBranch);
      await flush();
      expect(failSvc.getState('proj_1')!.status).toBe('failed');
      failSvc.checkIdle(failDeps.clock.t + PR_PREVIEW_IDLE_MS + 1);
      expect(failSvc.getState('proj_1')).toBeNull();
      const logs = logSpy.mock.calls.map((c) => String(c[0]));
      expect(logs.some((m) => m.includes('failed preview idle') && m.includes('cleaning up'))).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('concurrency cap', () => {
  it('PREVIEW_CONCURRENCY_CAP is exported and equals 1 (single-preview pool, LRU at cap=1)', () => {
    // The service enforces cap=1 via start-swap: starting a new preview calls
    // stopInternal() on the current one (LRU eviction), then provisions the new one.
    // PREVIEW_CONCURRENCY_CAP documents this and is the hook for a future N>1 pool.
    expect(PREVIEW_CONCURRENCY_CAP).toBe(1);
  });

  it('start-swap (LRU eviction at cap=1) tears down the old sandbox before provisioning the new one', async () => {
    const teardownOrder: string[] = [];
    const provisionOrder: string[] = [];

    const fakeSandbox: NonNullable<PreviewSlotServiceDeps['previewSandbox']> = {
      netnsName: (id: string) => `preview_${id}`,
      wrapCommand: (_spec: SandboxSpec, cmd: string) => ({ exec: 'bash', args: ['-c', cmd] }),
      provision: vi.fn(async (spec: SandboxSpec) => {
        provisionOrder.push(spec.jobId);
        return { proxy: { close: async () => {} } };
      }),
      teardown: vi.fn(async (spec: SandboxSpec) => {
        teardownOrder.push(spec.jobId);
      }),
    };

    const job2 = { ...JOB, id: 'job_2', gitBranch: 'session/job_2/ticket-cafebabe', gitWorktreePath: '/home/sessions/job_2' };
    const deps = makeDeps({ previewSandbox: fakeSandbox });
    (deps.jobService.getByGitBranch as any).mockImplementation((_s: string, b: string) =>
      b === JOB.gitBranch ? { ...JOB } : b === job2.gitBranch ? job2 : null);

    const svc = new PreviewSlotService(deps);

    // Start first preview — provisions job_1's sandbox
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ jobId: 'job_1', status: 'ready' });
    expect(provisionOrder).toEqual(['job_1']);
    expect(teardownOrder).toEqual([]);

    // Start second preview — stopInternal() tears down job_1, then provisions job_2
    await svc.start('proj_1', job2.gitBranch);
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ jobId: 'job_2', status: 'ready' });
    // job_1 must be torn down (sandbox.teardown called)
    expect(teardownOrder).toContain('job_1');
    // job_2 must be provisioned
    expect(provisionOrder).toContain('job_2');
    // job_1 sessions were closed
    expect(deps.sessions.closed).toContain('terminal-1');
  });
});

/**
 * Slot visibility: the workspace runs exactly one PR preview, and it is
 * team-shared — so a teardown needs to say WHY it happened. Without a reason on
 * the terminal payload a branch displaced by a teammate is indistinguishable
 * from one you stopped yourself, and the UI cannot explain the disappearance.
 */
describe('slot visibility — stop reasons', () => {
  it('reports stoppedReason "manual" when stop() is called', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    deps.emitted.length = 0;

    svc.stop('proj_1');

    const last = deps.emitted.at(-1)!;
    expect(last.event).toBe('pr-preview:status');
    expect(last.payload.status).toBe('stopped');
    expect(last.payload.stoppedReason).toBe('manual');
    expect(last.payload.replacedByBranch ?? null).toBeNull();
  });

  it('reports stoppedReason "idle" when a FAILED preview is cleaned up (ready previews are never timed out)', async () => {
    const failDeps = makeDeps({ probe: vi.fn(async () => false), maxProbeAttempts: 1 } as any);
    const failSvc = new PreviewSlotService(failDeps);
    await failSvc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(failSvc.getState('proj_1')?.status).toBe('failed');
    failDeps.emitted.length = 0;
    failSvc.checkIdle(failDeps.clock.t + PR_PREVIEW_IDLE_MS + 1);
    expect(failDeps.emitted.at(-1)!.payload.stoppedReason).toBe('idle');
  });

  it('reports the caller-supplied reason for stopForBranch / stopForJob', async () => {
    const d1 = makeDeps();
    const s1 = new PreviewSlotService(d1);
    await s1.start('proj_1', JOB.gitBranch);
    await flush();
    d1.emitted.length = 0;
    s1.stopForBranch('proj_1', JOB.gitBranch, 'pr_closed');
    expect(d1.emitted.at(-1)!.payload.stoppedReason).toBe('pr_closed');

    const d2 = makeDeps();
    const s2 = new PreviewSlotService(d2);
    await s2.start('proj_1', JOB.gitBranch);
    await flush();
    d2.emitted.length = 0;
    s2.stopForJob(JOB.id, 'worktree_deleted');
    expect(d2.emitted.at(-1)!.payload.stoppedReason).toBe('worktree_deleted');
  });
});

describe('slot visibility — swap announces the displacement', () => {
  it('emits stopped(replaced, replacedByBranch) for the old branch BEFORE preparing for the new one', async () => {
    const OTHER = { ...JOB, id: 'job_2', gitBranch: 'session/job_2/ticket-cafe', gitWorktreePath: '/home/sessions/job_2' };
    const deps = makeDeps({
      jobService: {
        getByGitBranch: vi.fn((_s: string, b: string) =>
          b === JOB.gitBranch ? { ...JOB } : b === OTHER.gitBranch ? { ...OTHER } : null),
        setPreview: vi.fn(),
      } as any,
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    deps.emitted.length = 0;

    await svc.start('proj_1', OTHER.gitBranch);

    const stopped = deps.emitted.find((e) => e.payload.status === 'stopped')!;
    const preparing = deps.emitted.find((e) => e.payload.status === 'preparing')!;
    expect(stopped).toBeTruthy();
    expect(stopped.payload.branch).toBe(JOB.gitBranch);
    expect(stopped.payload.stoppedReason).toBe('replaced');
    expect(stopped.payload.replacedByBranch).toBe(OTHER.gitBranch);
    expect(preparing.payload.branch).toBe(OTHER.gitBranch);
    // Order matters: the client must see the displacement before the takeover.
    expect(deps.emitted.indexOf(stopped)).toBeLessThan(deps.emitted.indexOf(preparing));
  });

  it('reports "restarted", not "replaced", when the SAME branch retries a failed preview', async () => {
    // The idempotent early-return in start() covers every non-failed status, so
    // a same-branch call can only be a retry. Reporting it as a displacement
    // would render in the UI as "replaced by <itself>".
    const deps = makeDeps({ probe: vi.fn(async () => false), maxProbeAttempts: 1, probeIntervalMs: 0 });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')?.status).toBe('failed');
    deps.emitted.length = 0;

    await svc.start('proj_1', JOB.gitBranch);

    const stopped = deps.emitted.find((e) => e.payload.status === 'stopped')!;
    expect(stopped).toBeTruthy();
    expect(stopped.payload.stoppedReason).toBe('restarted');
    expect(stopped.payload.replacedByBranch ?? null).toBeNull();
  });
});

describe('previewForPort', () => {
  it('returns the branch, jobId and projectId occupying the port', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')?.port).toBe(3101);

    expect(svc.previewForPort(3101)).toEqual({
      kind: 'worktree', jobId: JOB.id, branch: JOB.gitBranch, projectId: 'proj_1',
    });
    expect(svc.previewForPort(9999)).toBeNull();
    // jobIdForPort keeps its existing contract (wired into verifyPreviewToken).
    expect(svc.jobIdForPort(3101)).toBe(JOB.id);
    expect(svc.jobIdForPort(9999)).toBeNull();
  });

  it('returns null once the preview is stopped', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')?.port).toBe(3101);
    svc.stop('proj_1');
    expect(svc.previewForPort(3101)).toBeNull();
  });
});

describe('slot visibility — the slot is workspace-wide, keyed on (projectId, branch)', () => {
  // Branch names are not unique across the projects sharing a workspace —
  // `main` is the obvious case. Every slot decision must key on both.
  const SAME_NAME = 'main';
  const JOB_A = { ...JOB, id: 'job_a', projectId: 'proj_a', gitBranch: SAME_NAME, gitWorktreePath: '/home/sessions/job_a' };

  function depsForProjectA() {
    return makeDeps({
      jobService: {
        getByGitBranch: vi.fn((_s: string, b: string) => (b === SAME_NAME ? { ...JOB_A } : null)),
        setPreview: vi.fn(),
      } as any,
    });
  }

  it('does not answer another project\'s start with the running preview of a same-named branch', async () => {
    const deps = depsForProjectA();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', SAME_NAME);
    await flush();
    expect(svc.getState('proj_a')?.projectId).toBe('proj_a');

    // proj_b asking for its own `main` must NOT be handed proj_a's preview.
    // The job lookup is project-guarded, so this reports job_not_found rather
    // than silently returning the wrong project's live state.
    const result = await svc.start('proj_b', SAME_NAME);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('job_not_found');
  });

  it('stopForBranch ignores a same-named branch in another project', async () => {
    const deps = depsForProjectA();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', SAME_NAME);
    await flush();

    svc.stopForBranch('proj_b', SAME_NAME, 'pr_closed');
    expect(svc.getState('proj_a')).not.toBeNull();

    svc.stopForBranch('proj_a', SAME_NAME, 'pr_closed');
    expect(svc.getState('proj_a')).toBeNull();
  });

  it('names the successor\'s project on a cross-project swap', async () => {
    const JOB_B = { ...JOB, id: 'job_b', projectId: 'proj_b', gitBranch: SAME_NAME, gitWorktreePath: '/home/sessions/job_b' };
    const deps = makeDeps({
      jobService: {
        getByGitBranch: vi.fn((_s: string, _b: string) => ({ ...JOB_A })),
        setPreview: vi.fn(),
      } as any,
    });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', SAME_NAME);
    await flush();

    // Now proj_b's identically-named branch takes the slot.
    (deps.jobService.getByGitBranch as any).mockImplementation(() => ({ ...JOB_B }));
    deps.emitted.length = 0;
    await svc.start('proj_b', SAME_NAME);

    const stopped = deps.emitted.find((e) => e.payload.status === 'stopped')!;
    expect(stopped.payload.stoppedReason).toBe('replaced');
    expect(stopped.payload.replacedByBranch).toBe(SAME_NAME);
    // Without the project the client cannot tell WHICH `main` took the slot.
    expect(stopped.payload.replacedByProjectId).toBe('proj_b');
  });
});

/**
 * Isolation from the normal "Preview" tab.
 *
 * The Preview tab and a worktree/PR preview are two separate systems that
 * happen to share the word "preview": the tab's processes are spawned by
 * `/__preview/start-channel` as `source: 'preview-gateway'` PTYs owned by the
 * PREVIEW CHANNEL, running in the main checkout on whatever port the command
 * itself binds. A PR preview spawns `source: 'pr-preview'` PTYs owned by the
 * JOB's channel, in the worktree, on a PreviewManager-allocated $PORT.
 *
 * Nothing in the PR-preview lifecycle may reach across that line. Previewing a
 * worktree task must not take down the dev server the user has running on the
 * main checkout — the only thing a start is allowed to evict is the previous
 * PR preview (cap = 1).
 */
describe('isolation from the normal Preview tab', () => {
  /** Sessions the Preview tab already has running when a PR preview starts. */
  const GATEWAY_SESSIONS = ['terminal-gateway-1', 'terminal-gateway-2'];

  it('start → swap → stop never closes a preview-gateway session', async () => {
    const job2 = { ...JOB, id: 'job_2', gitBranch: 'session/job_2/ticket-cafebabe', gitWorktreePath: '/home/sessions/job_2' };
    const deps = makeDeps();
    (deps.jobService.getByGitBranch as any).mockImplementation((_s: string, b: string) =>
      b === JOB.gitBranch ? { ...JOB } : b === job2.gitBranch ? job2 : null);
    const svc = new PreviewSlotService(deps);

    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    // Swap: evicts the FIRST PR PREVIEW, and nothing else.
    await svc.start('proj_1', job2.gitBranch);
    await flush();
    svc.stop('proj_1');

    // Every close targeted a session this service itself created.
    const ownIds = new Set(deps.sessions.created.map((_c, i) => `terminal-${i + 1}`));
    for (const closed of deps.sessions.closed) expect(ownIds.has(closed)).toBe(true);
    for (const gateway of GATEWAY_SESSIONS) expect(deps.sessions.closed).not.toContain(gateway);
  });

  it('spawns its own PTYs on the job channel — it never reuses the preview channel\'s', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    // Owned by the job's channel, tagged 'pr-preview', cwd = the worktree.
    for (const created of deps.sessions.created) {
      expect(created.agentId).toBe(JOB.channelId);
      expect(created.source).toBe('pr-preview');
      expect(created.cwd).toBe(JOB.gitWorktreePath);
    }
    // The preview channel is read only for setup/env-copy tuning — never
    // spawned into, and never enumerated for sessions to kill.
    expect(deps.sessions.created.some((c) => c.agentId === PREVIEW_CHANNEL.id)).toBe(false);
  });

  it('runs on an allocated $PORT, never on the port the Preview tab holds', async () => {
    // PreviewManager skips externally-bound ports, so the port handed to a PR
    // preview is by construction one the Preview tab's dev server is not on.
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    expect(deps.previewManager.allocatePortBlock).toHaveBeenCalledWith('pr-preview:job_1#1', 1);
    // The port is published on the JOB, not on any preview channel.
    expect(deps.jobService.setPreview).toHaveBeenCalledWith('job_1', 'http://localhost:3101', 3101);
  });
});

describe('stopIfCurrent', () => {
  it('refuses to stop a slot that someone else has taken', async () => {
    const deps = makeDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    // Wrong branch, and wrong project on the right branch: both no-op.
    expect(svc.stopIfCurrent('proj_1', 'some-other-branch')).toBe(false);
    expect(svc.stopIfCurrent('proj_other', JOB.gitBranch)).toBe(false);
    expect(svc.getState('proj_1')).not.toBeNull();

    expect(svc.stopIfCurrent('proj_1', JOB.gitBranch)).toBe(true);
    expect(svc.getState('proj_1')).toBeNull();
  });

  it('returns false when the slot is already free', () => {
    const svc = new PreviewSlotService(makeDeps());
    expect(svc.stopIfCurrent('proj_1', JOB.gitBranch)).toBe(false);
  });
});

/**
 * Slots are keyed by project. Required before the main checkout can be an
 * occupant: with one workspace-wide slot and main as the default occupant, two
 * projects livelock — A's restore evicts B's main, whose restore evicts A's.
 *
 * Simultaneous WORKTREE previews are a separate matter — those are capped at
 * one workspace-wide (see 'workspace-wide worktree cap' below), so these tests
 * assert the addressing, not coexistence.
 */
describe('per-project slots', () => {
  const JOB_A = { ...JOB, id: 'job_a', projectId: 'proj_a', channelId: 'chan_a',
                  gitBranch: 'feat-a', gitWorktreePath: '/home/sessions/job_a' };

  function projDeps() {
    const deps = makeDeps();
    (deps.jobService.getByGitBranch as any).mockImplementation((_s: string, b: string) =>
      b === 'feat-a' ? { ...JOB_A } : null);
    (deps.projectService.get as any).mockImplementation((id: string) => ({ ...PROJECT, id }));
    return deps;
  }

  it('getState is addressed by project — another project sees an empty slot', async () => {
    const deps = projDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', 'feat-a');
    await flush();

    expect(svc.getState('proj_a')).toMatchObject({ jobId: 'job_a', status: 'ready' });
    expect(svc.getState('proj_b')).toBeNull();
  });

  it('getAllStates reports every occupied slot', async () => {
    const deps = projDeps();
    const svc = new PreviewSlotService(deps);
    expect(svc.getAllStates()).toEqual([]);
    await svc.start('proj_a', 'feat-a');
    await flush();
    expect(svc.getAllStates().map((s) => s.projectId)).toEqual(['proj_a']);
  });

  it('stopIfCurrent refuses a project that does not hold the branch', async () => {
    const deps = projDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', 'feat-a');
    await flush();

    expect(svc.stopIfCurrent('proj_b', 'feat-a')).toBe(false);
    expect(svc.getState('proj_a')).not.toBeNull();
    expect(svc.stopIfCurrent('proj_a', 'feat-a')).toBe(true);
    expect(svc.getState('proj_a')).toBeNull();
  });

  it('touchPort refreshes only the slot that owns the port', async () => {
    const deps = projDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', 'feat-a');
    await flush();
    const port = svc.getState('proj_a')!.port!;
    const before = svc.getState('proj_a')!.lastActivityAt;

    deps.clock.t += PR_PREVIEW_IDLE_MS - 1;
    svc.touchPort(port + 999);            // some other port — must not refresh
    expect(svc.getState('proj_a')!.lastActivityAt).toBe(before);
    svc.touchPort(port);
    expect(svc.getState('proj_a')!.lastActivityAt).toBe(deps.clock.t);
  });

  it('checkIdle walks every slot — cleaning FAILED ones, never live ones', async () => {
    // A ready preview survives any amount of quiet (there is no idle
    // teardown for live previews any more)…
    const deps = projDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', 'feat-a');
    await flush();
    deps.clock.t += PR_PREVIEW_IDLE_MS * 10;
    svc.checkIdle();
    expect(svc.getState('proj_a')).not.toBeNull();

    // …while a FAILED one in another project's slot is cleaned on the same walk.
    const failDeps = projDeps();
    (failDeps.probe as any) = vi.fn(async () => false);
    const failSvc = new PreviewSlotService({ ...failDeps, probe: vi.fn(async () => false), maxProbeAttempts: 1 } as any);
    await failSvc.start('proj_a', 'feat-a');
    await flush();
    expect(failSvc.getState('proj_a')!.status).toBe('failed');
    failSvc.checkIdle(failDeps.clock.t + PR_PREVIEW_IDLE_MS + 1);
    expect(failSvc.getState('proj_a')).toBeNull();
  });
});

/**
 * Slots are per-project, but a worktree preview is a second copy of the app's
 * process stack — so worktree occupancy is capped at one across the workspace.
 */
describe('workspace-wide worktree cap', () => {
  const JOB_A = { ...JOB, id: 'job_a', projectId: 'proj_a', channelId: 'chan_a',
                  gitBranch: 'feat-a', gitWorktreePath: '/home/sessions/job_a' };
  const JOB_B = { ...JOB, id: 'job_b', projectId: 'proj_b', channelId: 'chan_b',
                  gitBranch: 'feat-b', gitWorktreePath: '/home/sessions/job_b' };

  function capDeps() {
    const deps = makeDeps();
    (deps.jobService.getByGitBranch as any).mockImplementation((_s: string, b: string) =>
      b === 'feat-a' ? { ...JOB_A } : b === 'feat-b' ? { ...JOB_B } : null);
    (deps.projectService.get as any).mockImplementation((id: string) => ({ ...PROJECT, id }));
    let next = 3100;
    (deps.previewManager.allocatePortBlock as any).mockImplementation(async () => (next += 2));
    return deps;
  }

  it('a worktree preview in one project evicts another project’s', async () => {
    const deps = capDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', 'feat-a');
    await flush();
    await svc.start('proj_b', 'feat-b');
    await flush();

    expect(svc.getState('proj_b')).toMatchObject({ branch: 'feat-b', status: 'ready' });
    expect(svc.getState('proj_a')).toBeNull();
  });

  it('names the evicting branch AND project on the displaced payload', async () => {
    const deps = capDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', 'feat-a');
    await flush();
    deps.emitted.length = 0;
    await svc.start('proj_b', 'feat-b');
    await flush();

    const stopped = deps.emitted.find((e) => e.payload.status === 'stopped')!;
    expect(stopped.payload.projectId).toBe('proj_a');
    expect(stopped.payload.stoppedReason).toBe('replaced');
    expect(stopped.payload.replacedByBranch).toBe('feat-b');
    // Without the project the client cannot tell WHICH project took the slot.
    expect(stopped.payload.replacedByProjectId).toBe('proj_b');
  });

  it('releases the evicted project’s port and closes its sessions', async () => {
    const deps = capDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_a', 'feat-a');
    await flush();
    expect(deps.sessions.closed).toEqual([]);
    await svc.start('proj_b', 'feat-b');
    await flush();

    expect(deps.sessions.closed).toContain('terminal-1');
    expect(deps.previewManager.releasePort).toHaveBeenCalledWith('pr-preview:job_a#1');
  });
});

const SLOT_PROJECT = {
  ...PROJECT,
  previewMode: 'slot' as const,
  previewBasePort: 3000,
  startingFolder: '/app/data/home/myproj',
  tabs: [
    { id: 'tab_fe', type: 'terminal' as const, name: 'Frontend', command: 'next dev --port $PORT' },
    { id: 'tab_be', type: 'terminal' as const, name: 'Backend', command: 'PORT=$((PORT+1)) npm run dev' },
    { id: 'folder', type: 'folder' as const },
  ],
};

function slotDeps(projectOverrides: Record<string, unknown> = {}) {
  const deps = makeDeps();
  (deps.projectService.get as any).mockImplementation((id: string) => ({ ...SLOT_PROJECT, id, ...projectOverrides }));
  (deps.previewManager as any).reservePortBlock = vi.fn(async (_k: string, base: number) => base);
  return deps;
}

/**
 * The main checkout as a slot occupant: the project's terminal tabs, run in
 * startingFolder, on the pinned block.
 */
describe('main occupant', () => {
  it('runs the project tab commands in the main checkout on the pinned block', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    const res = await svc.startMain('proj_1');
    expect(res.ok).toBe(true);
    await flush();

    expect(deps.previewManager.reservePortBlock).toHaveBeenCalledWith(
      'slot:proj_1#1', 3000, 2, expect.objectContaining({ waitForFreeMs: expect.any(Number) }));
    expect(deps.sessions.created).toHaveLength(2);
    for (const s of deps.sessions.created) {
      expect(s.cwd).toBe('/app/data/home/myproj');
      expect(s.jobId).toBeUndefined();
    }
    expect(deps.sessions.created[0].commandId).toBe('pr-preview:tab_fe');
    expect(svc.getState('proj_1')).toMatchObject({
      occupantKind: 'main', status: 'ready', port: 3000, jobId: null, branch: null,
    });
  });

  it('does not run the worktree env-copy or setup steps for a main occupant', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    expect(deps.runSetup).not.toHaveBeenCalled();
    expect(deps.copyEnvFiles).not.toHaveBeenCalled();
  });

  it('never writes job preview fields for a main occupant (it has no job)', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    expect(deps.jobService.setPreview).not.toHaveBeenCalled();
  });

  it('previewForPort reports a main occupant and jobIdForPort is null', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    expect(svc.previewForPort(3000)).toMatchObject({ kind: 'main', projectId: 'proj_1' });
    expect(svc.jobIdForPort(3000)).toBeNull();
  });

  it('fails with no_start_command when the project has no terminal tabs', async () => {
    const deps = slotDeps({ tabs: [{ id: 'folder', type: 'folder' }] });
    const svc = new PreviewSlotService(deps);
    const res = await svc.startMain('proj_1');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('no_start_command');
  });

  it('is idempotent — starting main twice does not respawn', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    await svc.startMain('proj_1');
    await flush();
    expect(deps.sessions.created).toHaveLength(2); // the two tabs, not four
  });

  it('surfaces a pinned-port conflict as a failed preview rather than moving the port', async () => {
    const deps = slotDeps();
    (deps.previewManager as any).reservePortBlock = vi.fn(async () => {
      throw new Error('[PreviewManager] Port 3000 is in use by another process');
    });
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ status: 'failed' });
    expect(svc.getState('proj_1')!.error).toContain('3000');
  });
});

/**
 * The main occupant is a project's resting state, not a lease. Reaping it would
 * take a shared — sometimes public — preview URL dark on a timer nobody was
 * watching, which is the failure slot mode exists to prevent.
 */
describe('main occupant is the resting state, not a lease', () => {
  it('survives the idle timeout', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    deps.clock.t += PR_PREVIEW_IDLE_MS * 10;
    svc.checkIdle();
    expect(svc.getState('proj_1')).toMatchObject({ occupantKind: 'main', status: 'ready' });
  });

  it('survives any age — there is no lifetime ceiling', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    deps.clock.t += 12 * 60 * 60_000;
    svc.checkIdle();
    expect(svc.getState('proj_1')).toMatchObject({ occupantKind: 'main', status: 'ready' });
  });

  it('a READY worktree occupant also survives the same clock — only FAILED ones are cleaned', async () => {
    const deps = slotDeps();
    (deps.previewManager.allocatePortBlock as any).mockResolvedValue(3100);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    deps.clock.t += PR_PREVIEW_IDLE_MS + 1;
    svc.checkIdle();
    await flush();
    expect(svc.getState('proj_1')?.occupantKind).toBe('worktree');
    expect(svc.getState('proj_1')?.status).toBe('ready');
  });
});

/**
 * Whenever a worktree occupant leaves for ANY reason, the main checkout comes
 * back — unless a human explicitly stopped main itself.
 */
describe('auto-restore', () => {
  const ENDINGS: Array<'manual' | 'idle' | 'ttl' | 'pr_closed' | 'worktree_deleted'> =
    ['manual', 'idle', 'ttl', 'pr_closed', 'worktree_deleted'];

  it.each(ENDINGS)('restores main after a worktree preview ends (%s)', async (reason) => {
    const deps = slotDeps();
    (deps.previewManager.allocatePortBlock as any).mockResolvedValue(3100);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ occupantKind: 'worktree' });

    svc.stop('proj_1', reason);
    await flush();

    expect(svc.getState('proj_1')).toMatchObject({ occupantKind: 'main', status: 'ready' });
  });

  it('restores main after a failed worktree start', async () => {
    const deps = slotDeps();
    (deps.previewManager.allocatePortBlock as any).mockResolvedValue(3100);
    (deps.runSetup as any).mockResolvedValue({ ok: false, output: 'boom' });
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ occupantKind: 'main' });
  });

  it('does NOT restore main when a human stopped main itself', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();

    svc.stopMain('proj_1');
    expect(deps.projectService.update).toHaveBeenCalledWith('proj_1', { previewMainDisabled: true });
    // The persisted flag is what the restore path reads.
    (deps.projectService.get as any).mockImplementation((id: string) =>
      ({ ...SLOT_PROJECT, id, previewMainDisabled: true }));

    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    svc.stop('proj_1', 'idle');
    await flush();

    expect(svc.getState('proj_1')).toBeNull();
  });

  it('startMain clears previewMainDisabled', async () => {
    const deps = slotDeps({ previewMainDisabled: true });
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    expect(deps.projectService.update).toHaveBeenCalledWith('proj_1', { previewMainDisabled: false });
  });

  it('does not restore main in split mode', async () => {
    const deps = makeDeps(); // PROJECT has no previewMode ⇒ split
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    svc.stop('proj_1', 'idle');
    await flush();
    expect(svc.getState('proj_1')).toBeNull();
  });

  it('an evicted cross-project worktree falls back to its own main', async () => {
    const deps = slotDeps();
    (deps.jobService.getByGitBranch as any).mockImplementation((_s: string, b: string) =>
      b === 'feat-a'
        ? { ...JOB, id: 'job_a', projectId: 'proj_a', channelId: 'chan_a', gitBranch: 'feat-a', gitWorktreePath: '/wt/a' }
        : b === 'feat-b'
        ? { ...JOB, id: 'job_b', projectId: 'proj_b', channelId: 'chan_b', gitBranch: 'feat-b', gitWorktreePath: '/wt/b' }
        : null);
    let next = 3100;
    (deps.previewManager.allocatePortBlock as any).mockImplementation(async () => (next += 2));
    (deps.previewManager as any).reservePortBlock = vi.fn(async (_k: string, base: number) => base + (next += 2) - next);
    const svc = new PreviewSlotService(deps);

    await svc.start('proj_a', 'feat-a');
    await flush();
    await svc.start('proj_b', 'feat-b');
    await flush();

    expect(svc.getState('proj_b')).toMatchObject({ occupantKind: 'worktree' });
    expect(svc.getState('proj_a')).toMatchObject({ occupantKind: 'main' });
  });
});

/**
 * Regression: a workspace can list `pg_ctlcluster 15 main start` and
 * `clickhouse-server` alongside its dev servers. If a slot could name them,
 * previewing a branch would close the project's database sessions — and the
 * 30-minute idle reaper would close them again later.
 */
describe('shared services are never owned by a slot', () => {
  it('no slot transition ever closes a preview-service session', async () => {
    const deps = slotDeps();
    (deps.previewManager.allocatePortBlock as any).mockResolvedValue(3100);
    const svc = new PreviewSlotService(deps);

    // Session ids a running Postgres/ClickHouse would hold.
    const SERVICE_SESSIONS = ['svc-term-1', 'svc-term-2'];

    await svc.startMain('proj_1');
    await flush();
    await svc.start('proj_1', JOB.gitBranch);   // takeover
    await flush();
    svc.stop('proj_1', 'manual');               // stop → restore to main
    await flush();
    svc.stop('proj_1', 'manual');               // stop main path too
    await flush();

    for (const id of SERVICE_SESSIONS) expect(deps.sessions.closed).not.toContain(id);
  });

  it('never addresses the service channel at all', async () => {
    // Stronger than "does not close them": the slot cannot name them. Every
    // session it creates belongs to the job channel or preview-slot:<project>.
    const deps = slotDeps();
    (deps.previewManager.allocatePortBlock as any).mockResolvedValue(3100);
    const svc = new PreviewSlotService(deps);

    await svc.startMain('proj_1');
    await flush();
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    expect(deps.sessions.created.length).toBeGreaterThan(0);
    for (const c of deps.sessions.created) {
      expect(c.agentId).not.toBe('preview-services:proj_1');
      expect(String(c.agentId)).not.toContain('preview-services');
    }
  });
});

describe('mode gating', () => {
  it('slot mode runs the project tabs in a worktree, not prPreviewStartCommands', async () => {
    const deps = slotDeps({ prPreviewStartCommands: [{ id: 'x', command: 'SHOULD-NOT-RUN' }] });
    (deps.previewManager.allocatePortBlock as any).mockResolvedValue(3100);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    const all = deps.sessions.written.map(([, d]) => d).join('\n');
    expect(all).toContain('next dev --port $PORT');
    expect(all).not.toContain('SHOULD-NOT-RUN');
  });

  it('split mode still runs prPreviewStartCommands, not the tabs', async () => {
    const deps = makeDeps();
    (deps.projectService.get as any).mockImplementation(() => ({
      ...PROJECT,
      tabs: [{ id: 'tab_x', type: 'terminal', command: 'SHOULD-NOT-RUN' }],
    }));
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    const all = deps.sessions.written.map(([, d]) => d).join('\n');
    expect(all).toContain('pnpm dev');
    expect(all).not.toContain('SHOULD-NOT-RUN');
  });

  it('slot mode pins the worktree occupant to the same base port as main', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(deps.previewManager.reservePortBlock).toHaveBeenCalledWith(
      expect.stringContaining('pr-preview:job_1'), 3000, 2,
      expect.objectContaining({ waitForFreeMs: expect.any(Number) }));
    expect(deps.previewManager.allocatePortBlock).not.toHaveBeenCalled();
  });
});

describe('restoreAllMains', () => {
  it('starts main for slot-mode projects only', async () => {
    const deps = slotDeps();
    (deps.projectService.list as any).mockReturnValue([
      { id: 'proj_a', previewMode: 'slot' },
      { id: 'proj_b', previewMode: 'split' },
    ]);
    (deps.projectService.get as any).mockImplementation((id: string) =>
      ({ ...SLOT_PROJECT, id, previewMode: id === 'proj_a' ? 'slot' : 'split' }));
    const svc = new PreviewSlotService(deps);
    svc.restoreAllMains();
    await flush();

    expect(svc.getState('proj_a')).toMatchObject({ occupantKind: 'main' });
    expect(svc.getState('proj_b')).toBeNull();
  });

  it('skips a project whose main is disabled', async () => {
    const deps = slotDeps({ previewMainDisabled: true });
    (deps.projectService.list as any).mockReturnValue([
      { id: 'proj_a', previewMode: 'slot', previewMainDisabled: true },
    ]);
    const svc = new PreviewSlotService(deps);
    svc.restoreAllMains();
    await flush();
    expect(svc.getState('proj_a')).toBeNull();
  });
});

/**
 * Regressions from an adversarial review. Each of these shipped
 * green under the original tests because those fake away the thing that breaks:
 * instant session death, and the keepSessions + public-tab combination.
 */
describe('review regressions', () => {
  it('waits for the outgoing occupant to release the pinned port on takeover', async () => {
    // close() only SIGHUPs the PTY; the reaper escalates over ~2s. Reserving
    // the pinned block microseconds later would always lose the race, so every
    // takeover and restore would fail with "port in use".
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();

    (deps.previewManager.reservePortBlock as any).mockClear();
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    const call = (deps.previewManager.reservePortBlock as any).mock.calls.at(-1);
    expect(call?.[3]).toMatchObject({ waitForFreeMs: expect.any(Number) });
    expect(call![3].waitForFreeMs).toBeGreaterThanOrEqual(5_000);
  });

  it('closes a failed worktree occupant’s sessions on a pinned port', async () => {
    // keepSessions is a split-mode affordance. On a pinned port those surviving
    // processes both re-expose the URL (port is nulled, so the slot no longer
    // claims it) and block the restore's reservation of the same port.
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    (deps.probe as any).mockResolvedValue(false);
    const svc2 = new PreviewSlotService({ ...deps, maxProbeAttempts: 1 } as any);
    await svc2.start('proj_1', JOB.gitBranch);
    await flush();

    expect(deps.sessions.closed.length).toBeGreaterThan(0);
    void svc;
  });

  it('keeps sessions on a probe timeout in SPLIT mode (unchanged behavior)', async () => {
    const deps = makeDeps({ probe: vi.fn(async () => false), maxProbeAttempts: 1 } as any);
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    expect(svc.getState('proj_1')).toMatchObject({ status: 'failed' });
    expect(svc.getState('proj_1')!.terminalSessionIds).toHaveLength(1);
    expect(deps.sessions.closed).toEqual([]);
  });

  it('does not emit a ghost main "preparing" when a worktree replaces a worktree', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    const other = { ...JOB, id: 'job_2', gitBranch: 'other-branch', gitWorktreePath: '/wt/2' };
    (deps.jobService.getByGitBranch as any).mockImplementation((_s: string, b: string) =>
      b === JOB.gitBranch ? { ...JOB } : b === 'other-branch' ? other : null);

    deps.emitted.length = 0;
    await svc.start('proj_1', 'other-branch');
    await flush();

    const mainPreparing = deps.emitted.filter(
      (e) => e.payload.occupantKind === 'main' && e.payload.status === 'preparing');
    expect(mainPreparing).toEqual([]);
  });
});

/**
 * Regressions found while enabling slot mode on a live workspace.
 * Neither was reachable from the existing tests: one needs a config edit while
 * an occupant is healthy, the other needs the slot to be torn down in the
 * window between spawning a PTY and recording it.
 */
describe('live-workspace regressions', () => {
  it('a config edit restarts the occupant instead of being silently ignored', async () => {
    // startMain is idempotent on a healthy main occupant. Without a config
    // check it returns the OLD occupant, so edited commands never run and the
    // settings page looks like it did nothing.
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    expect(deps.sessions.created).toHaveLength(2);
    const firstIds = deps.sessions.created.map((_c, i) => `terminal-${i + 1}`);

    // Owner edits the commands.
    (deps.projectService.get as any).mockImplementation((id: string) => ({
      ...SLOT_PROJECT, id,
      tabs: [{ id: 'tab_fe', type: 'terminal', name: 'Frontend', command: 'NEW-COMMAND --port $PORT' }],
    }));

    await svc.startMain('proj_1');
    await flush();

    const written = deps.sessions.written.map(([, d]) => d).join('\n');
    expect(written).toContain('NEW-COMMAND');
    for (const id of firstIds) expect(deps.sessions.closed).toContain(id);
  });

  it('an unchanged config is still idempotent — no needless respawn', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    await svc.startMain('proj_1');
    await flush();
    expect(deps.sessions.created).toHaveLength(2);
    expect(deps.sessions.closed).toEqual([]);
  });

  it('a base-port change restarts the occupant too', async () => {
    const deps = slotDeps();
    const svc = new PreviewSlotService(deps);
    await svc.startMain('proj_1');
    await flush();
    (deps.projectService.get as any).mockImplementation((id: string) =>
      ({ ...SLOT_PROJECT, id, previewBasePort: 4100 }));
    await svc.startMain('proj_1');
    await flush();
    // size 2 — SLOT_PROJECT has two terminal tabs
    expect(deps.previewManager.reservePortBlock).toHaveBeenLastCalledWith(
      expect.any(String), 4100, 2, expect.anything());
  });

  it('never orphans a PTY when the slot is torn down mid-spawn', async () => {
    // The leak: sessions were pushed onto the slot AFTER being created, so a
    // teardown in that window left a live dev server nothing would ever close —
    // a duplicate backend, which is precisely what slot mode exists to prevent.
    const deps = slotDeps();
    let spawned = 0;
    const svc = new PreviewSlotService(deps);
    (deps.terminalManager.createSession as any).mockImplementation((agentId: string, opts: any) => {
      deps.sessions.created.push({ agentId, ...opts });
      const id = `terminal-${++spawned}`;
      if (spawned === 1) svc.stop('proj_1', 'manual'); // teardown mid-spawn
      return id;
    });

    await svc.startMain('proj_1');
    await flush();

    // Whatever was spawned must have been closed — nothing may be left running.
    const createdIds = deps.sessions.created.map((_c, i) => `terminal-${i + 1}`);
    for (const id of createdIds) expect(deps.sessions.closed).toContain(id);
  });
});

describe('preview copy paths are opt-in', () => {
  it('copies nothing when the project has not configured any paths', async () => {
    const deps = makeDeps();
    (deps.projectService.get as any).mockImplementation(() => ({ ...PROJECT, previewCopyPaths: null }));
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    // Git-ignored files are credentials in practice, and the worktree is where
    // agents run. Nobody gets them without asking.
    expect(deps.copyEnvFiles).not.toHaveBeenCalled();
  });

  it('copies from startingFolder when paths are configured', async () => {
    const deps = makeDeps();
    (deps.projectService.get as any).mockImplementation(() => ({
      ...PROJECT, startingFolder: '/checkout', previewCopyPaths: ['.env', 'secrets/**'],
    }));
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(deps.copyEnvFiles).toHaveBeenCalledWith('/checkout', JOB.gitWorktreePath, ['.env', 'secrets/**']);
  });

  it('skips the copy for a GitHub-linked project with no local checkout', async () => {
    const deps = makeDeps();
    (deps.projectService.get as any).mockImplementation(() => ({
      ...PROJECT, startingFolder: null, previewCopyPaths: ['.env'],
    }));
    const svc = new PreviewSlotService(deps);
    const res = await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(res.ok).toBe(true);            // must not hard-fail the preview
    expect(deps.copyEnvFiles).not.toHaveBeenCalled();
  });
});

describe('missing-env diagnosis', () => {
  it('explains a worktree failure caused by an absent .env', async () => {
    // Copying is opt-in, so the common first-run failure is an app dying for a
    // file the checkout has and the fresh worktree does not. Without this, the
    // user sees only their app's own error and nothing points at the setting.
    const deps = makeDeps({
      runSetup: vi.fn(async () => ({ ok: false, output: 'boom' })),
      findMissingEnv: vi.fn(async () => ['.env', 'backend/.env']),
    } as any);
    (deps.projectService.get as any).mockImplementation(() => ({
      ...PROJECT, startingFolder: '/checkout', previewCopyPaths: [],
    }));
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();

    const err = svc.getState('proj_1')?.error ?? '';
    expect(err).toContain('Setup command failed');          // original cause preserved
    expect(err).toContain('.env, backend/.env');
    expect(err).toMatch(/Files to copy into previews/);
  });

  it('stays quiet when the project already opted in', async () => {
    const deps = makeDeps({
      runSetup: vi.fn(async () => ({ ok: false, output: 'boom' })),
      findMissingEnv: vi.fn(async () => ['.env']),
    } as any);
    (deps.projectService.get as any).mockImplementation(() => ({
      ...PROJECT, startingFolder: '/checkout', previewCopyPaths: ['.env'],
    }));
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    // They configured it — a missing file is a different problem, and guessing
    // here would just be noise on top of the real error.
    expect(svc.getState('proj_1')?.error ?? '').not.toMatch(/Files to copy/);
  });

  it('never masks the real failure when the probe itself throws', async () => {
    const deps = makeDeps({
      runSetup: vi.fn(async () => ({ ok: false, output: 'boom' })),
      findMissingEnv: vi.fn(async () => { throw new Error('git exploded'); }),
    } as any);
    (deps.projectService.get as any).mockImplementation(() => ({
      ...PROJECT, startingFolder: '/checkout', previewCopyPaths: [],
    }));
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')).toMatchObject({ status: 'failed' });
    expect(svc.getState('proj_1')?.error).toContain('Setup command failed');
  });

  it('says nothing when no env files are actually missing', async () => {
    const deps = makeDeps({
      runSetup: vi.fn(async () => ({ ok: false, output: 'boom' })),
      findMissingEnv: vi.fn(async () => []),
    } as any);
    (deps.projectService.get as any).mockImplementation(() => ({
      ...PROJECT, startingFolder: '/checkout', previewCopyPaths: [],
    }));
    const svc = new PreviewSlotService(deps);
    await svc.start('proj_1', JOB.gitBranch);
    await flush();
    expect(svc.getState('proj_1')?.error ?? '').not.toMatch(/Files to copy/);
  });
});
