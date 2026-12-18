import { describe, it, expect, vi } from 'vitest';
import { AutoGithubFollowupService, MAX_AUTO_FIX_ROUNDS, MAX_AUTO_RESOLVE_ROUNDS, MAX_AUTO_SYNC_BASE_ROUNDS } from './AutoGithubFollowupService.js';
import { dispatchAuditFix, dispatchResolveConflicts, type FollowupActivityRecorder } from './githubJobFollowup.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { NOTHING_PRIVATE } from '../privacy/JobPrivacy.js';
import type { BaseBranchSyncedPayload, Job, PrAudit } from '@runhq/server-protocol';

// Drive the REAL dispatch path (dispatchAuditFix / dispatchResolveConflicts run
// against these mocks — no dispatch logic is stubbed), so the caps and
// serialization guards are exercised end-to-end, not around the code under test.
function makeDeps(github: {
  autoFixEnabled?: boolean;
  autoResolveConflictsEnabled?: boolean;
  autoSyncBaseEnabled?: boolean;
}) {
  // A real job's status is PERSISTED: reopening it (which every dispatch does) moves
  // it out of `completed`, and that is exactly what the service reads back to decide
  // whether a branch is already being driven. The fake therefore has to persist it
  // too — a harness that let `getByGitBranch` keep reporting `completed` after a
  // dispatch would hide the very thing under test.
  const branchJob = {
    id: 'j1', channelId: 'c1', agentId: null, gitBranch: 'ticket-x', todoId: 'todo1',
    projectId: 'p1', status: 'completed',
  } as unknown as Job;
  const jobService = {
    get: vi.fn(() => null),
    // A snapshot, as the DB layer returns — not a live reference the reopen could
    // mutate under its own caller.
    getByGitBranch: vi.fn((_serverId: string, branch: string) => (branch === branchJob.gitBranch ? { ...branchJob } as Job : null)),
    listByTodoId: vi.fn(() => [] as Job[]),
    listByProject: vi.fn(() => [{ ...branchJob } as Job]),
    updateStatus: vi.fn((id: string, status: string) => {
      (branchJob as unknown as { status: string }).status = status; // the reopen sticks
      return { ...branchJob, id, status } as unknown as Job;
    }),
  };
  // The project's open PRs — a base-moved sweep only touches branches queued to merge.
  const githubClient = {
    listPullRequests: vi.fn(async () => [{ number: 7, headRef: 'ticket-x' } as never]),
  };
  const channelService = {
    addConversationMessage: vi.fn(),
    addChatMessage: vi.fn(() => ({ id: 'm1' })),
  };
  // workflowSvc undefined → driveCoderFollowup uses fireWidgetMessage; returning
  // a run id means "dispatched".
  const triggerRouter = {
    fireChatMessage: vi.fn(async () => 'run1'),
    fireWidgetMessage: vi.fn(async () => 'run1'),
  };
  const prAuditService = {
    get: vi.fn((_p: string, _n: number) => auditRow),
    markFixing: vi.fn(),
      markAutoFixStopped: vi.fn(() => null),
  };
  const projectService = {
    get: vi.fn(() => ({ id: 'p1', github: { defaultBranch: 'main', installationId: 5, repoOwner: 'o', repoName: 'r', ...github } })),
  };
  const conflicts = { value: true as boolean | null };
  const projectRepoService = {
    getBranchSummary: vi.fn(async () => ({ conflictsWithBase: conflicts.value })),
  };
  // The REAL bus, so `start()`'s subscriptions are exercised against the real
  // event names and payload shapes rather than a spy that would accept anything.
  const eventBus = new ServerEventBus();
  const activityRecorder: FollowupActivityRecorder = { record: vi.fn(async () => {}) };

  let auditRow: PrAudit = failingAudit();
  prAuditService.get.mockImplementation(() => auditRow);

  const svc = new AutoGithubFollowupService({
    serverId: 'ws',
    privacy: NOTHING_PRIVATE,
    jobService: jobService as never,
    channelService: channelService as never,
    todoService: { getTodoIdByBranch: () => null },
    eventBus: eventBus as never,
    triggerRouter: triggerRouter as never,
    workflowSvc: undefined,
    projectService: projectService as never,
    projectRepoService: projectRepoService as never,
    prAuditService: prAuditService as never,
    github: githubClient as never,
    activityRecorder,
  });
  /** The coder finished its round: the job is back at rest. */
  const coderFinished = () => { (branchJob as unknown as { status: string }).status = 'completed'; };
  return { svc, jobService, branchJob, coderFinished, triggerRouter, channelService, prAuditService, projectRepoService, githubClient, conflicts, activityRecorder, eventBus, setAudit: (a: PrAudit) => { auditRow = a; } };
}

function failingAudit(): PrAudit {
  return {
    id: 'pra1', projectId: 'p1', prNumber: 7, status: 'completed', verdict: 'fail',
    summary: 's', issues: [{ severity: 'major', title: 't', detail: 'd', file: null, line: null }],
    error: null, trigger: 'auto', jobId: null, headRef: 'ticket-x', model: null, createdAt: 0, updatedAt: 0,
  } as PrAudit;
}
const passingAudit = (): PrAudit => ({ ...failingAudit(), verdict: 'pass', issues: [] });
const completedJob = (): Job =>
  ({ id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'ticket-x' } as unknown as Job);

/**
 * One round of the coder actually finishing: the dispatch reopened the job, it
 * worked, and it is at rest again. Rounds MUST be separated by that — replaying a
 * completion against a job the service can see is still reopened is a repeat event,
 * not a new round, and is deliberately ignored.
 */
async function finishARound(svc: AutoGithubFollowupService, coderFinished: () => void): Promise<void> {
  coderFinished();
  await svc.onJobComplete(completedJob());
}

