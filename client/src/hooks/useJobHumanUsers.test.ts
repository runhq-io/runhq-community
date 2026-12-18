import { describe, it, expect } from 'vitest';
import { deriveJobHumanUsers } from './useJobHumanUsers';
import type { ConnectedUser } from '@runhq/server-protocol';

function connected(over: Partial<ConnectedUser>): ConnectedUser {
  return {
    userId: 'u-x',
    name: 'Someone',
    focusedChannelId: null,
    focusedJobId: null,
    connectedAt: new Date(0),
    ...over,
  };
}

describe('deriveJobHumanUsers', () => {
  it('maps each connected user with a focused job onto that job', () => {
    const map = deriveJobHumanUsers(
      [
        connected({ userId: 'u-2', name: 'Pat', focusedJobId: 'job-a' }),
        connected({ userId: 'u-3', name: 'Sam', focusedJobId: 'job-b' }),
      ],
      null,
      null,
    );
    expect(map.get('job-a')).toEqual([{ userId: 'u-2', userName: 'Pat' }]);
    expect(map.get('job-b')).toEqual([{ userId: 'u-3', userName: 'Sam' }]);
  });

  it('ignores connected users with no focused job', () => {
    const map = deriveJobHumanUsers(
      [connected({ userId: 'u-2', name: 'Pat', focusedJobId: null })],
      null,
      null,
    );
    expect(map.size).toBe(0);
  });

  it("always includes the current user's avatar on their selected job", () => {
    const map = deriveJobHumanUsers([], { id: 'u-1', name: 'Me' }, 'job-a');
    expect(map.get('job-a')).toEqual([{ userId: 'u-1', userName: 'Me' }]);
  });

  it('puts the current user first without duplicating an existing presence entry', () => {
    const map = deriveJobHumanUsers(
      [
        connected({ userId: 'u-2', name: 'Pat', focusedJobId: 'job-a' }),
        connected({ userId: 'u-1', name: 'Me', focusedJobId: 'job-a' }),
      ],
      { id: 'u-1', name: 'Me' },
      'job-a',
    );
    expect(map.get('job-a')).toEqual([
      { userId: 'u-2', userName: 'Pat' },
      { userId: 'u-1', userName: 'Me' },
    ]);
  });

  it('prefers username over name for the current user (matching presence naming)', () => {
    const map = deriveJobHumanUsers(
      [],
      { id: 'u-1', username: 'me-handle', name: 'Me' },
      'job-a',
    );
    expect(map.get('job-a')).toEqual([{ userId: 'u-1', userName: 'me-handle' }]);
  });

  it('adds nothing for the current user when no job is selected', () => {
    const map = deriveJobHumanUsers([], { id: 'u-1', name: 'Me' }, null);
    expect(map.size).toBe(0);
  });
});
