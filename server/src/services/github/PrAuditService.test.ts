import { describe, it, expect, vi, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { prAudits } from '../../db/schema.js';
import { PrAuditService, STRANDED_FIX_MIN_AGE_MS } from './PrAuditService.js';
import type { AuditFindings } from './auditEngine.js';

const PR = { number: 7, title: 'Add thing', state: 'open' as const, isDraft: false, author: 'dev', headRef: 'feat/x', baseRef: 'main', url: 'u' };

function makeService(over: Record<string, unknown> = {}) {
  const emit = vi.fn();
  // The repo's PRs on GitHub. A listing and a by-number read both answer from
  // this one set (a missing number is GitHub's 404), so they never disagree.
  const pulls = { value: [PR] as Array<typeof PR & Record<string, unknown>> };
  const github = {
    listPullRequests: vi.fn(async (_repo: unknown, state: 'open' | 'closed' | 'all' = 'open') =>
      pulls.value.filter((p) => state === 'all' || (state === 'open' ? p.state === 'open' : p.state !== 'open'))),
    getPullRequest: vi.fn(async (_repo: unknown, n: number) => {
      const pr = pulls.value.find((p) => p.number === n);
      if (!pr) throw Object.assign(new Error('Not Found'), { status: 404 });
      return pr;
    }),
    getPullRequestDiff: vi.fn(async () => ({ sha: '7', files: [], patch: 'diff --git a/x b/x' })),
  };
  const projectService = {
    get: vi.fn((id: string) => (id === 'p1'
      ? { id: 'p1', github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: true } }
      : null)),
  };
  // The review itself is an injected engine (coder CLI or the Claude API). These
  // tests are about WHEN an audit runs and what becomes of its verdict, so the
  // engine is stubbed; the engines' own contract is covered by auditEngine.test.ts
  // (validation), ApiAuditEngine.test.ts, and CliAuditEngine.test.ts.
  const engineRun = vi.fn(async (): Promise<AuditFindings> => ({ verdict: 'pass' as const, summary: 'LGTM', issues: [] }));
  const assertAvailable = vi.fn();
  // Resolved per audit (owner can switch engines live); the tests care about
  // WHEN an audit runs, so one stub engine is returned every time.
  const engine = { model: 'test-engine', assertAvailable, run: engineRun };
  const resolveEngine = vi.fn(() => engine);
  // The branch head the audit reviews. Tests move it to simulate the coder
  // pushing new commits (and leave it put to simulate a round that pushed none).
  const headSha = { value: 'sha1' as string | null };
  const resolveBranchHeadSha = vi.fn(async () => headSha.value);
  const svc = new PrAuditService({
    db: getDb(),
    projectService: projectService as any,
    github: github as any,
    resolveEngine,
    emit,
    resolveBranchHeadSha,
    ...over,
  } as any);
  return { svc, emit, github, pulls, projectService, engineRun, assertAvailable, resolveEngine, headSha, resolveBranchHeadSha };
}

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
});

describe('PrAuditService.run', () => {
  it('tells the engine to review confined when confinesPr says so', async () => {
    const confinesPr = vi.fn((_projectId: string, pr: { jobId: string | null; headRef: string }) => pr.jobId === 'job_widget');
    const { svc, engineRun } = makeService({ confinesPr });
    await svc.run('p1', 7, { trigger: 'manual', jobId: 'job_widget' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(confinesPr).toHaveBeenCalledWith('p1', { jobId: 'job_widget', headRef: 'feat/x' });
    expect(engineRun).toHaveBeenCalledWith(expect.objectContaining({ confined: true }));

    await svc.run('p1', 7, { trigger: 'manual', jobId: 'job_person' });
    await vi.waitFor(() => expect(engineRun).toHaveBeenCalledTimes(2));
    expect(engineRun).toHaveBeenLastCalledWith(expect.objectContaining({ confined: false }));
  });

  it('runs an audit to completion and stores the verdict', async () => {
    const { svc, emit } = makeService();
    const running = await svc.run('p1', 7, { trigger: 'manual' });
    expect(running.status).toBe('running');

    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    const audit = svc.get('p1', 7)!;
    expect(audit.verdict).toBe('pass');
    expect(audit.summary).toBe('LGTM');
    expect(audit.headRef).toBe('feat/x');
    // running + completed both emitted for live badge updates
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls[1][0].status).toBe('completed');
  });

  it('resolves the engine per run, so an owner switching engines takes effect on the next audit', async () => {
    const claude = { model: 'claude-cli:sonnet', assertAvailable: vi.fn(), run: vi.fn(async () => ({ verdict: 'pass' as const, summary: '', issues: [] })) };
    const api = { model: 'claude-sonnet-4-6', assertAvailable: vi.fn(), run: vi.fn(async () => ({ verdict: 'pass' as const, summary: '', issues: [] })) };
    let current: typeof claude = claude;
    const resolveEngine = vi.fn(() => current);
    const { svc } = makeService({ resolveEngine });

    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.get('p1', 7)?.model).toBe('claude-cli:sonnet'); // stamped from the resolved engine

    current = api; // owner flips the setting in Server Settings
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.model).toBe('claude-sonnet-4-6'));
    expect(resolveEngine).toHaveBeenCalledTimes(2); // resolved fresh each run, not once at construction
  });

  it('keeps one row per PR — a re-run replaces the previous result', async () => {
    const { svc } = makeService();
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.listForProject('p1')).toHaveLength(1);
  });

  it('records an error when the diff fetch fails', async () => {
    const { svc, github } = makeService();
    github.getPullRequestDiff.mockRejectedValueOnce(new Error('boom'));
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('error'));
    expect(svc.get('p1', 7)!.error).toBe('boom');
  });

  it('throws when the project has no GitHub link', async () => {
    const { svc } = makeService();
    await expect(svc.run('p_unlinked', 7, { trigger: 'manual' })).rejects.toThrow(/not linked/);
  });
});

/**
 * A CLI engine reviews in a real terminal and reports the session mid-run; the
 * badge turns that into a "watch it" link. The session id is process-local, so
 * the rule this suite pins down is that it is advertised while — and only
 * while — it is real.
 */