describe('AutoGithubFollowupService — auto-fix', () => {
  it('does nothing when autoFixEnabled is off', async () => {
    const { svc, triggerRouter, prAuditService } = makeDeps({ autoFixEnabled: false });
    await svc.onAuditChange(failingAudit());
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
    expect(prAuditService.markFixing).not.toHaveBeenCalled();
  });

  it('dispatches the fix when enabled and the audit fails with issues', async () => {
    const { svc, triggerRouter, prAuditService } = makeDeps({ autoFixEnabled: true });
    await svc.onAuditChange(failingAudit());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    expect(prAuditService.markFixing).toHaveBeenCalledWith('p1', 7, 'j1');
  });

  it('logs the auto-fix to the ticket activity feed, tagged auto', async () => {
    const { svc, activityRecorder } = makeDeps({ autoFixEnabled: true });
    await svc.onAuditChange(failingAudit());
    expect(activityRecorder.record).toHaveBeenCalledTimes(1);
    expect(activityRecorder.record).toHaveBeenCalledWith(expect.objectContaining({
      todoId: 'todo1',
      kind: 'audit_fix',
      trigger: 'auto',
      prNumber: 7,
      issueCount: 1,
    }));
  });

  it('ignores a passing audit', async () => {
    const { svc, triggerRouter } = makeDeps({ autoFixEnabled: true });
    await svc.onAuditChange(passingAudit());
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('writes no activity when the coder could not be driven (nothing actually started)', async () => {
    const { svc, triggerRouter, prAuditService, activityRecorder, branchJob } = makeDeps({ autoFixEnabled: true });
    // The run couldn't be enqueued (capacity / not a coder graph) → driveCoderFollowup
    // returns null → dispatched:false. No badge flip, no "started fixing" row.
    triggerRouter.fireWidgetMessage.mockImplementation(async () => null as unknown as string);
    await svc.onAuditChange(failingAudit());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    expect(prAuditService.markFixing).not.toHaveBeenCalled();
    expect(activityRecorder.record).not.toHaveBeenCalled();
    // …and the optimistic reopen is rolled back, so the job isn't stranded mid-flight.
    expect(branchJob.status).toBe('completed');
  });

  it('caps consecutive auto-fix rounds per PR', async () => {
    const { svc, triggerRouter, coderFinished } = makeDeps({ autoFixEnabled: true });
    // Each round: audit fails → dispatch (which reopens the job); the coder then
    // finishes and re-audits still-failing → next round.
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS + 2; i++) {
      await svc.onAuditChange(failingAudit());
      await finishARound(svc, coderFinished); // the fixed job runs and completes → guard released
    }
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_FIX_ROUNDS);
  });

  it('a passing audit resets the round budget', async () => {
    const { svc, triggerRouter, setAudit, coderFinished } = makeDeps({ autoFixEnabled: true });
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS; i++) {
      await svc.onAuditChange(failingAudit());
      await finishARound(svc, coderFinished);
    }
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_FIX_ROUNDS);
    // A pass clears the counter…
    await svc.onAuditChange(passingAudit());
    // …so a fresh regression gets its budget again.
    setAudit(failingAudit());
    await svc.onAuditChange(failingAudit());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_FIX_ROUNDS + 1);
  });

  // Two triggers landing together (the audit event plus a re-emit, say): the
  // `dispatching` mutex lets exactly ONE decision through; the other sees it in
  // flight and stands down. (Sequential duplicates don't recur in practice —
  // `markFixing` flips the audit to `fixing` after a dispatch — so the mutex only
  // has to cover the concurrent window.)
  it('serialises concurrent decisions on the same branch — dispatches once', async () => {
    const { svc, triggerRouter } = makeDeps({ autoFixEnabled: true });
    await Promise.all([svc.onAuditChange(failingAudit()), svc.onAuditChange(failingAudit())]);
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  // The coder does NOT have to be at rest for the fix to be delivered: the live
  // coder queues a message sent mid-run and acts on it once the current turn ends
  // (deliverLiveMessage keystroke-injects into the running PTY). So a `working` /
  // `needs_help` job is fixed immediately, not held back — which is exactly what
  // stops the fix stranding when the coder ends its round in one of those states
  // (e.g. conversationally waiting on the audit) and never returns to `completed`.
  it('delivers the fix even while the coder is mid-run (working)', async () => {
    const { svc, triggerRouter, prAuditService, branchJob } = makeDeps({ autoFixEnabled: true });
    (branchJob as unknown as { status: string }).status = 'working';
    await svc.onAuditChange(failingAudit());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    expect(prAuditService.markFixing).toHaveBeenCalledWith('p1', 7, 'j1');
  });

  it('delivers the fix even when the coder ended its round in needs_help', async () => {
    const { svc, triggerRouter, prAuditService, branchJob } = makeDeps({ autoFixEnabled: true });
    (branchJob as unknown as { status: string }).status = 'needs_help';
    await svc.onAuditChange(failingAudit());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    expect(prAuditService.markFixing).toHaveBeenCalledWith('p1', 7, 'j1');
  });

  // The load-bearing loop guard now that the job-status gate is gone: `markFixing`
  // flips the audit to `fixing` and re-emits it, and that re-emit must be a no-op —
  // otherwise a delivered-but-not-yet-processed fix would be re-fed to the coder on
  // every event. This is what keeps "always deliver" from looping without a busy gate.
  it('does not re-dispatch once markFixing has flipped the audit to fixing', async () => {
    const { svc, triggerRouter } = makeDeps({ autoFixEnabled: true });
    await svc.onAuditChange(failingAudit()); // dispatch → in reality markFixing → status 'fixing'
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    // The `fixing` re-emit markFixing produces (and any later one while the coder works)
    // reaches onAuditChange as a non-`completed` audit → ignored, no second work order.
    await svc.onAuditChange({ ...failingAudit(), status: 'fixing' } as PrAudit);
    await svc.onAuditChange({ ...failingAudit(), status: 'fixing' } as PrAudit);
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });
});

/**
 * When the auto-fix loop STOPS for a user-actionable reason (the round cap, or a
 * fix that pushed nothing), it used to die with only a console.log — the user saw
 * the loop go quiet and went back to fixing by hand, never told why. Surface it in
 * the ticket activity feed instead, EXACTLY ONCE per stopped episode.
 */
