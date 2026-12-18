import { describe, it, expect } from 'vitest';
import { parseAutoAssignOutcome } from './autoAssignOutcome';

describe('parseAutoAssignOutcome', () => {
  it('parses a full skipped_duplicate outcome', () => {
    const out = parseAutoAssignOutcome({
      autoAssign: { status: 'skipped_duplicate', duplicateOf: 'task_9', at: '2026-06-12T10:00:00.000Z' },
    });
    expect(out).toEqual({
      status: 'skipped_duplicate',
      reasons: [],
      agentId: null,
      jobId: null,
      duplicateOf: 'task_9',
      at: '2026-06-12T10:00:00.000Z',
    });
  });

  it('parses an assigned outcome with agent + job', () => {
    const out = parseAutoAssignOutcome({
      autoAssign: { status: 'assigned', agentId: 'agent_a', jobId: 'job_1' },
    });
    expect(out).toMatchObject({ status: 'assigned', agentId: 'agent_a', jobId: 'job_1' });
  });

  it('keeps only string reasons', () => {
    const out = parseAutoAssignOutcome({
      autoAssign: { status: 'skipped_unsafe', reasons: ['asks for API key', 42, null] },
    });
    expect(out!.reasons).toEqual(['asks for API key']);
  });

  it('returns null for missing metadata, missing autoAssign, or non-object autoAssign', () => {
    expect(parseAutoAssignOutcome(null)).toBeNull();
    expect(parseAutoAssignOutcome(undefined)).toBeNull();
    expect(parseAutoAssignOutcome({})).toBeNull();
    expect(parseAutoAssignOutcome({ autoAssign: 'assigned' })).toBeNull();
    expect(parseAutoAssignOutcome({ autoAssign: ['assigned'] })).toBeNull();
  });

  it('returns null for unknown statuses (never renders a wrong claim)', () => {
    expect(parseAutoAssignOutcome({ autoAssign: { status: 'exploded' } })).toBeNull();
    expect(parseAutoAssignOutcome({ autoAssign: { status: 7 } })).toBeNull();
  });
});