describe('PrAuditService — the terminal a running audit can be watched in', () => {
  /** An engine that reports a session, then blocks until the test releases it. */
  function watchableEngine() {
    let release!: (f: AuditFindings) => void;
    const finished = new Promise<AuditFindings>((r) => { release = r; });
    const run = vi.fn((input: any) => {
      input.onTerminalSession?.({ sessionId: 'terminal-3', agentId: 'pr-audit:p1' });
      return finished;
    });
    return {
      engine: { model: 'claude-cli:claude-sonnet-4-6', assertAvailable: vi.fn(), run },
      finish: () => release({ verdict: 'pass', summary: 'LGTM', issues: [] }),
    };
  }

  it('publishes the session on the running audit as soon as the engine reports it', async () => {
    const { engine, finish } = watchableEngine();
    const { svc, emit } = makeService({ resolveEngine: () => engine });

    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.terminalSessionId).toBe('terminal-3'));
    expect(svc.get('p1', 7)?.terminalAgentId).toBe('pr-audit:p1');
    // Re-emitted so a badge already on screen becomes clickable without waiting
    // for the verdict — the entire point of reporting the session early.
    expect(emit.mock.calls.some((call) => call[0].status === 'running' && call[0].terminalSessionId === 'terminal-3')).toBe(true);

    finish();
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
  });

  it('drops the session the moment the audit settles, so a dead terminal is never offered', async () => {
    const { engine, finish } = watchableEngine();
    const { svc, emit } = makeService({ resolveEngine: () => engine });

    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.terminalSessionId).toBe('terminal-3'));

    finish();
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    // The PTY is destroyed when the CLI exits; an id kept past that would open a
    // "session not found" terminal, or worse, a recycled one.
    expect(svc.get('p1', 7)?.terminalSessionId).toBeNull();
    expect(svc.get('p1', 7)?.terminalAgentId).toBeNull();
    const last = emit.mock.calls.at(-1)![0];
    expect(last.status).toBe('completed');
    expect(last.terminalSessionId).toBeNull();
  });

  it('drops the session when the audit fails, not only when it succeeds', async () => {
    const run = vi.fn(async (input: any) => {
      input.onTerminalSession?.({ sessionId: 'terminal-4', agentId: 'pr-audit:p1' });
      throw new Error('claude timed out after 480s');
    });
    const { svc } = makeService({ resolveEngine: () => ({ model: 'claude-cli', assertAvailable: vi.fn(), run }) });

    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('error'));
    expect(svc.get('p1', 7)?.terminalSessionId).toBeNull();
  });

  it('offers nothing to watch for an engine that reports no session (the API engine)', async () => {
    const { svc } = makeService();
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.get('p1', 7)?.terminalSessionId).toBeNull();
  });

  it('never carries a stale session into the next audit of the same PR', async () => {
    const first = watchableEngine();
    const quiet = { model: 'claude-sonnet-4-6', assertAvailable: vi.fn(), run: vi.fn(async () => ({ verdict: 'pass' as const, summary: '', issues: [] })) };
    let current: any = first.engine;
    const { svc } = makeService({ resolveEngine: () => current });

    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.terminalSessionId).toBe('terminal-3'));
    first.finish();
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));

    // Owner switches to the API engine (or simply re-runs on one that reports no
    // session): the badge must not inherit the previous run's dead terminal.
    current = quiet;
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.get('p1', 7)?.terminalSessionId).toBeNull();
  });
});

