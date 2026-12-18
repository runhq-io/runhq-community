import { useEffect, useRef, useState } from 'react';
import { useConnectionStore, useNotificationsStore } from '@runhq/ui';
import { isNotificationShown, type ShownPlace } from './shownNotifications';

/** Someone is at this page: not a server page behind another, nor a window behind another app. */
function pageAttended(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

/**
 * Reads the connected server's unread notifications about what this surface
 * shows, now and as they arrive. Without it only clicking the row in the inbox
 * read one, so a job you had read through still counted on the server's badge.
 */
export function useMarkShownNotificationsRead({ projectId, tool, jobId, dockChannelId }: ShownPlace): void {
  const serverId = useConnectionStore((s) => s.serverId);
  const items = useNotificationsStore((s) => s.items);
  const markManyRead = useNotificationsStore((s) => s.markManyRead);
  const [attended, setAttended] = useState(pageAttended);
  // Once each: a refused request unmarks them, which must not ask again at once.
  const asked = useRef(new Set<string>());

  useEffect(() => {
    const update = () => setAttended(pageAttended());
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, []);

  useEffect(() => {
    if (!attended || !serverId) return;
    const ids = items
      .filter((n) => n.server_id === serverId && !n.read_at && !asked.current.has(n.id)
        && isNotificationShown(n, { projectId, tool, jobId, dockChannelId }))
      .map((n) => n.id);
    if (ids.length === 0) return;
    ids.forEach((id) => asked.current.add(id));
    void markManyRead(ids);
  }, [attended, serverId, items, projectId, tool, jobId, dockChannelId, markManyRead]);
}
