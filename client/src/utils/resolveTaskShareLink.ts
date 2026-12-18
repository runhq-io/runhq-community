/**
 * Task share-links are minted client-side as `<web app>/task/<shortId>`
 * (the first 8 hex of the task UUID; old links use `/?todo=<full-uuid>`). The
 * link carries no server context, and each RunHQ server has its own database,
 * so the client asks the cloud — which mirrors every task in `workspace_tasks`
 * — which server + channel owns the task before routing.
 *
 * `GET /api/tasks/:shortId/resolve` is access-gated to servers the user can
 * reach and returns 404 otherwise, so a null result here means "can't route"
 * (task deleted, no access, or the request failed) and the caller should fall
 * back to its normal flow.
 */
import { authedFetch } from '@runhq/ui';

export interface ResolvedTaskLink {
  serverId: string;
  /** Owning todo channel, or null for the rare task with no channel. */
  channelId: string | null;
  /** Canonical task id — what the workspace todo store keys on, for `?todo=`. */
  taskId: string;
}

export async function resolveTaskShareLink(opts: {
  shortId: string;
  apiUrl: string;
  /** Defaults to authedFetch (Bearer injection + refresh-on-401). */
  fetchImpl?: typeof fetch;
}): Promise<ResolvedTaskLink | null> {
  const doFetch = opts.fetchImpl ?? authedFetch;
  try {
    const res = await doFetch(`${opts.apiUrl}/api/tasks/${encodeURIComponent(opts.shortId)}/resolve`);
    if (!res.ok) return null;
    const body = await res.json();
    const data = body?.data;
    if (!data || typeof data.serverId !== 'string' || !data.serverId) return null;
    if (typeof data.taskId !== 'string' || !data.taskId) return null;
    return {
      serverId: data.serverId,
      channelId: typeof data.channelId === 'string' && data.channelId ? data.channelId : null,
      taskId: data.taskId,
    };
  } catch (err) {
    console.error('[resolveTaskShareLink] Failed to resolve task link:', err);
    return null;
  }
}