describe('PrAuditService.maybeAuditForJob', () => {
  const job = { id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any;

  it('auto-audits the open PR on the completed job branch', async () => {
    const { svc } = makeService();
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    const audit = svc.get('p1', 7)!;
    expect(audit.trigger).toBe('auto');
    expect(audit.jobId).toBe('j1');
  });

  it('dedupes repeated completion events for the same job', async () => {
    const { svc, github } = makeService();
    svc.maybeAuditForJob(job);
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    // one open-PR listing for the trigger lookup + one by-number read inside the audit
    expect(github.listPullRequests).toHaveBeenCalledTimes(1);
    expect(github.getPullRequest).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the project has auto-audit disabled', async () => {
    const { svc, projectService, github } = makeService();
    projectService.get.mockReturnValue({
      id: 'p1',
      github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
    } as any);
    svc.maybeAuditForJob(job);
    await new Promise((r) => setTimeout(r, 20));
    expect(github.listPullRequests).not.toHaveBeenCalled();
    expect(svc.get('p1', 7)).toBeNull();
  });

  it('ignores jobs that are not completed or have no branch', async () => {
    const { svc, github } = makeService();
    svc.maybeAuditForJob({ ...job, status: 'working' });
    svc.maybeAuditForJob({ ...job, id: 'j2', gitBranch: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(github.listPullRequests).not.toHaveBeenCalled();
  });
});

/**
 * The audit trigger is DECOUPLED from the job's mutable `status`. `ready-for-review`
 * is the authoritative "this work is done, please review it" signal; the audit runs
 * as a DIRECT consequence of that call (`auditForReadyJob`), NOT by re-reading the
 * job's live status when the deferred `job:change` event is later processed. A
 * watchdog can clobber the status to `needs_help` in the gap — the event path would
 * then silently skip the audit, which is exactly the coupling this removes.
 */
describe('PrAuditService.auditForReadyJob (status-independent trigger)', () => {
  it('audits a ready job even when its live status is NOT completed (clobbered to needs_help)', async () => {
    const { svc } = makeService();
    // The status field says needs_help — a watchdog flipped it after completion.
    // The explicit ready signal must audit regardless.
    svc.auditForReadyJob({ id: 'j1', status: 'needs_help', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    const audit = svc.get('p1', 7)!;
    expect(audit.trigger).toBe('auto');
    expect(audit.jobId).toBe('j1');
  });

  it('the event path (maybeAuditForJob) still SKIPS a non-completed job — proving the decoupling', async () => {
    const { svc, github } = makeService();
    // Same job, same clobbered status, but through the status-gated event path:
    // nothing happens. This is the behavior auditForReadyJob deliberately bypasses.
    svc.maybeAuditForJob({ id: 'j1', status: 'needs_help', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await new Promise((r) => setTimeout(r, 20));
    expect(github.listPullRequests).not.toHaveBeenCalled();
    expect(svc.get('p1', 7)).toBeNull();
  });

  it('is idempotent with the event path — the two triggers never double-audit one completion', async () => {
    const { svc, github } = makeService();
    // The route fires the explicit trigger; the job:change it emitted also reaches
    // maybeAuditForJob (status completed). Only ONE audit must run.
    svc.auditForReadyJob({ id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any);
    svc.maybeAuditForJob({ id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    // one open-PR listing for the single trigger lookup + one by-number read inside the single audit
    expect(github.listPullRequests).toHaveBeenCalledTimes(1);
    expect(github.getPullRequest).toHaveBeenCalledTimes(1);
  });

  it('is idempotent regardless of order — event path first, then explicit', async () => {
    const { svc, github } = makeService();
    svc.maybeAuditForJob({ id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any);
    svc.auditForReadyJob({ id: 'j1', status: 'needs_help', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(github.listPullRequests).toHaveBeenCalledTimes(1);
    expect(github.getPullRequest).toHaveBeenCalledTimes(1);
  });

  it('respects the autoAuditEnabled gate — a ready job in a non-opted-in project is not audited', async () => {
    const { svc, projectService, github } = makeService();
    projectService.get.mockReturnValue({
      id: 'p1',
      github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
    } as any);
    svc.auditForReadyJob({ id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await new Promise((r) => setTimeout(r, 20));
    expect(github.listPullRequests).not.toHaveBeenCalled();
    expect(svc.get('p1', 7)).toBeNull();
  });

  it('still honors a pending re-audit (fix flow) through the explicit trigger', async () => {
    const { svc, engineRun, projectService, headSha } = makeService();
    projectService.get.mockReturnValue({
      id: 'p1',
      github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
    } as any);
    engineRun.mockResolvedValueOnce({ verdict: 'fail', summary: 'nope', issues: [{ severity: 'major', title: 'bug', detail: 'd' }] });
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('fail'));
    svc.markFixing('p1', 7, 'j1');

    // The fix job is declared ready again (auto-audit OFF): the owed re-audit fires
    // through the explicit trigger, and the head moved so it actually re-runs.
    headSha.value = 'sha2';
    engineRun.mockResolvedValueOnce({ verdict: 'pass', summary: 'fixed', issues: [] });
    svc.auditForReadyJob({ id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('pass'));
  });
});

describe('PrAuditService fix → re-audit', () => {
  const job = { id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any;
  const failPayload = { verdict: 'fail' as const, summary: 'nope', issues: [{ severity: 'major' as const, title: 'bug', detail: 'd' }] };

  it('markFixing flips a failing audit to "fixing", keeps the findings, and emits', async () => {
    const { svc, engineRun, emit } = makeService();
    engineRun.mockResolvedValueOnce(failPayload);
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));

    const fixing = svc.markFixing('p1', 7, 'j1');
    expect(fixing?.status).toBe('fixing');
    expect(fixing?.issues).toHaveLength(1);   // findings retained so the report still shows them
    expect(fixing?.verdict).toBe('fail');
    expect(fixing?.jobId).toBe('j1');
    expect(svc.get('p1', 7)?.status).toBe('fixing');
    expect(emit.mock.calls.at(-1)?.[0].status).toBe('fixing'); // live badge update
  });

  // Regression: auto-fix gave up after 3 rounds and the header still
  // promised a fix round. The stop is recorded on the audit, durably.
  it('markAutoFixStopped records the hand-over on the failing verdict, and a re-audit clears it', async () => {
    const { svc, engineRun, emit } = makeService();
    engineRun.mockResolvedValueOnce(failPayload);
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));

    const stopped = svc.markAutoFixStopped('p1', 7, { reason: 'round_cap', rounds: 3, at: 5 });
    expect(stopped?.autoFixStopped).toEqual({ reason: 'round_cap', rounds: 3, at: 5 });
    // Read back from the database, not memory.
    expect(svc.get('p1', 7)?.autoFixStopped).toEqual({ reason: 'round_cap', rounds: 3, at: 5 });
    expect(emit.mock.calls.at(-1)?.[0].autoFixStopped).toMatchObject({ reason: 'round_cap' });

    await svc.run('p1', 7, { trigger: 'manual' });
    expect(svc.get('p1', 7)?.autoFixStopped).toBeNull();
  });

  it('markAutoFixStopped is a no-op unless the audit is a completed failure', async () => {
    const { svc } = makeService(); // default fetch → pass
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.markAutoFixStopped('p1', 7, { reason: 'round_cap', rounds: 3, at: 5 })).toBeNull();
    expect(svc.get('p1', 7)?.autoFixStopped).toBeNull();
  });

  it('markFixing is a no-op on a passing or non-completed audit', async () => {
    const { svc } = makeService(); // default fetch → pass
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.markFixing('p1', 7, 'j1')).toBeNull();
    expect(svc.get('p1', 7)?.status).toBe('completed');
  });

  it('re-audits the reopened job on its next completion, even with auto-audit OFF', async () => {
    const { svc, engineRun, projectService, github, headSha } = makeService();
    projectService.get.mockReturnValue({
      id: 'p1',
      github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
    } as any);

    // A manual audit fails.
    engineRun.mockResolvedValueOnce(failPayload);
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('fail'));

    // "Fix issues" → fixing + a queued re-audit for j1.
    svc.markFixing('p1', 7, 'j1');
    expect(svc.get('p1', 7)?.status).toBe('fixing');

    // The reopened job completes; the fix landed — i.e. the coder PUSHED, so the
    // branch head moved — → the re-audit passes. This fires despite auto-audit
    // being off because the fix was explicitly asked for.
    headSha.value = 'sha2';
    engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'fixed', issues: [] });
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('pass'));
    expect(svc.get('p1', 7)?.status).toBe('completed');

    // The queued re-audit is one-shot: a duplicate completion does not re-run.
    const calls = github.listPullRequests.mock.calls.length;
    svc.maybeAuditForJob(job);
    await new Promise((r) => setTimeout(r, 20));
    expect(github.listPullRequests.mock.calls.length).toBe(calls);
  });

  it('re-audits from the DURABLE fixing row even after the in-memory pending set is lost (restart)', async () => {
    // Auto-audit OFF, so ONLY a queued re-audit can fire — and here the in-memory
    // queue is gone (fresh service on the same DB, mimicking a server restart /
    // Fly workspace stop-resume). The persisted status='fixing' + job id must
    // still drive the re-audit, or the audit is stranded on "Fixing…" forever.
    const offGithub = {
      id: 'p1',
      github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
    };
    const first = makeService();
    first.projectService.get.mockReturnValue(offGithub as any);
    first.engineRun.mockResolvedValueOnce(failPayload);
    await first.svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(first.svc.get('p1', 7)?.verdict).toBe('fail'));
    first.svc.markFixing('p1', 7, 'j1');
    expect(first.svc.get('p1', 7)?.status).toBe('fixing');

    // "Restart": a brand-new service over the SAME (shared in-memory) DB — its
    // pendingReauditJobs / autoAuditedJobs sets start empty. The fix pushed, so
    // the branch head has moved on from the one the stranded audit reviewed.
    const restarted = makeService();
    restarted.projectService.get.mockReturnValue(offGithub as any);
    restarted.headSha.value = 'sha2';
    restarted.engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'fixed', issues: [] });
    restarted.svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(restarted.svc.get('p1', 7)?.verdict).toBe('pass'));
    expect(restarted.svc.get('p1', 7)?.status).toBe('completed');
  });

  it('a fix re-audit bypasses the once-per-job auto-audit dedup', async () => {
    const { svc, engineRun, headSha } = makeService(); // auto-audit ON by default
    // First completion → auto-audit fails; j1 is now in the dedup set.
    engineRun.mockResolvedValueOnce(failPayload);
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('fail'));

    // Fix, then the same job completes again — the dedup must NOT block the re-audit.
    svc.markFixing('p1', 7, 'j1');
    headSha.value = 'sha2';
    engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'fixed', issues: [] });
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('pass'));
  });
});

