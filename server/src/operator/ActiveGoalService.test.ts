import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { chatChannels } from '../db/schema.js';
import { ActiveGoalService } from './ActiveGoalService.js';

/**
 * Seed a single chat_channels row so the FK on active_goals.channel_id can be
 * satisfied. Mirrors the seeding pattern in `turnLock.test.ts`.
 */
function seedChannel(channelId: string): void {
  getDb()
    .insert(chatChannels)
    .values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'ActiveGoal Test Channel',
      createdAt: new Date(),
    })
    .run();
}

describe('ActiveGoalService', () => {
  let svc: ActiveGoalService;
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    svc = new ActiveGoalService(getDb());
    seedChannel('ch_a');
  });
  afterEach(() => closeDb());

  it('returns undefined when no goal set', () => {
    expect(svc.get('ch_a')).toBeUndefined();
  });

  it('set replaces existing (one per channel)', () => {
    svc.set('ch_a', 'g1', { actorKind: 'user', actorId: 'u1' });
    svc.set('ch_a', 'g2', { actorKind: 'operator', actorId: 'op1' });
    const row = svc.get('ch_a');
    expect(row!.goal).toBe('g2');
  });

  it('clear removes the row', () => {
    svc.set('ch_a', 'g', { actorKind: 'user', actorId: 'u' });
    svc.clear('ch_a');
    expect(svc.get('ch_a')).toBeUndefined();
  });

  it('rejects empty / whitespace goal', () => {
    expect(() =>
      svc.set('ch_a', '   ', { actorKind: 'user', actorId: 'u' }),
    ).toThrow(/goal/i);
  });

  it('rejects goals over ACTIVE_GOAL_MAX_LEN', () => {
    expect(() =>
      svc.set('ch_a', 'x'.repeat(501), { actorKind: 'user', actorId: 'u' }),
    ).toThrow(/length/i);
  });
});
