import type { ResolvedTaskLink } from './resolveTaskShareLink';

/** Length of the git-style short id embedded in a `/task/<shortId>` link. */
export const TASK_SHORT_ID_LENGTH = 8;

/**
 * Mint a shareable task link: `<origin>/task/<8 hex>`. The short id is the
 * UUID prefix; {@link resolveTaskShareLink} expands it back to the full task.
 */
export function taskShareUrl(origin: string, taskId: string): string {
  return origin + taskSharePath(taskId);
}

/** The path part of {@link taskShareUrl}: `/task/<8 hex>`. */
export function taskSharePath(taskId: string): string {
  return `/task/${taskId.slice(0, TASK_SHORT_ID_LENGTH)}`;
}

/**
 * Where a resolved task link should navigate. When the cloud told us the owning
 * channel, route straight to it with `?todo=` so the channel selects
 * immediately and `TodoView` opens the task once todos hydrate — no dependence
 * on the store being warm. Only when there's no channel do we fall back to the
 * `/server/:id/todo/:id` path, which resolves the channel from the store.
 */
export function taskLinkDestination(r: ResolvedTaskLink): string {
  const tid = encodeURIComponent(r.taskId);
  if (r.channelId) {
    return `/server/${r.serverId}/channel/${r.channelId}?todo=${tid}`;
  }
  return `/server/${r.serverId}/todo/${tid}`;
}

/**
 * Legacy share links land on `/` as `?todo=<id>`. The root redirect can't carry
 * the param through to a server, so we forward such a link to `/task/<id>` and
 * let {@link TaskDeepLink} resolve it — unifying old and new links through one
 * path. Returns the `/task/<id>` target, or null if there's no todo param.
 */
export function taskForwardFromQuery(search: string): string | null {
  const todoId = new URLSearchParams(search).get('todo');
  if (!todoId) return null;
  return `/task/${encodeURIComponent(todoId)}`;
}