/**
 * Deleting a job must not leave audits pointing at it: the dangling jobId is
 * mirrored to the cloud and rendered by the Home cockpit as a "View job" link
 * to a session that no longer exists (while "Fix issues" correctly reports
 * that no job is linked — a visible contradiction).
 */
describe('PrAuditService.detachJob (job deleted)', () => {
  const failPayload = { verdict: 'fail' as const, summary: 'nope', issues: [{ severity: 'major' as const, title: 'bug', detail: 'd' }] };

  it('clears the jobId on every audit naming the deleted job, and emits so mirrors follow', async () => {
    const { svc, pulls, emit } = makeService();
    const pr8 = { ...PR, number: 8, headRef: 'feat/y' };
    pulls.value = [PR, pr8];
    await svc.run('p1', 7, { trigger: 'auto', jobId: 'j1' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    await svc.run('p1', 8, { trigger: 'auto', jobId: 'j1' });
    await vi.waitFor(() => expect(svc.get('p1', 8)?.status).toBe('completed'));
    expect(svc.get('p1', 7)?.jobId).toBe('j1');

    emit.mockClear();
    const detached = svc.detachJob('j1');

    expect(detached).toHaveLength(2);
    expect(svc.get('p1', 7)?.jobId).toBeNull();
    expect(svc.get('p1', 8)?.jobId).toBeNull();
    // Both cleared rows emitted — the WS badge and the cloud mirror ride this event.
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls.every((c) => c[0].jobId === null)).toBe(true);
    // Everything else about the audit is untouched.
    expect(svc.get('p1', 7)?.verdict).toBe('pass');
  });

  it('settles a "fixing" audit back to "completed" — the deleted job\'s completion is never coming', async () => {
    const { svc, engineRun } = makeService();
    engineRun.mockResolvedValueOnce(failPayload);
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('fail'));
    svc.markFixing('p1', 7, 'j1');
    expect(svc.get('p1', 7)?.status).toBe('fixing');

    svc.detachJob('j1');

    const audit = svc.get('p1', 7)!;
    expect(audit.status).toBe('completed'); // not stranded on "Fixing…"
    expect(audit.jobId).toBeNull();
    expect(audit.verdict).toBe('fail');     // findings retained — they are still unresolved
    expect(audit.issues).toHaveLength(1);
  });

  it('leaves audits of other jobs untouched and emits nothing when no audit names the job', async () => {
    const { svc, emit } = makeService();
    await svc.run('p1', 7, { trigger: 'auto', jobId: 'j2' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));

    emit.mockClear();
    expect(svc.detachJob('j1')).toHaveLength(0);
    expect(emit).not.toHaveBeenCalled();
    expect(svc.get('p1', 7)?.jobId).toBe('j2');
  });
});

/**
 * The "issues found" badge froze and re-fed stale findings into the coder because
 * the auto-audit deduped per JOB, forever — while a RunHQ job completes once per
 * round of work (every chat message reopens it). Only the first completion was
 * ever audited; every push after that left the badge — and the finding set the
 * "Fix issues" button hands to Claude Code — describing commits that were long gone.
 */
describe('PrAuditService — audit freshness (badge tracks the branch, not the first round)', () => {
  const job = { id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any;
  const working = { ...job, status: 'working' } as any;
  const failPayload = { verdict: 'fail' as const, summary: 'round1', issues: [{ severity: 'major' as const, title: 'bug', detail: 'd' }] };

  it('re-audits EVERY completion of a job, not just its first', async () => {
    const { svc, engineRun, headSha } = makeService(); // auto-audit ON
    engineRun.mockResolvedValueOnce(failPayload);
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('round1'));
    expect(svc.get('p1', 7)?.issues).toHaveLength(1);

    // The user chats again: the job is reopened ('working') and finishes a second
    // round on new commits. The audit must follow the branch.
    svc.maybeAuditForJob(working);
    headSha.value = 'sha2';
    engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'round2', issues: [] });
    svc.maybeAuditForJob(job);

    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('round2'));
    expect(svc.get('p1', 7)?.verdict).toBe('pass');
    expect(svc.get('p1', 7)?.issues).toHaveLength(0); // the stale findings are gone
  });

  it('records the branch head each audit reviewed', async () => {
    const { svc } = makeService();
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.get('p1', 7)?.headSha).toBe('sha1');
  });

  it('does not re-audit an unmoved head — no duplicate model call, no duplicate findings', async () => {
    const { svc, engineRun } = makeService();
    engineRun.mockResolvedValueOnce(failPayload);
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('fail'));
    const calls = engineRun.mock.calls.length;

    // Reopened and completed again, but the coder pushed nothing: the stored
    // audit already describes this exact commit.
    svc.maybeAuditForJob(working);
    svc.maybeAuditForJob(job);
    await new Promise((r) => setTimeout(r, 30));

    expect(engineRun.mock.calls.length).toBe(calls);
    expect(svc.get('p1', 7)?.summary).toBe('round1');
  });

  it('settles a "Fixing…" audit whose fix pushed nothing, instead of stranding the badge', async () => {
    const { svc, engineRun } = makeService();
    engineRun.mockResolvedValueOnce(failPayload);
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.verdict).toBe('fail'));

    svc.markFixing('p1', 7, 'j1');
    expect(svc.get('p1', 7)?.status).toBe('fixing');

    // The fix round ends without a push — there are no new commits to audit. The
    // badge must not spin on "Fixing…" forever: it settles back to the findings
    // that demonstrably still stand, and costs no second model call.
    const calls = engineRun.mock.calls.length;
    svc.maybeAuditForJob(working);
    svc.maybeAuditForJob(job);

    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.get('p1', 7)?.verdict).toBe('fail');
    expect(svc.get('p1', 7)?.issues).toHaveLength(1);
    expect(engineRun.mock.calls.length).toBe(calls);
  });

  it('still audits when the branch head cannot be resolved (degrades to always-audit)', async () => {
    const { svc, engineRun, headSha } = makeService();
    headSha.value = null; // e.g. the project folder is gone
    engineRun.mockResolvedValueOnce(failPayload);
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('round1'));

    svc.maybeAuditForJob(working);
    engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'round2', issues: [] });
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('round2'));
  });
});

