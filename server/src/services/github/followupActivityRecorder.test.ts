import { describe, it, expect, vi } from 'vitest';
import { createFollowupActivityRecorder } from './followupActivityRecorder.js';
import type { FollowupActivityEvent } from './githubJobFollowup.js';

function makeRecorder(canonicalTaskId: string | null = 'ct-1') {
  const executionStates = {
    getCanonicalTaskExecutionStateByTodoId: vi.fn(() =>
      canonicalTaskId ? { canonicalTaskId } : null,
    ),
  };
  const canonicalTaskApi = {
    addActivity: vi.fn(async (taskId: string, body: Record<string, unknown>) => ({
      id: 'act-1',
      taskId,
      type: body.type as string,
      content: (body.content as string) ?? null,
      metadata: (body.metadata as Record<string, unknown>) ?? null,
      attachments: [],
      createdById: (body.createdById as string) ?? null,
      createdByName: (body.createdByName as string) ?? null,
      createdByType: body.createdByType as string,
      createdAt: new Date(0).toISOString(),
    })),
  };
  const eventBus = { emit: vi.fn() };
  const recorder = createFollowupActivityRecorder({ executionStates, canonicalTaskApi: canonicalTaskApi as never, eventBus });
  return { recorder, executionStates, canonicalTaskApi, eventBus };
}

const auditFix = (over: Partial<FollowupActivityEvent> = {}): FollowupActivityEvent => ({
  todoId: 'todo1', kind: 'audit_fix', trigger: 'auto',
  sender: { senderId: 'system', senderName: 'Audit' }, prNumber: 7, branch: 'ticket-x', issueCount: 3,
  ...over,
});

/** The auto loop giving up on a PR and handing it back for manual review. */
const stopped = (over: Partial<FollowupActivityEvent> = {}): FollowupActivityEvent => ({
  todoId: 'todo1', kind: 'audit_fix', trigger: 'auto', phase: 'stopped', reason: 'round_cap',
  sender: { senderId: 'system', senderName: 'RunHQ' }, prNumber: 7, branch: 'ticket-x', issueCount: 5,
  ...over,
});

