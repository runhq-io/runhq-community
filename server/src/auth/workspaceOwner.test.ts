import { describe, expect, it } from 'vitest';
import { createWorkspaceOwnerCheck, type LiveSession } from './workspaceOwner.js';

describe('createWorkspaceOwnerCheck', () => {
  const directoryOwners = (...owners: string[]) => ({ isOwner: (id: string) => owners.includes(id) });

  it('knows an owner with no session open from the member directory (the job they started acts as them)', () => {
    const isOwnerOf = createWorkspaceOwnerCheck({ liveSessions: () => [], directory: directoryOwners('jn') });
    expect(isOwnerOf('jn')).toBe(true);
    expect(isOwnerOf('p2')).toBe(false);
  });

  it('answers a connected person by their session, the fresher word when ownership just changed hands', () => {
    const sessions: LiveSession[] = [{ userId: 'jn', isOwner: false }, { userId: 'p2', isOwner: true }];
    const isOwnerOf = createWorkspaceOwnerCheck({ liveSessions: () => sessions, directory: directoryOwners('jn') });
    expect(isOwnerOf('jn')).toBe(false);
    expect(isOwnerOf('p2')).toBe(true);
  });

  it('is nobody’s owner when neither a session nor the directory says so', () => {
    const isOwnerOf = createWorkspaceOwnerCheck({ liveSessions: () => [{ userId: null, isOwner: false }], directory: directoryOwners() });
    expect(isOwnerOf('jn')).toBe(false);
  });
});