/**
 * Where the audit's head SHA comes from. GitHub's `head.sha` is authoritative;
 * the workspace's local refs only know about pushes THIS workspace made. Getting
 * this wrong re-freezes the badge through a different door — which is exactly what
 * an adversarial review of the first cut caught.
 */
describe('PrAuditService — the head an audit is pinned to', () => {
  const job = { id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any;
  const working = { ...job, status: 'working' } as any;

  it("prefers GitHub's head over local git — an outside push is still new work", async () => {
    // Someone pushed to the PR branch from github.com / another machine. This
    // workspace never fetched, so its origin/<branch> is unchanged at 'sha1'.
    // Trusting local git would skip the re-audit and show a verdict for code that
    // is no longer what the PR contains.
    const { svc, engineRun, pulls, resolveBranchHeadSha } = makeService();
    pulls.value = [{ ...PR, headSha: 'gh-A' }];
    engineRun.mockResolvedValueOnce({ verdict: 'fail' as const, summary: 'round1', issues: [{ severity: 'major' as const, title: 'a', detail: 'd' }] });
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('round1'));
    expect(svc.get('p1', 7)?.headSha).toBe('gh-A');   // GitHub's, not local 'sha1'
    expect(resolveBranchHeadSha).not.toHaveBeenCalled();

    // GitHub now reports a new head; local git still says 'sha1'.
    pulls.value = [{ ...PR, headSha: 'gh-B' }];
    engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'round2', issues: [] });
    svc.maybeAuditForJob(working);
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('round2'));
    expect(svc.get('p1', 7)?.headSha).toBe('gh-B');
  });

  it('falls back to local git when the cloud API is too old to send a head SHA', async () => {
    const { svc, resolveBranchHeadSha } = makeService(); // PR fixture has no headSha
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(svc.get('p1', 7)?.headSha).toBe('sha1');
    expect(resolveBranchHeadSha).toHaveBeenCalled();
  });

  it('never stamps findings with a commit they did not review (push during the model call)', async () => {
    // The audit reads diff A and hands it to the model (which takes a while). The
    // coder pushes B mid-review. Resolving the head AFTER the call would record B
    // against A's findings — and the next completion, seeing B "already audited",
    // would skip and freeze the badge on a verdict for code nobody looked at.
    const { svc, engineRun, headSha } = makeService();
    engineRun.mockImplementationOnce(async () => {
      headSha.value = 'sha-B';           // the push lands while the model is thinking
      return { verdict: 'fail' as const, summary: 'reviewed-A', issues: [{ severity: 'major' as const, title: 'a', detail: 'd' }] };
    });
    svc.maybeAuditForJob(job);           // head is 'sha1' (= A) when this starts
    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('reviewed-A'));

    // The findings are pinned to the commit they actually reviewed…
    expect(svc.get('p1', 7)?.headSha).toBe('sha1');

    // …so B still looks like unaudited work, and the next completion reviews it.
    engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'reviewed-B', issues: [] });
    svc.maybeAuditForJob(working);
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('reviewed-B'));
  });
});

/**
 * One audit runs per PR at a time. A completion that arrives while an audit is
 * mid-flight therefore can't be served concurrently — and silently DROPPING it is
 * the original bug wearing a different hat: the running audit is reviewing an
 * older commit, its verdict lands stamped with that older head, and the newer
 * commits are never reviewed at all. The badge freezes with no completion left to
 * un-freeze it.
 */
describe('PrAuditService — a completion that lands while an audit is running', () => {
  const job = { id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any;
  const working = { ...job, status: 'working' } as any;

  it('reviews the new head once the in-flight audit settles', async () => {
    const { svc, engineRun, headSha } = makeService();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    // Audit #1 (head sha1) is parked inside the model call.
    engineRun.mockImplementationOnce(async () => {
      await gate;
      return { verdict: 'fail' as const, summary: 'reviewed-sha1', issues: [{ severity: 'major' as const, title: 'a', detail: 'd' }] };
    });
    svc.maybeAuditForJob(job);
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('running'));

    // While it runs: the coder pushes sha2 and the job completes again.
    svc.maybeAuditForJob(working);
    headSha.value = 'sha2';
    engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'reviewed-sha2', issues: [] });
    svc.maybeAuditForJob(job);
    await new Promise((r) => setTimeout(r, 10)); // let the dropped-run path settle

    release();

    // The badge must end up describing sha2 — the commit the branch is actually at —
    // not sha1's findings, which is where it used to freeze.
    await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('reviewed-sha2'));
    expect(svc.get('p1', 7)?.headSha).toBe('sha2');
    expect(svc.get('p1', 7)?.issues).toHaveLength(0);
  });

  it('does not re-run when the head did not move (a duplicate request, not new work)', async () => {
    const { svc, engineRun } = makeService();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    engineRun.mockImplementationOnce(async () => {
      await gate;
      return { verdict: 'pass' as const, summary: 'only-once', issues: [] };
    });

    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('running'));
    await svc.run('p1', 7, { trigger: 'manual' }); // asked again, same head
    release();

    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    await new Promise((r) => setTimeout(r, 30));
    expect(engineRun).toHaveBeenCalledTimes(1); // no second model call
  });
});