describe('AutoGithubFollowupService — surfaces why the auto-fix loop stopped', () => {
  const stoppedCalls = (rec: FollowupActivityRecorder) =>
    (rec.record as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter((c: unknown[]) => (c[0] as { phase?: string }).phase === 'stopped');
  const auditAt = (headSha: string): PrAudit => ({ ...failingAudit(), headSha } as PrAudit);

  it('records ONE stopped entry when the round cap is hit, and none on later re-runs', async () => {
    const { svc, activityRecorder, coderFinished } = makeDeps({ autoFixEnabled: true });
    // Drive past the cap, re-hitting the stop site several extra times.
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS + 2; i++) {
      await svc.onAuditChange(failingAudit());
      await finishARound(svc, coderFinished);
    }
    const stops = stoppedCalls(activityRecorder);
    expect(stops).toHaveLength(1);
    expect(stops[0][0]).toMatchObject({
      todoId: 'todo1', kind: 'audit_fix', phase: 'stopped', reason: 'round_cap',
      trigger: 'auto', prNumber: 7, issueCount: 1,
    });
  });

  it('records the stop on the audit itself, so the header can say auto-fix handed it over', async () => {
    const { svc, coderFinished, prAuditService } = makeDeps({ autoFixEnabled: true });
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS + 1; i++) {
      await svc.onAuditChange(failingAudit());
      await finishARound(svc, coderFinished);
    }
    expect(prAuditService.markAutoFixStopped).toHaveBeenCalledWith('p1', 7, expect.objectContaining({ reason: 'round_cap', rounds: MAX_AUTO_FIX_ROUNDS }));
  });

  it('records ONE stopped entry when the last fix pushed nothing (same head), then none', async () => {
    const { svc, activityRecorder, coderFinished } = makeDeps({ autoFixEnabled: true });
    await svc.onAuditChange(auditAt('sha1'));   // dispatch → fixedHeads = sha1
    await finishARound(svc, coderFinished);
    await svc.onAuditChange(auditAt('sha1'));   // same head → "pushed nothing" stop
    await svc.onAuditChange(auditAt('sha1'));   // re-run at the same state → deduped
    const stops = stoppedCalls(activityRecorder);
    expect(stops).toHaveLength(1);
    expect(stops[0][0]).toMatchObject({
      todoId: 'todo1', kind: 'audit_fix', phase: 'stopped', reason: 'no_changes',
      trigger: 'auto', prNumber: 7, issueCount: 1,
    });
  });

  it('a later PASS resets the stopped state so a future regression re-notifies', async () => {
    const { svc, activityRecorder, setAudit, coderFinished } = makeDeps({ autoFixEnabled: true });
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS + 1; i++) {
      await svc.onAuditChange(failingAudit());
      await finishARound(svc, coderFinished);
    }
    expect(stoppedCalls(activityRecorder)).toHaveLength(1);

    await svc.onAuditChange(passingAudit());     // audit passes → de-dup cleared

    setAudit(failingAudit());                    // a fresh regression later
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS + 1; i++) {
      await svc.onAuditChange(failingAudit());
      await finishARound(svc, coderFinished);
    }
    expect(stoppedCalls(activityRecorder)).toHaveLength(2);
  });

  it('a recorder that throws on the stop entry never breaks the fix loop', async () => {
    const { svc, activityRecorder, triggerRouter, coderFinished } = makeDeps({ autoFixEnabled: true });
    (activityRecorder.record as ReturnType<typeof vi.fn>).mockImplementation(async (e: { phase?: string }) => {
      if (e.phase === 'stopped') throw new Error('BE down');
    });
    let rejected: unknown = null;
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS + 1; i++) {
      await svc.onAuditChange(failingAudit()).catch((err) => { rejected = err; });
      await finishARound(svc, coderFinished);
    }
    expect(rejected).toBeNull();
    // The loop still dispatched its full budget — the recorder failure changed nothing.
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_FIX_ROUNDS);
  });
});

/**
 * The auto-RESOLVE loop has exactly ONE silent stop: its round cap. Like the
 * auto-fix loop, it used to die there with only a console.log — the user saw the
 * "Resolve conflicts" automation go quiet and never learned why. Surface it in the
 * ticket activity feed, EXACTLY ONCE per stopped episode, resetting when the branch
 * stops conflicting so a later re-conflict past the cap re-notifies.
 */
describe('AutoGithubFollowupService — surfaces why the auto-resolve loop stopped', () => {
  const stoppedCalls = (rec: FollowupActivityRecorder) =>
    (rec.record as unknown as ReturnType<typeof vi.fn>).mock.calls
      .filter((c: unknown[]) => (c[0] as { phase?: string }).phase === 'stopped');

  it('records ONE stopped entry when the round cap is hit, and none on later re-runs', async () => {
    const { svc, activityRecorder, coderFinished } = makeDeps({ autoResolveConflictsEnabled: true });
    // Drive past the cap, re-hitting the round-cap stop site several extra times.
    await svc.onJobComplete(completedJob());
    for (let i = 0; i < MAX_AUTO_RESOLVE_ROUNDS + 2; i++) {
      await finishARound(svc, coderFinished);
    }
    const stops = stoppedCalls(activityRecorder);
    expect(stops).toHaveLength(1);
    expect(stops[0][0]).toMatchObject({
      todoId: 'todo1', kind: 'resolve_conflicts', phase: 'stopped', reason: 'round_cap',
      trigger: 'auto', baseBranch: 'main',
    });
    // Resolve carries no findings count — the audit-fix concept doesn't apply.
    expect((stops[0][0] as { issueCount?: number }).issueCount).toBeUndefined();
  });

  it('a branch that stops conflicting resets, then re-conflicts past the cap and re-notifies', async () => {
    const { svc, activityRecorder, conflicts, coderFinished } = makeDeps({ autoResolveConflictsEnabled: true });
    await svc.onJobComplete(completedJob());
    for (let i = 0; i < MAX_AUTO_RESOLVE_ROUNDS + 1; i++) {
      await finishARound(svc, coderFinished);
    }
    expect(stoppedCalls(activityRecorder)).toHaveLength(1);

    // The branch is seen merging cleanly again → the stop de-dup resets alongside
    // the round budget.
    conflicts.value = false;
    await finishARound(svc, coderFinished);

    // A later merge makes it conflict again and blow past the cap → a fresh notify.
    conflicts.value = true;
    for (let i = 0; i < MAX_AUTO_RESOLVE_ROUNDS + 1; i++) {
      await finishARound(svc, coderFinished);
    }
    expect(stoppedCalls(activityRecorder)).toHaveLength(2);
  });

  it('a recorder that throws on the stop entry never breaks the resolve loop', async () => {
    const { svc, activityRecorder, triggerRouter, coderFinished } = makeDeps({ autoResolveConflictsEnabled: true });
    (activityRecorder.record as ReturnType<typeof vi.fn>).mockImplementation(async (e: { phase?: string }) => {
      if (e.phase === 'stopped') throw new Error('BE down');
    });
    let rejected: unknown = null;
    await svc.onJobComplete(completedJob()).catch((err) => { rejected = err; });
    for (let i = 0; i < MAX_AUTO_RESOLVE_ROUNDS + 2; i++) {
      await finishARound(svc, coderFinished).catch((err) => { rejected = err; });
    }
    expect(rejected).toBeNull();
    // The loop still dispatched its full budget — the recorder failure changed nothing.
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_RESOLVE_ROUNDS);
  });
});

