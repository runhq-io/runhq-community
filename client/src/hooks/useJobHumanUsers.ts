/**
 * useJobHumanUsers — who is viewing each job, derived from real-time presence.
 *
 * Maps presence `focusedJobId` (reported by every connected client via
 * `window.server.presence.setFocus`) onto a per-job list of human viewers,
 * rendered as an `AvatarStack` on job rows. The current user's avatar is
 * always shown on their own selected job, even before the server echoes
 * their focus back through the presence feed.
 *
 * Single definition, used by the Jobs-tab sidebar (`JobsSidebar`); it was
 * shared with the legacy left sidebar before that shell was removed.
 */

import { useMemo } from 'react';
import type { ConnectedUser } from '@runhq/server-protocol';
import { useAuthStore, useConnectedUsers, useJobStore } from '@runhq/ui';

export interface JobHumanUser {
  userId: string;
  userName: string;
}

/** Pure derivation — exported for tests. */
export function deriveJobHumanUsers(
  connectedUsers: ConnectedUser[],
  currentUser: { id: string; username?: string; name: string } | null,
  selectedJobId: string | null,
): Map<string, JobHumanUser[]> {
  const map = new Map<string, JobHumanUser[]>();
  for (const user of connectedUsers) {
    if (user.focusedJobId) {
      const existing = map.get(user.focusedJobId) || [];
      existing.push({ userId: user.userId, userName: user.name });
      map.set(user.focusedJobId, existing);
    }
  }

  // Always show the current user's avatar on their selected job.
  if (currentUser && selectedJobId) {
    const currentUserId = currentUser.id;
    const currentUserName = currentUser.username || currentUser.name;
    const selectedUsers = map.get(selectedJobId) || [];
    if (!selectedUsers.some((u) => u.userId === currentUserId || u.userName === currentUserName)) {
      selectedUsers.unshift({ userId: currentUserId, userName: currentUserName });
      map.set(selectedJobId, selectedUsers);
    }
  }

  return map;
}

export function useJobHumanUsers(): Map<string, JobHumanUser[]> {
  const connectedUsers = useConnectedUsers();
  const authUser = useAuthStore((s) => s.user);
  const selectedJobId = useJobStore((s) => s.selectedJobId);
  return useMemo(
    () => deriveJobHumanUsers(connectedUsers, authUser, selectedJobId),
    [connectedUsers, authUser, selectedJobId],
  );
}