describe('createFollowupActivityRecorder', () => {
  it('writes a coder_followup activity on the resolved canonical task', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder('ct-42');
    await recorder.record(auditFix());
    expect(canonicalTaskApi.addActivity).toHaveBeenCalledTimes(1);
    const [taskId, body] = canonicalTaskApi.addActivity.mock.calls[0];
    expect(taskId).toBe('ct-42');
    expect(body.type).toBe('coder_followup');
    expect(body.metadata).toMatchObject({ kind: 'audit_fix', trigger: 'auto', prNumber: 7, issueCount: 3 });
  });

  it('auto trigger reads as "Automatically …", audit findings pluralized', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(auditFix({ issueCount: 3 }));
    expect(canonicalTaskApi.addActivity.mock.calls[0][1].content).toBe('Automatically started fixing 3 audit findings');
    expect(canonicalTaskApi.addActivity.mock.calls[0][1].createdByType).toBe('system');
  });

  it('a single finding is singular', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(auditFix({ issueCount: 1 }));
    expect(canonicalTaskApi.addActivity.mock.calls[0][1].content).toBe('Automatically started fixing 1 audit finding');
  });

  it('manual trigger names the actor and is attributed to that member', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(auditFix({ trigger: 'manual', sender: { senderId: 'u1', senderName: 'Ricos' } }));
    const body = canonicalTaskApi.addActivity.mock.calls[0][1];
    expect(body.content).toBe('Ricos manually started fixing 3 audit findings');
    expect(body.createdByType).toBe('member');
    expect(body.createdById).toBe('u1');
  });

  it('conflict resolution names the base branch', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record({
      todoId: 'todo1', kind: 'resolve_conflicts', trigger: 'auto',
      sender: { senderId: 'system', senderName: 'RunHQ' }, prNumber: null, branch: 'ticket-x', baseBranch: 'main',
    });
    const body = canonicalTaskApi.addActivity.mock.calls[0][1];
    expect(body.content).toBe('Automatically started resolving merge conflicts with main');
    expect(body.metadata).toMatchObject({ kind: 'resolve_conflicts', trigger: 'auto', baseBranch: 'main' });
  });

  it('emits activity:created for a live ticket-log update', async () => {
    const { recorder, eventBus } = makeRecorder('ct-9');
    await recorder.record(auditFix());
    expect(eventBus.emit).toHaveBeenCalledWith('activity:created', expect.objectContaining({
      id: 'act-1', todoId: 'ct-9', type: 'coder_followup',
    }));
  });

  it('skips (no throw) when the todo has no canonical task', async () => {
    const { recorder, canonicalTaskApi, eventBus } = makeRecorder(null);
    await expect(recorder.record(auditFix())).resolves.toBeUndefined();
    expect(canonicalTaskApi.addActivity).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('swallows a write failure — logging never blocks the fix', async () => {
    const { recorder, canonicalTaskApi, eventBus } = makeRecorder();
    canonicalTaskApi.addActivity.mockRejectedValueOnce(new Error('BE down'));
    await expect(recorder.record(auditFix())).resolves.toBeUndefined();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('a started entry carries no stopped-phase metadata (byte-identical to before)', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(auditFix());
    const meta = canonicalTaskApi.addActivity.mock.calls[0][1].metadata as Record<string, unknown>;
    expect(meta).not.toHaveProperty('phase');
    expect(meta).not.toHaveProperty('reason');
  });

  it('a round-cap stop reads "Auto-fix stopped after N rounds", tagging phase + reason', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(stopped({ reason: 'round_cap', issueCount: 5 }));
    const body = canonicalTaskApi.addActivity.mock.calls[0][1];
    expect(body.content).toBe('Auto-fix stopped after 3 rounds — 5 findings still need manual review');
    expect(body.metadata).toMatchObject({ kind: 'audit_fix', phase: 'stopped', reason: 'round_cap', issueCount: 5 });
    expect(body.createdByType).toBe('system');
  });

  it('a no-changes stop reads "the last fix made no changes"', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(stopped({ reason: 'no_changes', issueCount: 5 }));
    expect(canonicalTaskApi.addActivity.mock.calls[0][1].content).toBe(
      'Auto-fix stopped: the last fix made no changes — 5 findings still need manual review',
    );
  });

  it('a single remaining finding is singular ("1 finding … needs")', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(stopped({ reason: 'round_cap', issueCount: 1 }));
    expect(canonicalTaskApi.addActivity.mock.calls[0][1].content).toBe(
      'Auto-fix stopped after 3 rounds — 1 finding still needs manual review',
    );
  });

  // The auto-RESOLVE loop's only silent stop is its round cap. Its "stopped" row must
  // read in conflict terms, not findings terms, and never render a findings count.
  const resolveStopped = (over: Partial<FollowupActivityEvent> = {}): FollowupActivityEvent => ({
    todoId: 'todo1', kind: 'resolve_conflicts', trigger: 'auto', phase: 'stopped', reason: 'round_cap',
    sender: { senderId: 'system', senderName: 'RunHQ' }, prNumber: null, branch: 'ticket-x', baseBranch: 'main',
    ...over,
  });

  it('a resolve round-cap stop reads "Auto-resolve stopped after N rounds", naming the base', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(resolveStopped({ baseBranch: 'main' }));
    const body = canonicalTaskApi.addActivity.mock.calls[0][1];
    expect(body.content).toBe(
      'Auto-resolve stopped after 3 rounds — merge conflicts with main still need manual resolution',
    );
    expect(body.metadata).toMatchObject({ kind: 'resolve_conflicts', phase: 'stopped', reason: 'round_cap', baseBranch: 'main' });
    expect(body.createdByType).toBe('system');
  });

  it('a resolve stop with no base branch omits the "with <base>"', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(resolveStopped({ baseBranch: null }));
    expect(canonicalTaskApi.addActivity.mock.calls[0][1].content).toBe(
      'Auto-resolve stopped after 3 rounds — merge conflicts still need manual resolution',
    );
  });

  it('the audit-fix stopped wording is byte-identical — the resolve branch does not disturb it', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(stopped({ reason: 'round_cap', issueCount: 5 }));
    expect(canonicalTaskApi.addActivity.mock.calls[0][1].content).toBe(
      'Auto-fix stopped after 3 rounds — 5 findings still need manual review',
    );
    await recorder.record(stopped({ reason: 'no_changes', issueCount: 2 }));
    expect(canonicalTaskApi.addActivity.mock.calls[1][1].content).toBe(
      'Auto-fix stopped: the last fix made no changes — 2 findings still need manual review',
    );
  });

  it('an ended session reads "left the job alone", per loop, tagged session_ended', async () => {
    const { recorder, canonicalTaskApi } = makeRecorder();
    await recorder.record(resolveStopped({ reason: 'session_ended', baseBranch: 'master' }));
    await recorder.record(stopped({ reason: 'session_ended', issueCount: 1 }));
    await recorder.record(stopped({ kind: 'base_sync', reason: 'session_ended', baseBranch: 'main', issueCount: undefined }));
    const bodies = canonicalTaskApi.addActivity.mock.calls.map(([, b]) => b);
    expect(bodies.map((b) => b.content)).toEqual([
      'Auto-resolve left the job alone: its session was ended — merge conflicts with master still need resolving',
      'Auto-fix left the job alone: its session was ended — 1 finding still needs manual review',
      'Auto-sync left the job alone: its session was ended — local main still needs syncing with origin',
    ]);
    expect(bodies[0].metadata).toMatchObject({ kind: 'resolve_conflicts', phase: 'stopped', reason: 'session_ended' });
  });
});