/**
 * The queued re-audit is the LAST thing that knows the branch moved on while an
 * audit was running. Dropping it because a GitHub call blipped leaves a settled
 * verdict describing an older commit, with nothing left to correct it — the badge
 * freeze, arrived at by a third route.
 */
describe('PrAuditService — the queued re-audit survives a transient GitHub failure', () => {
  const job = { id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any;
  const working = { ...job, status: 'working' } as any;

  it('retries the head re-check instead of dropping the queued demand', async () => {
    vi.useFakeTimers();
    try {
      const { svc, engineRun, github, headSha } = makeService();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      engineRun.mockImplementationOnce(async () => {
        await gate;
        return { verdict: 'fail' as const, summary: 'reviewed-sha1', issues: [{ severity: 'major' as const, title: 'a', detail: 'd' }] };
      });

      svc.maybeAuditForJob(job);
      await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('running'));

      // A completion lands at sha2 while the sha1 audit runs → demand queued.
      svc.maybeAuditForJob(working);
      headSha.value = 'sha2';
      svc.maybeAuditForJob(job);
      // Let that completion run all the way to the point it ASKS for a fresh
      // audit and is turned away by the one-audit-per-PR guard, which parks the
      // demand — that queued demand is the whole subject of this test. It takes
      // several microtasks to get there (list the open PRs, resolve the head,
      // call run()). Nothing else can advance meanwhile: the sha1 audit is gated.
      await vi.waitFor(() => expect(github.listPullRequests).toHaveBeenCalledTimes(2));
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(svc.get('p1', 7)?.status).toBe('running'); // still the sha1 audit, still gated

      // The post-audit head re-check (a by-number read) hits a transient GitHub failure.
      github.getPullRequest.mockRejectedValueOnce(Object.assign(new Error('GitHub 502'), { status: 502 }));
      engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'reviewed-sha2', issues: [] });
      release();
      await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('reviewed-sha1'));

      // The demand is held, not dropped: the retry lands the audit for sha2.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(svc.get('p1', 7)?.summary).toBe('reviewed-sha2'));
      expect(svc.get('p1', 7)?.headSha).toBe('sha2');
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The reported bug: a job row frozen on the amber "Fixing…" spinner for twelve
 * days, on a PR that was still open, which restarting the workspace did not
 * clear.
 *
 * A 'fixing' row is a PROMISE that something will come back and settle it. The
 * only thing that can is the fix job's completion, and `maybeAuditForJob`
 * refuses every job whose status is not exactly 'completed' — so a fix round
 * that ends any other way (the agent going idle, the 24h stale-completed sweep
 * in server.ts rewriting `completed` → `idle` and re-emitting `job:change`)
 * takes the promise off the table. Nothing else in the process, and nothing at
 * startup, ever looks at the row again.
 */
describe('a fix round that does not end in status "completed"', () => {
  const failPayload = { verdict: 'fail' as const, summary: 'nope', issues: [{ severity: 'major' as const, title: 'bug', detail: 'd' }] };
  const offGithub = {
    id: 'p1',
    github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
  };

  /** A failing audit handed to the coder — the state the badge shows as "Fixing…". */
  async function strandedFixing(over: Record<string, unknown> = {}) {
    const h = makeService(over);
    h.projectService.get.mockReturnValue(offGithub as any);
    h.engineRun.mockResolvedValueOnce(failPayload);
    await h.svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(h.svc.get('p1', 7)?.verdict).toBe('fail'));
    h.svc.markFixing('p1', 7, 'j1');
    expect(h.svc.get('p1', 7)?.status).toBe('fixing');
    return h;
  }

  it('settles the audit when the fix job ends idle instead of completed', async () => {
    const h = await strandedFixing();
    h.headSha.value = 'sha2'; // the fix round pushed
    // The sweep this models fires 24h after the job completed, so the row is
    // long past the age gate that keeps a just-dispatched fix from being read
    // as finished (see the idle-blip test below).
    getDb().update(prAudits).set({ updatedAt: Date.now() - 5 * 60_000 }).run();

    // Exactly what the stale-completed sweep re-emits 24h later, and what an
    // agent that simply goes quiet produces.
    h.svc.maybeAuditForJob({ id: 'j1', status: 'idle', projectId: 'p1', gitBranch: 'feat/x' } as any);

    await vi.waitFor(() => expect(h.svc.get('p1', 7)?.status).not.toBe('fixing'));
  });

  it('does not leave the badge spinning after a restart either', async () => {
    // The user's own diagnostic: "the workspace is restarted and it's not
    // fixing anything". A fresh service over the same DB must not inherit a
    // promise nothing alive can keep.
    await strandedFixing();

    const restarted = makeService();
    restarted.projectService.get.mockReturnValue(offGithub as any);
    await restarted.svc.reconcileStrandedAudits();

    expect(restarted.svc.get('p1', 7)?.status).not.toBe('fixing');
  });

  it('keeps the findings when it settles — they were never resolved', async () => {
    await strandedFixing();
    const restarted = makeService();
    restarted.projectService.get.mockReturnValue(offGithub as any);
    await restarted.svc.reconcileStrandedAudits();

    const audit = restarted.svc.get('p1', 7)!;
    expect(audit.status).toBe('completed');
    expect(audit.verdict).toBe('fail');
    expect(audit.issues).toHaveLength(1); // the report still shows what is wrong
  });

  it('settles a "running" audit whose process died mid-review', async () => {
    // The second stranded row found in the live DB: status 'running' since the
    // same day, with no in-flight promise left to land it. 'error' is the
    // retryable terminal state, so the user gets a button rather than a spinner.
    const h = makeService();
    let release: () => void = () => {};
    h.engineRun.mockImplementationOnce(() => new Promise((res) => {
      release = () => res({ verdict: 'pass' as const, summary: '', issues: [] });
    }));
    await h.svc.run('p1', 7, { trigger: 'manual' });
    expect(h.svc.get('p1', 7)?.status).toBe('running');

    const restarted = makeService();
    await restarted.svc.reconcileStrandedAudits();
    expect(restarted.svc.get('p1', 7)?.status).toBe('error');
    release();
  });

  it('leaves a fix round alone while its job is still working', async () => {
    // Reconciliation must not steal a promise someone is still keeping: a
    // restart mid-fix, where the job resumes and will settle the audit itself.
    const h = await strandedFixing({ isJobActive: () => true });
    await h.svc.reconcileStrandedAudits();
    expect(h.svc.get('p1', 7)?.status).toBe('fixing');
  });
});

/**
 * Reconciliation is a REPAIR of a durable row, not a fresh verdict — and the
 * difference is load-bearing, because `AutoGithubFollowupService.onAuditChange`
 * dispatches the coder at every `pr-audit:change` that reads
 * completed + fail + issues.
 *
 * Its loop guards (`fixedHeads`, `fixRounds`, `fixStopNotified`,
 * AutoGithubFollowupService.ts:161-180) are in-memory Maps. The restart that
 * strands a 'fixing' row is exactly what wipes them — so announcing the settled
 * row would re-dispatch a fix round with the round cap at 0 and the
 * same-head guard empty, on EVERY boot, forever. `markFixing` flipping the row
 * to 'fixing' is documented there as the thing that stops re-firing; undoing it
 * out loud undoes that.
 */
describe('reconciliation does not masquerade as a new verdict', () => {
  const failPayload = { verdict: 'fail' as const, summary: 'nope', issues: [{ severity: 'major' as const, title: 'bug', detail: 'd' }] };
  const offGithub = {
    id: 'p1',
    github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
  };

  it('settles a stranded fix WITHOUT announcing it as a completed audit', async () => {
    const first = makeService();
    first.projectService.get.mockReturnValue(offGithub as any);
    first.engineRun.mockResolvedValueOnce(failPayload);
    await first.svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(first.svc.get('p1', 7)?.verdict).toBe('fail'));
    first.svc.markFixing('p1', 7, 'j1');

    const restarted = makeService();
    restarted.projectService.get.mockReturnValue(offGithub as any);
    await restarted.svc.reconcileStrandedAudits();

    // The row is repaired on disk — the badge clears on the client's next fetch...
    expect(restarted.svc.get('p1', 7)?.status).toBe('completed');
    // ...but nothing was broadcast, so the unguarded auto-fix never runs.
    expect(restarted.emit).not.toHaveBeenCalled();
  });

  it('settles a stranded review quietly too', async () => {
    const h = makeService();
    h.engineRun.mockImplementationOnce(() => new Promise(() => {})); // never resolves
    await h.svc.run('p1', 7, { trigger: 'manual' });

    const restarted = makeService();
    await restarted.svc.reconcileStrandedAudits();
    expect(restarted.svc.get('p1', 7)?.status).toBe('error');
    expect(restarted.emit).not.toHaveBeenCalled();
  });
});