describe('AutoGithubFollowupService — auto-resolve-conflicts', () => {
  it('does nothing when autoResolveConflictsEnabled is off', async () => {
    const { svc, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: false });
    await svc.onJobComplete(completedJob());
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('dispatches conflict resolution when the finished branch conflicts', async () => {
    const { svc, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    await svc.onJobComplete(completedJob());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('logs the auto conflict-resolution to the ticket activity feed, tagged auto', async () => {
    const { svc, activityRecorder } = makeDeps({ autoResolveConflictsEnabled: true });
    await svc.onJobComplete(completedJob());
    expect(activityRecorder.record).toHaveBeenCalledTimes(1);
    expect(activityRecorder.record).toHaveBeenCalledWith(expect.objectContaining({
      todoId: 'todo1',
      kind: 'resolve_conflicts',
      trigger: 'auto',
      baseBranch: 'main',
    }));
  });

  it('does nothing when the branch does not conflict', async () => {
    const { svc, triggerRouter, conflicts } = makeDeps({ autoResolveConflictsEnabled: true });
    conflicts.value = false;
    await svc.onJobComplete(completedJob());
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('ignores a non-completed job', async () => {
    const { svc, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: true });
    await svc.onJobComplete({ id: 'j1', status: 'running', projectId: 'p1', gitBranch: 'ticket-x' } as unknown as Job);
    expect(projectRepoService.getBranchSummary).not.toHaveBeenCalled();
  });

  it('caps consecutive auto-resolve rounds per branch', async () => {
    const { svc, triggerRouter, coderFinished } = makeDeps({ autoResolveConflictsEnabled: true });
    // Each round: the reopened coder runs and finishes, re-checking the (still
    // conflicting) branch. So the CAP — not the serialization — is what stops it.
    await svc.onJobComplete(completedJob());
    for (let i = 0; i < MAX_AUTO_RESOLVE_ROUNDS + 2; i++) {
      await finishARound(svc, coderFinished);
    }
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_RESOLVE_ROUNDS);
  });
});

/**
 * A conflict is BORN when the base branch moves — a sibling PR merges — not when
 * a job finishes. Job completion is in fact the moment a branch is LEAST likely
 * to conflict (the coder just rebased and pushed). With completion as the only
 * trigger, auto-resolve never fired in practice and users kept clicking the
 * "Resolve conflicts" button by hand.
 */
describe('AutoGithubFollowupService — auto-resolve when the base moves', () => {
  it('resolves branches that started conflicting because the base moved', async () => {
    const { svc, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    await svc.onBaseMoved('p1');
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('does nothing when autoResolveConflictsEnabled is off', async () => {
    const { svc, triggerRouter, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: false });
    await svc.onBaseMoved('p1');
    expect(projectRepoService.getBranchSummary).not.toHaveBeenCalled();
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('leaves branches that still merge cleanly alone', async () => {
    const { svc, triggerRouter, conflicts } = makeDeps({ autoResolveConflictsEnabled: true });
    conflicts.value = false;
    await svc.onBaseMoved('p1');
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('skips jobs that are not at rest — never reopens a coder mid-run', async () => {
    const { svc, triggerRouter, jobService, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: true });
    jobService.listByProject.mockReturnValue([
      { id: 'j1', status: 'running', projectId: 'p1', gitBranch: 'ticket-x' } as unknown as Job,
    ]);
    await svc.onBaseMoved('p1');
    expect(projectRepoService.getBranchSummary).not.toHaveBeenCalled();
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('probes each branch once even when several jobs share it', async () => {
    const { svc, jobService, projectRepoService, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    // Two jobs on one branch (a reassigned task) → one probe, one dispatch.
    jobService.listByProject.mockReturnValue([
      { id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'ticket-x' } as unknown as Job,
      { id: 'j2', status: 'completed', projectId: 'p1', gitBranch: 'ticket-x' } as unknown as Job,
    ]);
    await svc.onBaseMoved('p1');
    expect(projectRepoService.getBranchSummary).toHaveBeenCalledTimes(1);
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('does not touch a branch a follow-up is already driving', async () => {
    const { svc, triggerRouter } = makeDeps({ autoFixEnabled: true, autoResolveConflictsEnabled: true });
    await svc.onAuditChange(failingAudit()); // ticket-x is now in flight
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    await svc.onBaseMoved('p1');
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1); // no second dispatch
  });
});

/**
 * "It just repeats feeding the same issues into Claude Code": when a fix round
 * pushes no commits, the audit re-settles on the SAME findings at the SAME head.
 * Re-dispatching them is guaranteed to change nothing — it only burns a round
 * (and the owner's AI credits).
 */
describe('AutoGithubFollowupService — never re-feed findings for an unmoved head', () => {
  const auditAt = (headSha: string): PrAudit => ({ ...failingAudit(), headSha } as PrAudit);

  it('stops instead of re-dispatching identical findings at the same head', async () => {
    const { svc, triggerRouter, coderFinished } = makeDeps({ autoFixEnabled: true });
    await svc.onAuditChange(auditAt('sha1'));
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);

    // The fix round ends having pushed nothing → the audit settles back to the
    // same findings at the same head. Feeding them again is pointless. (The
    // completion genuinely releases the claim, so what stops the second dispatch is
    // the unmoved head — not a claim still being held.)
    await finishARound(svc, coderFinished);
    await svc.onAuditChange(auditAt('sha1'));
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('does dispatch again once the coder actually pushed', async () => {
    const { svc, triggerRouter, coderFinished } = makeDeps({ autoFixEnabled: true });
    await svc.onAuditChange(auditAt('sha1'));
    await finishARound(svc, coderFinished); // the fix run finishes → the branch is at rest
    await svc.onAuditChange(auditAt('sha2')); // new commits, still failing
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(2);
  });
});

// The manual "Fix issues" / "Resolve conflicts" buttons call the SAME dispatch
// core the auto service does — the only difference is `trigger: 'manual'` and a
// real sender. These assert that difference reaches the activity recorder, so
// the ticket log can distinguish a human-triggered fix from an automatic one.
describe('dispatchAuditFix / dispatchResolveConflicts — manual trigger logging', () => {
  it('logs a manual audit-fix tagged manual with the acting sender', async () => {
    const deps = makeManualDeps();
    const sender = { senderId: 'user-9', senderName: 'Ricos' };
    const outcome = await dispatchAuditFix(deps, { projectId: 'p1', prNumber: 7, sender, trigger: 'manual', actingUserId: 'user-9' });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.activityRecorder.record).toHaveBeenCalledWith(expect.objectContaining({
      todoId: 'todo1',
      kind: 'audit_fix',
      trigger: 'manual',
      sender,
      issueCount: 1,
    }));
  });

  it('logs a manual conflict-resolution tagged manual', async () => {
    const deps = makeManualDeps();
    const sender = { senderId: 'user-9', senderName: 'Ricos' };
    const outcome = await dispatchResolveConflicts(deps, { prNumber: 7, branch: 'ticket-x', baseBranch: 'main', sender, trigger: 'manual', actingUserId: 'user-9' });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.activityRecorder.record).toHaveBeenCalledWith(expect.objectContaining({
      todoId: 'todo1',
      kind: 'resolve_conflicts',
      trigger: 'manual',
      sender,
      baseBranch: 'main',
    }));
  });
});

/** The plain GithubFollowupDeps (+ prAuditService + recorder) the manual routes assemble. */
function makeManualDeps(opts: {
  /** The live status of the job on the branch. A job under a follow-up is reopened,
   *  so anything other than 'completed' means a run is already driving it. */
  jobStatus?: string;
  /** null = nothing on the branch any more, forcing the audit.jobId fallback. */
  branchJob?: Job | null;
  recordedJob?: Job | null;
} = {}) {
  const branchJob: Job | null = 'branchJob' in opts
    ? opts.branchJob ?? null
    : ({ id: 'j1', channelId: 'c1', agentId: null, gitBranch: 'ticket-x', todoId: 'todo1', projectId: 'p1', status: opts.jobStatus ?? 'completed' } as unknown as Job);
  const recordedJob = opts.recordedJob ?? null;
  const activityRecorder: FollowupActivityRecorder = { record: vi.fn(async () => {}) };
  const triggerRouter = { fireChatMessage: vi.fn(async () => 'run1'), fireWidgetMessage: vi.fn(async () => 'run1') };
  return {
    serverId: 'ws',
    privacy: NOTHING_PRIVATE,
    jobService: {
      get: vi.fn((id: string) => (recordedJob && recordedJob.id === id ? recordedJob : null)),
      getByGitBranch: vi.fn(() => branchJob),
      listByTodoId: vi.fn(() => [] as Job[]),
      updateStatus: vi.fn((id: string) => ({ ...(branchJob ?? recordedJob), id, status: 'idle' } as unknown as Job)),
    } as never,
    channelService: { addConversationMessage: vi.fn(), addChatMessage: vi.fn(() => ({ id: 'm1' })) } as never,
    todoService: { getTodoIdByBranch: () => null },
    eventBus: { emit: vi.fn() } as never,
    triggerRouter: triggerRouter as never,
    workflowSvc: undefined,
    prAuditService: {
      get: vi.fn(() => ({ ...failingAudit(), jobId: recordedJob?.id ?? null })),
      markFixing: vi.fn(),
    } as never,
    activityRecorder,
    /** The same spy as `triggerRouter`, kept typed so assertions can read it. */
    router: triggerRouter,
  };
}

/**
 * The subscriptions in `start()`, against the REAL ServerEventBus and the real
 * event names/payloads `server.ts` emits. The service logic above is exercised by
 * calling its methods directly; that proves nothing about whether the events ever
 * ARRIVE. Both fixes in this file hang off exactly that: auto-resolve is now
 * driven by `branch-status:invalidated`, and a wrong event name or payload shape
 * would silently restore the "the loop never runs" bug the unit tests cannot see.
 */
describe('AutoGithubFollowupService — event wiring (real ServerEventBus)', () => {
  it('drives conflict resolution from a real branch-status:invalidated base move', async () => {
    const { svc, triggerRouter, eventBus } = makeDeps({ autoResolveConflictsEnabled: true });
    svc.start();

    // Exactly what repo.ts emits after a PR merges and the local base is re-synced.
    eventBus.emit('branch-status:invalidated', { projectId: 'p1', branches: null });
    await vi.waitFor(() => expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1));
  });

  it('ignores a branch-status:invalidated that names branches (a ref deletion, not a base move)', async () => {
    const { svc, projectRepoService, eventBus } = makeDeps({ autoResolveConflictsEnabled: true });
    svc.start();

    eventBus.emit('branch-status:invalidated', { projectId: 'p1', branches: ['ticket-gone'] });
    await new Promise((r) => setTimeout(r, 20));
    expect(projectRepoService.getBranchSummary).not.toHaveBeenCalled();
  });

  it('drives the fix from a real pr-audit:change, and conflict resolution from a real job:change', async () => {
    const { svc, triggerRouter, eventBus, coderFinished } = makeDeps({ autoFixEnabled: true, autoResolveConflictsEnabled: true });
    svc.start();

    eventBus.emit('pr-audit:change', failingAudit());
    await vi.waitFor(() => expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1));
    // Let the dispatch finish claiming the branch. (A completion arriving while the
    // dispatch is still starting its run is correctly ignored — it cannot be the
    // completion of a run that has not started.)
    await new Promise((r) => setTimeout(r, 20));

    // The fix job completes; its branch still conflicts → the resolve follows.
    coderFinished();
    eventBus.emit('job:change', completedJob(), 'updated');
    await vi.waitFor(() => expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(2));
  });
});

/**
 * Guards found by an adversarial review of the base-moved sweep. A base move makes
 * EVERY stale branch in the project conflict at once, so this trigger is the one
 * place where a missing bound turns into "reopen half the workspace's coders and
 * bill the owner for it".
 */
describe('AutoGithubFollowupService — base-moved sweep is bounded', () => {
  it('only touches branches with an OPEN pull request, not abandoned ones', async () => {
    const { svc, jobService, githubClient, triggerRouter, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: true });
    // `ticket-dead` conflicts too, but nothing is trying to merge it.
    jobService.listByProject.mockReturnValue([
      { id: 'j1', status: 'completed', projectId: 'p1', gitBranch: 'ticket-x' } as unknown as Job,
      { id: 'j2', status: 'completed', projectId: 'p1', gitBranch: 'ticket-dead' } as unknown as Job,
    ]);
    githubClient.listPullRequests.mockResolvedValue([{ number: 7, headRef: 'ticket-x' } as never]);

    await svc.onBaseMoved('p1');

    expect(projectRepoService.getBranchSummary).toHaveBeenCalledTimes(1);
    expect(projectRepoService.getBranchSummary).toHaveBeenCalledWith('p1', 'ticket-x', expect.anything());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('stands down entirely when the open-PR list cannot be fetched (never guesses with the owner\'s credits)', async () => {
    const { svc, githubClient, triggerRouter, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: true });
    githubClient.listPullRequests.mockRejectedValue(new Error('GitHub 503'));
    await svc.onBaseMoved('p1');
    expect(projectRepoService.getBranchSummary).not.toHaveBeenCalled();
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('two merges landing together dispatch ONCE — the branch is reserved across the probe', async () => {
    const { svc, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    // Concurrent sweeps: both pass the guard if it only *tests* inFlight instead of
    // reserving it, and the same job gets two conflicting work orders.
    await Promise.all([svc.onBaseMoved('p1'), svc.onBaseMoved('p1')]);
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('a probed-but-clean branch is not left reserved forever', async () => {
    const { svc, conflicts, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    conflicts.value = false;
    await svc.onBaseMoved('p1');          // reserves, finds no conflict, must release
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();

    conflicts.value = true;               // a later merge makes it conflict for real
    await svc.onBaseMoved('p1');
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });
});

/**
 * Nothing is held across a coder run, so nothing can be leaked. What stops a branch
 * being driven twice is the branch's own job: a follow-up REOPENS it, so a job under
 * one is not `completed` — and every trigger only ever acts on a `completed` job.
 * These pin that down, because the failure it replaces (an in-memory lease that had
 * to be handed back exactly once, by an event that might never arrive) silently
 * switched the automation off for a branch, which is the very complaint being fixed.
 */
describe('AutoGithubFollowupService — a branch already being driven is never re-driven', () => {
  it('ignores a repeat of the completion that started the round', async () => {
    const { svc, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    const done = completedJob();
    await svc.onJobComplete(done);              // dispatch → the job is reopened
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);

    // One completion emits several job:change events. The repeats find the job no
    // longer at rest, which is the truth, not a flag someone had to remember to set.
    await svc.onJobComplete(done);
    await svc.onJobComplete(done);
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('another job completing on the branch cannot barge in on a live run', async () => {
    const { svc, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    await svc.onJobComplete(completedJob());    // j1 is now being driven
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);

    // A different job on the same branch completes. The branch's coder is still
    // working, so nothing may be dispatched onto it.
    await svc.onJobComplete({ id: 'j-old', status: 'completed', projectId: 'p1', gitBranch: 'ticket-x' } as unknown as Job);
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('two merges landing together dispatch ONCE', async () => {
    const { svc, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    await Promise.all([svc.onBaseMoved('p1'), svc.onBaseMoved('p1')]);
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('a run that never started leaves the branch free for the next trigger', async () => {
    const { svc, triggerRouter, branchJob } = makeDeps({ autoResolveConflictsEnabled: true });
    // The coder couldn't be enqueued (at the run cap / not a coder graph). The
    // dispatch had already reopened the job, and NOTHING will ever complete it — so
    // unless the reopen is rolled back, the job sits `idle` forever and every future
    // automatic trigger (all of which require a COMPLETED job) silently does nothing.
    // Deliberately no external "coder finished" nudge here: that would mask exactly
    // the state under test.
    triggerRouter.fireWidgetMessage.mockImplementationOnce(async () => null as unknown as string);
    await svc.onJobComplete(completedJob());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    expect(branchJob.status).toBe('completed'); // put back, not stranded at 'idle'

    await svc.onJobComplete(completedJob());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(2);
  });

  it('a probed-but-clean branch is not frozen out of future triggers', async () => {
    const { svc, conflicts, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    conflicts.value = false;
    await svc.onJobComplete(completedJob());     // probed, no conflict, nothing dispatched
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();

    conflicts.value = true;                      // a later merge makes it conflict for real
    await svc.onBaseMoved('p1');
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('declines an auto-fix with no head branch rather than driving a job blind', async () => {
    const { svc, triggerRouter } = makeDeps({ autoFixEnabled: true });
    await svc.onAuditChange({ ...failingAudit(), headRef: null } as PrAudit);
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();

    // …and the PR is not poisoned: a normal audit still dispatches.
    await svc.onAuditChange(failingAudit());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });
});

describe('AutoGithubFollowupService — the follow-up round keeps the PR’s own base', () => {
  it('re-probes against the PR’s base on completion, not the project default', async () => {
    const { svc, githubClient, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: true });
    githubClient.listPullRequests.mockResolvedValue([
      { number: 7, headRef: 'ticket-x', baseRef: 'release/1.0' } as never,
    ]);
    // The round the base-moved sweep started targeted release/1.0. If completion
    // re-probes against `main`, the branch reads clean, its round budget resets, and
    // the conflict the coder was sent to fix is never re-checked.
    await svc.onJobComplete(completedJob());
    expect(projectRepoService.getBranchSummary).toHaveBeenCalledWith('p1', 'ticket-x', { baseBranch: 'release/1.0' });
  });

  it('picks the default-branch PR when a head carries several open PRs', async () => {
    const { svc, githubClient, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: true });
    // One branch, two open PRs. Rebasing can only target one — the choice must not
    // depend on GitHub's list ordering.
    githubClient.listPullRequests.mockResolvedValue([
      { number: 7, headRef: 'ticket-x', baseRef: 'release/1.0' } as never,
      { number: 8, headRef: 'ticket-x', baseRef: 'main' } as never,
    ]);
    await svc.onBaseMoved('p1');
    expect(projectRepoService.getBranchSummary).toHaveBeenCalledWith('p1', 'ticket-x', { baseBranch: 'main' });
  });
});

describe('AutoGithubFollowupService — a GitHub outage never guesses the base', () => {
  it('stands down on completion rather than probing against the wrong base', async () => {
    const { svc, githubClient, projectRepoService, triggerRouter } = makeDeps({ autoResolveConflictsEnabled: true });
    githubClient.listPullRequests.mockRejectedValue(new Error('GitHub 503'));
    // Guessing the project default here would re-probe a release/1.0 branch against
    // main, read it as clean, and reset its round budget on a live conflict.
    await svc.onJobComplete(completedJob());
    expect(projectRepoService.getBranchSummary).not.toHaveBeenCalled();
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('a branch with no open PR still uses the project default on completion', async () => {
    const { svc, githubClient, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: true });
    githubClient.listPullRequests.mockResolvedValue([]); // list worked; this branch just has no PR
    await svc.onJobComplete(completedJob());
    expect(projectRepoService.getBranchSummary).toHaveBeenCalledWith('p1', 'ticket-x', { baseBranch: 'main' });
  });

  it('picks the lowest-numbered PR when a head has several, none on the default branch', async () => {
    const { svc, githubClient, projectRepoService } = makeDeps({ autoResolveConflictsEnabled: true });
    // API order must not decide which base a rebase targets.
    githubClient.listPullRequests.mockResolvedValue([
      { number: 9, headRef: 'ticket-x', baseRef: 'release/2.0' } as never,
      { number: 4, headRef: 'ticket-x', baseRef: 'release/1.0' } as never,
    ]);
    await svc.onBaseMoved('p1');
    expect(projectRepoService.getBranchSummary).toHaveBeenCalledWith('p1', 'ticket-x', { baseBranch: 'release/1.0' });
  });
});

/**
 * The authoritative "is this branch already being driven?" check lives in the shared
 * dispatch core, on the job it actually RESOLVES — not on a job the caller looked up
 * separately. `resolveFollowupJob` has fallbacks (the audit's recorded jobId, the
 * task's jobs) that a caller-side lookup does not model, so checking one job and
 * driving another is how the two drift apart.
 */
describe('dispatchAuditFix / dispatchResolveConflicts — the at-rest gate is on the job actually driven', () => {
  it('an AUTO fix DELIVERS to a job that is mid-run — the coder queues it', async () => {
    const deps = makeManualDeps({ jobStatus: 'working' });
    const outcome = await dispatchAuditFix(deps, {
      projectId: 'p1', prNumber: 7, sender: { senderId: 'system', senderName: 'Audit' }, trigger: 'auto', actingUserId: null,
    });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.router.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('an AUTO resolve refuses a job a run is already driving', async () => {
    const deps = makeManualDeps({ jobStatus: 'working' });
    const outcome = await dispatchResolveConflicts(deps, {
      projectId: 'p1', prNumber: 7, branch: 'ticket-x', baseBranch: 'main',
      sender: { senderId: 'system', senderName: 'RunHQ' }, trigger: 'auto', actingUserId: null,
    });
    expect(outcome.kind).toBe('busy');
    expect(deps.router.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('a MANUAL press still drives it — a human asking is a deliberate choice', async () => {
    const deps = makeManualDeps({ jobStatus: 'working' });
    const outcome = await dispatchAuditFix(deps, {
      projectId: 'p1', prNumber: 7, sender: { senderId: 'u9', senderName: 'Ricos' }, trigger: 'manual', actingUserId: 'user-9',
    });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.router.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  // The AUTO fix delivers to a `needs_help` job too. A coder that ended its round
  // conversationally waiting ("did the audit catch it?") reads as `needs_help` and
  // never returns to `completed`; holding the fix for `completed` stranded it. The
  // findings are queued into the live coder, which picks them up when it resumes —
  // and a failing audit only exists once the round was marked ready, so there is no
  // genuine task-blocking question to hijack.
  it('an AUTO fix DELIVERS to a needs_help job (queued, not stranded)', async () => {
    const deps = makeManualDeps({ jobStatus: 'needs_help' });
    const outcome = await dispatchAuditFix(deps, {
      projectId: 'p1', prNumber: 7, sender: { senderId: 'system', senderName: 'Audit' }, trigger: 'auto', actingUserId: null,
    });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.router.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('a MANUAL fix also drives a needs_help job', async () => {
    const deps = makeManualDeps({ jobStatus: 'needs_help' });
    const outcome = await dispatchAuditFix(deps, {
      projectId: 'p1', prNumber: 7, sender: { senderId: 'u9', senderName: 'Ricos' }, trigger: 'manual', actingUserId: 'user-9',
    });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.router.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('an AUTO fix DELIVERS to a running job — the CLI queues the message', async () => {
    const deps = makeManualDeps({ jobStatus: 'running' });
    const outcome = await dispatchAuditFix(deps, {
      projectId: 'p1', prNumber: 7, sender: { senderId: 'system', senderName: 'Audit' }, trigger: 'auto', actingUserId: null,
    });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.router.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });

  it('an AUTO fix still reaches a job only the audit’s recorded jobId can find', async () => {
    // Nothing on the branch any more; resolveFollowupJob falls back to audit.jobId.
    // A caller-side `getByGitBranch` check would have seen null and silently declined.
    const deps = makeManualDeps({ branchJob: null, recordedJob: { id: 'rec', channelId: 'rc', agentId: null, gitBranch: 'ticket-x', todoId: 'todo1', projectId: 'p1', status: 'completed' } as unknown as Job });
    const outcome = await dispatchAuditFix(deps, {
      projectId: 'p1', prNumber: 7, sender: { senderId: 'system', senderName: 'Audit' }, trigger: 'auto', actingUserId: null,
    });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.router.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });
});

/**
 * The rollback of a failed dispatch restores the job to `completed` and emits it.
 * That event is indistinguishable from a real coder completion — so if the service
 * consumes its OWN rollback, a job that can never be driven (not a coder graph, or a
 * server pinned at its run cap) drives an endless retry loop: probe git, dispatch,
 * fail, roll back, emit, probe git… stacking duplicate work orders in the channel
 * and burning the owner's credits. Driven through the REAL event bus, because the
 * loop only exists once the emit is actually wired to the handler.
 */
describe('AutoGithubFollowupService — a failed dispatch does not retrigger itself', () => {
  it('one failed auto-resolve = exactly one attempt, no recursion', async () => {
    const { svc, triggerRouter, channelService, projectRepoService, eventBus, branchJob } =
      makeDeps({ autoResolveConflictsEnabled: true });
    svc.start();
    // This job can never be driven — every attempt fails the same way.
    triggerRouter.fireWidgetMessage.mockResolvedValue(null as unknown as string);

    eventBus.emit('job:change', completedJob(), 'updated');
    await new Promise((r) => setTimeout(r, 50));

    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    expect(channelService.addChatMessage).toHaveBeenCalledTimes(1); // one work order, not a pile
    expect(projectRepoService.getBranchSummary).toHaveBeenCalledTimes(1);
    expect(branchJob.status).toBe('completed'); // rolled back, so a LATER trigger can retry
  });

  it('one failed auto-fix = exactly one attempt, no recursion', async () => {
    const { svc, triggerRouter, channelService, eventBus } = makeDeps({ autoFixEnabled: true });
    svc.start();
    triggerRouter.fireWidgetMessage.mockResolvedValue(null as unknown as string);

    eventBus.emit('pr-audit:change', failingAudit());
    await new Promise((r) => setTimeout(r, 50));

    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    expect(channelService.addChatMessage).toHaveBeenCalledTimes(1);
  });
});

/**
 * A job that can NEVER be driven (not a coder graph; a server pinned at its run cap)
 * is re-attempted by every future trigger — and `onBaseMoved` fires after every merge
 * in the project. If only successes counted against the round cap, the cap would
 * never engage for precisely the failure most likely to be permanent, and each merge
 * would cost a git probe, a GitHub call, and another work order stacked into the chat.
 */
describe('AutoGithubFollowupService — an attempt that cannot start still costs a round', () => {
  it('stops auto-resolving a branch whose coder can never be driven', async () => {
    const { svc, triggerRouter, channelService, coderFinished } = makeDeps({ autoResolveConflictsEnabled: true });
    triggerRouter.fireWidgetMessage.mockResolvedValue(null as unknown as string);

    // Every merge in the project re-evaluates the branch. It still conflicts, and the
    // coder still can't be driven.
    for (let i = 0; i < MAX_AUTO_RESOLVE_ROUNDS + 3; i++) {
      await svc.onBaseMoved('p1');
      coderFinished(); // the rollback already restored it; keep the branch at rest
    }

    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_RESOLVE_ROUNDS);
    expect(channelService.addChatMessage).toHaveBeenCalledTimes(MAX_AUTO_RESOLVE_ROUNDS);
  });

  it('a clean branch releases the budget again', async () => {
    const { svc, triggerRouter, conflicts, coderFinished } = makeDeps({ autoResolveConflictsEnabled: true });
    triggerRouter.fireWidgetMessage.mockResolvedValue(null as unknown as string);
    for (let i = 0; i < MAX_AUTO_RESOLVE_ROUNDS; i++) {
      await svc.onBaseMoved('p1');
      coderFinished();
    }
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_RESOLVE_ROUNDS);

    // Someone resolves it by hand → the branch is seen clean → the budget resets…
    conflicts.value = false;
    await svc.onBaseMoved('p1');

    // …so a NEW conflict later still gets its full budget.
    conflicts.value = true;
    triggerRouter.fireWidgetMessage.mockResolvedValue('run1');
    await svc.onBaseMoved('p1');
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_RESOLVE_ROUNDS + 1);
  });

  it('stops auto-fixing a PR whose coder can never be driven', async () => {
    const { svc, triggerRouter, coderFinished } = makeDeps({ autoFixEnabled: true });
    triggerRouter.fireWidgetMessage.mockResolvedValue(null as unknown as string);
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS + 3; i++) {
      await svc.onAuditChange(failingAudit());
      coderFinished();
    }
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_FIX_ROUNDS);
  });
});

describe('AutoGithubFollowupService — auto-sync the local base after a merge', () => {
  const refused = (over: Partial<BaseBranchSyncedPayload> = {}): BaseBranchSyncedPayload => ({
    projectId: 'p1',
    trigger: 'pr_merged',
    branch: 'ticket-x',
    sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['a.php'] } as BaseBranchSyncedPayload['sync'],
    ...over,
  });

  it('does nothing when autoSyncBaseEnabled is off', async () => {
    const { svc, triggerRouter } = makeDeps({ autoSyncBaseEnabled: false });
    await svc.onBaseSynced(refused());
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('hands a refused fast-forward to the merged job — the "Sync in a job" work order — and logs it', async () => {
    const { svc, triggerRouter, channelService, activityRecorder, jobService } = makeDeps({ autoSyncBaseEnabled: true });
    await svc.onBaseSynced(refused());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1);
    expect(jobService.updateStatus).toHaveBeenCalledWith('j1', 'idle', expect.objectContaining({ statusSummary: 'Reopened to sync local main with origin' }));
    const [, , , content] = channelService.addChatMessage.mock.calls[0] as unknown as [string, string, string, string];
    expect(content).toContain('local `main` is out of sync');
    expect(activityRecorder.record).toHaveBeenCalledWith(expect.objectContaining({ kind: 'base_sync', trigger: 'auto', todoId: 'todo1', baseBranch: 'main' }));
  });

  it('is driven by the real base-branch:synced event', async () => {
    const { svc, triggerRouter, eventBus } = makeDeps({ autoSyncBaseEnabled: true });
    svc.start();
    eventBus.emit('base-branch:synced', refused());
    await vi.waitFor(() => expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(1));
  });

  it('never guesses a coder for a move no merge names (push / boot), nor for a fetch failure', async () => {
    const { svc, triggerRouter } = makeDeps({ autoSyncBaseEnabled: true });
    await svc.onBaseSynced(refused({ trigger: 'push', branch: null }));
    await svc.onBaseSynced(refused({ trigger: 'boot', branch: null }));
    await svc.onBaseSynced(refused({ sync: { baseBranch: 'main', outcome: 'fetch_failed' } as BaseBranchSyncedPayload['sync'] }));
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('stands down while the merged job is mid-run', async () => {
    const { svc, triggerRouter, branchJob } = makeDeps({ autoSyncBaseEnabled: true });
    (branchJob as unknown as { status: string }).status = 'working';
    await svc.onBaseSynced(refused());
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it(`stops after ${MAX_AUTO_SYNC_BASE_ROUNDS} rounds with ONE stopped row, and a current base resets the budget`, async () => {
    const { svc, triggerRouter, activityRecorder, coderFinished } = makeDeps({ autoSyncBaseEnabled: true });
    for (let i = 0; i < MAX_AUTO_SYNC_BASE_ROUNDS + 2; i++) {
      coderFinished();
      await svc.onBaseSynced(refused());
    }
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_SYNC_BASE_ROUNDS);
    const stopped = vi.mocked(activityRecorder.record).mock.calls.filter(([e]) => e.phase === 'stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0][0]).toMatchObject({ kind: 'base_sync', reason: 'round_cap' });

    await svc.onBaseSynced(refused({ sync: { baseBranch: 'main', outcome: 'fast_forwarded' } as BaseBranchSyncedPayload['sync'] }));
    coderFinished();
    await svc.onBaseSynced(refused());
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_SYNC_BASE_ROUNDS + 1);
  });
});

/**
 * A person ending a job's session lands it on `completed` — the very status every
 * automatic follow-up reads as "at rest, safe to drive". Without a record that a
 * person ended it, the `closed` job:change that End session emits came straight back
 * here, found the branch still conflicting, and reopened the job with a fresh work
 * order: the job vanished from the sidebar, reappeared a second later, and the
 * conflict instructions were pasted into it again on every End session.
 */
describe('AutoGithubFollowupService — a session a person ended is never reopened automatically', () => {
  const ENDED_AT = 1_700_000_000_000;
  const endedDeps = (github: Parameters<typeof makeDeps>[0]) => {
    const deps = makeDeps(github);
    (deps.branchJob as unknown as { endedAt: number }).endedAt = ENDED_AT;
    return deps;
  };
  const stoppedRows = (rec: FollowupActivityRecorder) =>
    vi.mocked(rec.record).mock.calls.map(([e]) => e).filter((e) => e.phase === 'stopped');

  it('End session on a conflicting branch does not reopen the job, and says why ONCE', async () => {
    const { svc, triggerRouter, jobService, eventBus, activityRecorder, branchJob } = endedDeps({ autoResolveConflictsEnabled: true });
    svc.start();
    for (let i = 0; i < 3; i++) {
      eventBus.emit('job:change', { ...branchJob } as Job, 'closed');
      await new Promise((r) => setTimeout(r, 0));
      await svc.onJobComplete({ ...branchJob } as Job);
    }
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
    expect(jobService.updateStatus).not.toHaveBeenCalled();
    const stops = stoppedRows(activityRecorder);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ kind: 'resolve_conflicts', reason: 'session_ended', baseBranch: 'main', todoId: 'todo1' });
  });

  it('a base move does not reopen an ended job either', async () => {
    const { svc, triggerRouter } = endedDeps({ autoResolveConflictsEnabled: true });
    await svc.onBaseMoved('p1');
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
  });

  it('a failing audit does not reopen an ended job, and costs no round', async () => {
    const { svc, triggerRouter, activityRecorder, branchJob } = endedDeps({ autoFixEnabled: true });
    await svc.onAuditChange(failingAudit());
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
    expect(stoppedRows(activityRecorder)).toEqual([expect.objectContaining({ kind: 'audit_fix', reason: 'session_ended', issueCount: 1 })]);

    // The person starts the session again: the loop is theirs to have back, with its full budget.
    (branchJob as unknown as { endedAt: number | null }).endedAt = null;
    for (let i = 0; i < MAX_AUTO_FIX_ROUNDS; i++) {
      await svc.onAuditChange({ ...failingAudit(), headSha: `h${i}` } as PrAudit);
    }
    expect(triggerRouter.fireWidgetMessage).toHaveBeenCalledTimes(MAX_AUTO_FIX_ROUNDS);
  });

  it('a refused local-base sync does not reopen an ended job', async () => {
    const { svc, triggerRouter, activityRecorder } = endedDeps({ autoSyncBaseEnabled: true });
    await svc.onBaseSynced({
      projectId: 'p1', trigger: 'pr_merged', branch: 'ticket-x',
      sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['a.php'] } as BaseBranchSyncedPayload['sync'],
    });
    expect(triggerRouter.fireWidgetMessage).not.toHaveBeenCalled();
    expect(stoppedRows(activityRecorder)).toEqual([expect.objectContaining({ kind: 'base_sync', reason: 'session_ended' })]);
  });

  it('a person pressing the button still drives the ended job — it is their call', async () => {
    const deps = makeManualDeps();
    (deps.jobService as unknown as { getByGitBranch: ReturnType<typeof vi.fn> }).getByGitBranch.mockReturnValue(
      { id: 'j1', channelId: 'c1', agentId: null, gitBranch: 'ticket-x', todoId: 'todo1', projectId: 'p1', status: 'completed', endedAt: ENDED_AT } as unknown as Job,
    );
    const sender = { senderId: 'user-9', senderName: 'Ricos' };
    const outcome = await dispatchResolveConflicts(deps, { prNumber: 7, branch: 'ticket-x', baseBranch: 'main', sender, trigger: 'manual', actingUserId: 'user-9' });
    expect(outcome.kind).toBe('dispatched');
    expect(deps.router.fireWidgetMessage).toHaveBeenCalledTimes(1);
  });
});
