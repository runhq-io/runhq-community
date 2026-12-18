import { describe, it, expect } from 'vitest';
import {
  chatAutomationCause,
  chatTriggerMatches,
  cronForPreset,
  describeChatAutomation,
  isCronShape,
  type ChatAutomation,
  type ChatTriggerFact,
  type ChatTriggerSpec,
} from './chatAutomation.js';

function trigger(over: Partial<ChatTriggerSpec> = {}): ChatTriggerSpec {
  return { event: 'job.finished', scope: { jobId: 'job_1' }, match: {}, once: true, ...over };
}

function fact(over: Partial<ChatTriggerFact> = {}): ChatTriggerFact {
  return { event: 'job.finished', jobId: 'job_1', summary: 'job_1 finished', ...over };
}

describe('chatTriggerMatches', () => {
  it('matches the event and the job it names', () => {
    expect(chatTriggerMatches(trigger(), fact())).toBe(true);
  });

  it('ignores another job and another event', () => {
    expect(chatTriggerMatches(trigger(), fact({ jobId: 'job_2' }))).toBe(false);
    expect(chatTriggerMatches(trigger(), fact({ event: 'job.needs_help' }))).toBe(false);
  });

  it('matches anything in a project when the scope names only the project', () => {
    const spec = trigger({ scope: { projectId: 'tank_1' } });
    expect(chatTriggerMatches(spec, fact({ jobId: 'job_9', projectId: 'tank_1' }))).toBe(true);
    expect(chatTriggerMatches(spec, fact({ jobId: 'job_9', projectId: 'tank_2' }))).toBe(false);
  });

  it('never fires a trigger that names nothing — an unscoped standing trigger is a runaway', () => {
    expect(chatTriggerMatches(trigger({ scope: {} }), fact())).toBe(false);
  });

  it('ANDs every field the scope names', () => {
    const spec = trigger({ event: 'pr.merged', scope: { projectId: 'tank_1', prNumber: 7 } });
    expect(chatTriggerMatches(spec, fact({ event: 'pr.merged', projectId: 'tank_1', prNumber: 7 }))).toBe(true);
    expect(chatTriggerMatches(spec, fact({ event: 'pr.merged', projectId: 'tank_1', prNumber: 8 }))).toBe(false);
    expect(chatTriggerMatches(spec, fact({ event: 'pr.merged', projectId: 'tank_2', prNumber: 7 }))).toBe(false);
  });

  it('narrows by status, environment and failure', () => {
    const byStatus = trigger({ event: 'task.status', scope: { taskId: 't1' }, match: { statuses: ['merged', 'deployed'] } });
    expect(chatTriggerMatches(byStatus, fact({ event: 'task.status', jobId: undefined, taskId: 't1', status: 'merged' }))).toBe(true);
    expect(chatTriggerMatches(byStatus, fact({ event: 'task.status', jobId: undefined, taskId: 't1', status: 'in_progress' }))).toBe(false);

    const byEnv = trigger({ event: 'deploy.finished', scope: { projectId: 'tank_1' }, match: { environmentIds: ['prod'] } });
    expect(chatTriggerMatches(byEnv, fact({ event: 'deploy.finished', jobId: undefined, projectId: 'tank_1', environmentId: 'prod' }))).toBe(true);
    expect(chatTriggerMatches(byEnv, fact({ event: 'deploy.finished', jobId: undefined, projectId: 'tank_1', environmentId: 'staging' }))).toBe(false);

    const failing = trigger({ event: 'deploy.finished', scope: { projectId: 'tank_1' }, match: { failedOnly: true } });
    const deployFact = (over: Record<string, unknown>) => fact({ event: 'deploy.finished', jobId: undefined, projectId: 'tank_1', ...over });
    expect(chatTriggerMatches(failing, deployFact({ failed: true }))).toBe(true);
    expect(chatTriggerMatches(failing, deployFact({ failed: false }))).toBe(false);
    expect(chatTriggerMatches(failing, deployFact({}))).toBe(false);
  });

  it('an empty match narrows nothing', () => {
    expect(chatTriggerMatches(trigger({ match: {} }), fact({ status: 'whatever' }))).toBe(true);
  });
});

