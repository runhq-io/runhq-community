import { describe, it, expect } from 'vitest';
import { readQueuedDeploys, withQueuedDeploy, withoutQueuedDeploy, type QueuedDeploy } from './queuedDeploy.js';

const q = (environmentId: string, userId = 'u1'): QueuedDeploy => ({
  environmentId, queuedAt: 1, queuedBy: { userId, userName: userId }, skipTests: false, auditIds: [],
});

describe('queued deploys', () => {
  it('reads what it stored, and drops what does not parse', () => {
    expect(readQueuedDeploys(null)).toEqual([]);
    expect(readQueuedDeploys('x')).toEqual([]);
    expect(readQueuedDeploys([
      { environmentId: 'prod', queuedAt: 7, queuedBy: { userId: 'u1' }, skipTests: true, auditIds: ['a', 3] },
      { environmentId: '', queuedAt: 7, queuedBy: { userId: 'u1' } },
      { environmentId: 'stg', queuedAt: 7 },
      { environmentId: 'stg', queuedAt: 'soon', queuedBy: { userId: 'u1' } },
    ])).toEqual([
      { environmentId: 'prod', queuedAt: 7, queuedBy: { userId: 'u1', userName: 'u1' }, skipTests: true, auditIds: ['a'] },
    ]);
  });

  it('keeps one per environment', () => {
    expect(readQueuedDeploys([q('prod', 'u1'), q('prod', 'u2')])).toEqual([q('prod', 'u1')]);
    expect(withQueuedDeploy([q('prod', 'u1'), q('stg')], q('prod', 'u2'))).toEqual([q('stg'), q('prod', 'u2')]);
    expect(withoutQueuedDeploy([q('prod'), q('stg')], 'prod')).toEqual([q('stg')]);
    expect(withoutQueuedDeploy(undefined, 'prod')).toEqual([]);
  });
});
