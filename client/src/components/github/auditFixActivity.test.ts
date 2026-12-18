import { describe, it, expect } from 'vitest';
import { auditFixActivity, FIX_DISPATCH_GRACE_MS } from './auditFixActivity';

const NOW = 1_000_000_000;

describe('auditFixActivity', () => {
  it('reads a running job as genuinely working', () => {
    for (const status of ['working', 'running'] as const) {
      expect(auditFixActivity(status, NOW, NOW)).toBe('working');
    }
  });

  it('reads a closing job as stopped — teardown has already killed the agent', () => {
    // `JobLifecycleService.close` flips the job to 'closing' and then runs the
    // teardown, whose first act stops the agent. A slow teardown would keep the
    // badge claiming "Fixing…" over a runtime being destroyed.
    expect(auditFixActivity('closing', NOW, NOW)).toBe('stopped');
  });

  it('never claims a queued job is working — nothing has started it', () => {
    // 'queued' is JobAdmissionController holding the job for a CPU/memory slot,
    // so no coder has been launched at all. Reading it as 'working' would spin
    // "The agent is working on N findings" at a job that may sit for minutes —
    // the precise false claim this whole module exists to stop.
    expect(auditFixActivity('queued', NOW, NOW)).toBe('dispatched');
  });

  it('does not age a queued job into stopped', () => {
    // Unlike an idle job, a long queue is not evidence the round died — it will
    // run when a slot frees. Telling the user to go restart it would be wrong.
    expect(auditFixActivity('queued', NOW - FIX_DISPATCH_GRACE_MS * 10, NOW)).toBe('dispatched');
  });

  it('reads a completed job as stopped immediately, with no grace', () => {
    // 'completed' is conclusive. The grace exists only to absorb the monitor
    // demoting a not-yet-talking job to idle; it can never apply here.
    expect(auditFixActivity('completed', NOW, NOW)).toBe('stopped');
  });

  it('reads a job waiting on the user as stopped, with no grace', () => {
    // The server never recovers this one — `isJobActive` counts needs_help as
    // active and `maybeAuditForJob` only arms its recheck for 'idle' — so a
    // spinning "Fixing…" here would sit there until the user happens to look.
    // Nothing is running the round, which is the same answer as an idle job.
    //
    // Not grace-gated, unlike idle: needs_help is the OUTPUT of a stall
    // assessment, so it can never mean "the coder hasn't started talking yet".
    expect(auditFixActivity('needs_help', NOW, NOW)).toBe('stopped');
    expect(auditFixActivity('needs_help', null, NOW)).toBe('stopped');
  });

  it('holds ONLY an idle job as merely dispatched inside the grace window', () => {
    // JobActivityMonitor flips a reopened job to idle within one 3s tick when
    // the agent hasn't produced tool output yet — a healthy fix, not a dead one.
    expect(auditFixActivity('idle', NOW - 3_000, NOW)).toBe('dispatched');
    expect(auditFixActivity('idle', NOW - (FIX_DISPATCH_GRACE_MS - 1), NOW)).toBe('dispatched');
  });

  it('reads an idle job past the grace window as stopped', () => {
    expect(auditFixActivity('idle', NOW - FIX_DISPATCH_GRACE_MS, NOW)).toBe('stopped');
  });

  it('never claims activity for a job it cannot see', () => {
    // No jobId on the audit, an archived/deleted job, or a cockpit row for a
    // workspace whose jobs this client never loaded. "Unknown" must degrade to
    // the honest handoff wording, never to a spinner.
    expect(auditFixActivity(null, NOW, NOW)).toBe('dispatched');
    expect(auditFixActivity(null, NOW - FIX_DISPATCH_GRACE_MS * 10, NOW)).toBe('dispatched');
  });

  it('treats a dispatch with no timestamp as stopped once the job is at rest', () => {
    expect(auditFixActivity('idle', null, NOW)).toBe('stopped');
  });
});
