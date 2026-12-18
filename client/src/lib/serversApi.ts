/**
 * serversApi — direct cloud-BE calls for server actions that must work from the
 * server-agnostic Home shell, where there is no connected-server bridge bound to
 * the *target* server.
 *
 * `leaveServer` performs a self-leave via the members endpoint
 * (`DELETE /api/servers/:serverId/members/:userId`), which the BE authorizes for
 * the authenticated user against any server they are a member of.
 *
 * `saveServerOrder` persists the server rail's drag-reorder.
 */
import { authedFetch } from '@runhq/ui';
import { API_URL } from '@/lib/env';

export async function leaveServer(serverId: string, userId: string, token: string): Promise<void> {
  const res = await authedFetch(`${API_URL}/api/servers/${serverId}/members/${userId}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json())?.error ?? '';
    } catch {
      /* non-JSON body */
    }
    throw new Error(detail || `Failed to leave server (${res.status})`);
  }
}

/**
 * Persist the server rail's order.
 *
 * `ServerRail` applies a drag optimistically in its own state, so if this is
 * never called the failure is SILENT: the square lands where it was dropped and
 * the order is forgotten on the next load. What the BE stores is `sortOrder` on
 * `serverMembers`, which is what the rail's list is sorted by on the way back.
 *
 * Fire-and-forget by design (the caller does not await it) — a failed save is
 * logged, never surfaced as an error over a drag the user already saw succeed.
 */
export async function saveServerOrder(serverIds: readonly string[]): Promise<void> {
  const order = serverIds.map((serverId, i) => ({ serverId, sortOrder: i }));
  await authedFetch(`${API_URL}/api/servers/order`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ order }),
  });
}