describe('cronForPreset', () => {
  it('writes the expression each preset means', () => {
    expect(cronForPreset('daily', { hour: 9, minute: 0 })).toBe('0 9 * * *');
    expect(cronForPreset('weekdays', { hour: 18, minute: 30 })).toBe('30 18 * * 1-5');
    expect(cronForPreset('weekly', { hour: 9, minute: 5, weekday: 3 })).toBe('5 9 * * 3');
    expect(cronForPreset('monthly', { hour: 7, minute: 0, dayOfMonth: 15 })).toBe('0 7 15 * *');
  });

  it('has no cron for the two presets that are not one', () => {
    expect(cronForPreset('once', { hour: 9, minute: 0 })).toBeNull();
    expect(cronForPreset('custom', { hour: 9, minute: 0 })).toBeNull();
  });

  it('clamps nonsense rather than writing an impossible expression', () => {
    expect(cronForPreset('daily', { hour: 99, minute: -4 })).toBe('0 23 * * *');
    expect(cronForPreset('weekly', { hour: 0, minute: 0, weekday: 12 })).toBe('0 0 * * 6');
  });
});

describe('isCronShape', () => {
  it('accepts five fields of cron vocabulary', () => {
    expect(isCronShape('0 9 * * *')).toBe(true);
    expect(isCronShape('*/15 * * * 1-5')).toBe(true);
    expect(isCronShape('  0 9 * * *  ')).toBe(true);
  });

  it('rejects prose and the wrong number of fields', () => {
    expect(isCronShape('every morning')).toBe(false);
    expect(isCronShape('0 9 * *')).toBe(false);
    expect(isCronShape('0 9 * * * *')).toBe(false);
    expect(isCronShape('')).toBe(false);
  });
});

function automation(over: Partial<ChatAutomation> = {}): ChatAutomation {
  return {
    id: 'auto_1',
    serverId: 'ws_1',
    channelId: 'ch_1',
    kind: 'schedule',
    instruction: 'Post the daily update',
    createdBy: 'u1',
    createdByName: 'Ada',
    enabled: true,
    trigger: null,
    schedule: { cron: '0 9 * * *', timezone: 'Europe/London' },
    lastFiredAt: null,
    fireCount: 0,
    lastError: null,
    createdAt: 0,
    updatedAt: null,
    ...over,
  };
}

describe('describeChatAutomation', () => {
  it('names a cron, its zone and its end', () => {
    const text = describeChatAutomation(automation({ schedule: { cron: '0 9 * * *', timezone: 'Europe/London', endsAt: Date.UTC(2026, 11, 1) } }));
    expect(text).toContain('0 9 * * *');
    expect(text).toContain('Europe/London');
    expect(text).toContain('2026-12-01');
  });

  it('says whether a one-shot is still ahead', () => {
    const now = Date.UTC(2026, 8, 20);
    expect(describeChatAutomation(automation({ schedule: { runAt: now + 1000 } }), now)).toContain('at ');
    expect(describeChatAutomation(automation({ schedule: { runAt: now - 1000 } }), now)).toContain('due ');
  });

  it('names what a trigger waits for, and whether it is standing', () => {
    const once = describeChatAutomation(automation({ kind: 'trigger', schedule: null, trigger: { event: 'job.finished', scope: { jobId: 'job_7' }, match: {}, once: true } }));
    expect(once).toBe('job.finished on job_7');
    const standing = describeChatAutomation(automation({ kind: 'trigger', schedule: null, trigger: { event: 'deploy.finished', scope: { projectId: 'tank_1' }, match: {}, once: false } }));
    expect(standing).toContain('(standing)');
  });
});

describe('chatAutomationCause', () => {
  it('quotes the event for a trigger', () => {
    const a = automation({ kind: 'trigger', schedule: null, trigger: { event: 'job.finished', scope: { jobId: 'job_1' }, match: {}, once: true } });
    expect(chatAutomationCause(a, fact({ summary: 'job_1 "Fix login" finished: completed' }), 0))
      .toBe('Trigger fired — job_1 "Fix login" finished: completed');
  });

  it('names the schedule for a scheduled run', () => {
    expect(chatAutomationCause(automation(), null, Date.UTC(2026, 8, 20, 8, 0))).toContain('0 9 * * *');
    expect(chatAutomationCause(automation({ schedule: { runAt: 1 } }), null, 1)).toContain('Scheduled run — ');
  });
});