/**
 * Gaps found by an adversarial review of the reconciliation work itself.
 */
describe('recovery paths that used to strand or mislead', () => {
  const failPayload = { verdict: 'fail' as const, summary: 'nope', issues: [{ severity: 'major' as const, title: 'bug', detail: 'd' }] };
  const offGithub = {
    id: 'p1',
    github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
  };

  async function fixing(over: Record<string, unknown> = {}) {
    const h = makeService(over);
    h.projectService.get.mockReturnValue(offGithub as any);
    h.engineRun.mockResolvedValueOnce(failPayload);
    await h.svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(h.svc.get('p1', 7)?.verdict).toBe('fail'));
    h.svc.markFixing('p1', 7, 'j1');
    return h;
  }

  /** Backdate the 'fixing' row so it reads as stranded rather than freshly dispatched. */
  function age(ms: number) {
    getDb().update(prAudits).set({ updatedAt: Date.now() - ms }).run();
  }

  it('ignores an idle blip seconds after the fix was dispatched', async () => {
    // JobActivityMonitor demotes a just-reopened job to idle within ~3s when the
    // coder has not produced output yet. Auditing there reviews the UNCHANGED
    // head, files the old findings as final, and drops the real re-audit.
    const h = await fixing();
    h.github.listPullRequests.mockClear(); // the setup audit made its own lookup
    h.svc.maybeAuditForJob({ id: 'j1', status: 'idle', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.github.listPullRequests).not.toHaveBeenCalled();
    expect(h.svc.get('p1', 7)?.status).toBe('fixing'); // still owed, not settled

    // ...and the claim survives: the real completion still re-audits.
    h.headSha.value = 'sha2';
    h.engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'fixed', issues: [] });
    h.svc.maybeAuditForJob({ id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await vi.waitFor(() => expect(h.svc.get('p1', 7)?.verdict).toBe('pass'));
  });

  it('acts on an idle job once the fix round has plainly gone quiet', async () => {
    const h = await fixing();
    age(5 * 60_000);
    h.headSha.value = 'sha2';
    h.engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'fixed', issues: [] });
    h.svc.maybeAuditForJob({ id: 'j1', status: 'idle', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await vi.waitFor(() => expect(h.svc.get('p1', 7)?.status).toBe('completed'));
  });

  it('hands the badge back when the PR was merged or closed during the fix', async () => {
    // The open-PR lookup finds nothing, twice. This used to log and leave the
    // row 'fixing' until the next restart.
    const h = await fixing();
    age(5 * 60_000);
    h.github.listPullRequests.mockResolvedValue([]);
    h.github.listPullRequests.mockClear(); // the setup audit made its own lookup
    h.svc.maybeAuditForJob({ id: 'j1', status: 'idle', projectId: 'p1', gitBranch: 'feat/x' } as any);

    // The first miss schedules the 45s retry that absorbs the push -> PR-open
    // race; only when THAT also finds nothing is the fix round truly over. The
    // badge must come back then, not never.
    await vi.waitFor(() => expect(h.github.listPullRequests).toHaveBeenCalledTimes(2), { timeout: 60_000 });
    await vi.waitFor(() => expect(h.svc.get('p1', 7)?.status).toBe('completed'));
    expect(h.svc.get('p1', 7)?.issues).toHaveLength(1); // findings kept
  }, 90_000);

  it('hands the badge back when GitHub is unreachable', async () => {
    const h = await fixing();
    age(5 * 60_000);
    h.github.listPullRequests.mockRejectedValue(new Error('502 from GitHub'));
    h.svc.maybeAuditForJob({ id: 'j1', status: 'idle', projectId: 'p1', gitBranch: 'feat/x' } as any);
    await vi.waitFor(() => expect(h.svc.get('p1', 7)?.status).toBe('completed'));
  });

  it('does NOT file stale findings when the interrupted fix had already pushed', async () => {
    // audit reviewed sha1 → coder pushed sha2 → crash before the re-audit. Those
    // findings describe code that no longer exists; presenting them as a
    // completed 'fail' tells the user their fixed branch is still broken.
    const h = await fixing();
    const restarted = makeService();
    restarted.projectService.get.mockReturnValue(offGithub as any);
    restarted.headSha.value = 'sha2'; // the branch moved on
    await restarted.svc.reconcileStrandedAudits();

    const audit = restarted.svc.get('p1', 7)!;
    expect(audit.status).toBe('error');            // retryable, not a stale verdict
    expect(audit.error).toMatch(/could not be confirmed/);
    expect(h.svc.get('p1', 7)?.status).not.toBe('fixing');
  });

  it('still restores the findings when the interrupted fix pushed nothing', async () => {
    await fixing();
    const restarted = makeService();
    restarted.projectService.get.mockReturnValue(offGithub as any);
    restarted.headSha.value = 'sha1'; // unchanged — the findings still apply
    await restarted.svc.reconcileStrandedAudits();
    expect(restarted.svc.get('p1', 7)?.status).toBe('completed');
    expect(restarted.svc.get('p1', 7)?.issues).toHaveLength(1);
  });
});

/** Second adversarial round: gaps in the recovery paths themselves. */
describe('recovery is honest about what it does not know', () => {
  const failPayload = { verdict: 'fail' as const, summary: 'nope', issues: [{ severity: 'major' as const, title: 'bug', detail: 'd' }] };
  const offGithub = {
    id: 'p1',
    github: { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: null, autoAuditEnabled: false },
  };

  async function fixing(over: Record<string, unknown> = {}) {
    const h = makeService(over);
    h.projectService.get.mockReturnValue(offGithub as any);
    h.engineRun.mockResolvedValueOnce(failPayload);
    await h.svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(h.svc.get('p1', 7)?.verdict).toBe('fail'));
    h.svc.markFixing('p1', 7, 'j1');
    return h;
  }

  it('will not file findings as current when the head cannot be read', async () => {
    // Branch deleted after a merge, git momentarily unreadable, an older row
    // that never stamped a head: all mean "we cannot tell whether that fix
    // landed". Treating that as "it didn't" asserts a verdict about a commit
    // that may not exist any more, and nothing would come along to correct it.
    await fixing();
    const restarted = makeService();
    restarted.projectService.get.mockReturnValue(offGithub as any);
    restarted.headSha.value = null; // unresolvable
    await restarted.svc.reconcileStrandedAudits();
    expect(restarted.svc.get('p1', 7)?.status).toBe('error');
  });

  it('will not file findings as current when the head lookup throws', async () => {
    await fixing();
    const restarted = makeService({ resolveBranchHeadSha: vi.fn(async () => { throw new Error('git exploded'); }) });
    restarted.projectService.get.mockReturnValue(offGithub as any);
    await restarted.svc.reconcileStrandedAudits();
    expect(restarted.svc.get('p1', 7)?.status).toBe('error');
  });

  it('comes back for a fix that finished inside the age window', async () => {
    // The age gate must defer the idle event, not discard it — JobActivityMonitor
    // says nothing more about an already-idle job, so a dropped one would strand
    // the badge until the next restart.
    vi.useFakeTimers();
    try {
      const h = makeService();
      h.projectService.get.mockReturnValue(offGithub as any);
      h.engineRun.mockResolvedValueOnce(failPayload);
      await h.svc.run('p1', 7, { trigger: 'manual' });
      await vi.waitFor(() => expect(h.svc.get('p1', 7)?.verdict).toBe('fail'));
      h.svc.markFixing('p1', 7, 'j1');
      h.github.listPullRequests.mockClear();

      // The one and only idle transition, moments after the fix was dispatched.
      h.svc.maybeAuditForJob({ id: 'j1', status: 'idle', projectId: 'p1', gitBranch: 'feat/x' } as any);
      expect(h.github.listPullRequests).not.toHaveBeenCalled(); // deferred, correctly

      h.headSha.value = 'sha2';
      h.engineRun.mockResolvedValueOnce({ verdict: 'pass' as const, summary: 'fixed', issues: [] });
      await vi.advanceTimersByTimeAsync(STRANDED_FIX_MIN_AGE_MS + 2_000);
      expect(h.github.listPullRequests).toHaveBeenCalled(); // ...and returned to
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not stack a timer per idle event', async () => {
    vi.useFakeTimers();
    try {
      const h = makeService();
      h.projectService.get.mockReturnValue(offGithub as any);
      h.engineRun.mockResolvedValueOnce(failPayload);
      await h.svc.run('p1', 7, { trigger: 'manual' });
      await vi.waitFor(() => expect(h.svc.get('p1', 7)?.verdict).toBe('fail'));
      h.svc.markFixing('p1', 7, 'j1');
      h.github.listPullRequests.mockClear();

      const idle = { id: 'j1', status: 'idle', projectId: 'p1', gitBranch: 'feat/x' } as any;
      for (let i = 0; i < 5; i++) h.svc.maybeAuditForJob(idle);
      h.headSha.value = 'sha2';
      h.engineRun.mockResolvedValue({ verdict: 'pass' as const, summary: 'fixed', issues: [] });
      await vi.advanceTimersByTimeAsync(STRANDED_FIX_MIN_AGE_MS + 2_000);
      // One trigger lookup, not five.
      expect(h.github.listPullRequests.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Finding the audited PR is one GitHub read by number. It used to list the
 * repo's PRs in every state and pick one, a request that grew with every PR the
 * repo ever had (runhq-cloud: 1,700+), and the cloud API paid for that listing
 * on every audit.
 */
describe('PrAuditService — the audited PR is read by number', () => {
  it('audits a merged PR on demand without listing the repo', async () => {
    const { svc, github, pulls } = makeService();
    pulls.value = [{ ...PR, state: 'merged' as never }];
    await svc.run('p1', 7, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 7)?.status).toBe('completed'));
    expect(github.getPullRequest).toHaveBeenCalledWith(expect.anything(), 7);
    expect(github.listPullRequests).not.toHaveBeenCalled();
  });

  it('records "not found" for a number the repo has no PR for', async () => {
    const { svc } = makeService();
    await svc.run('p1', 99, { trigger: 'manual' });
    await vi.waitFor(() => expect(svc.get('p1', 99)?.status).toBe('error'));
    expect(svc.get('p1', 99)?.error).toBe('Pull request #99 not found');
  });
});
