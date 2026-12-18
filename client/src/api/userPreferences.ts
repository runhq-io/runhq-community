// Per-user UI preferences held by the workspace server, so a choice follows the
// user to another browser or device. Requests are signed by the connection
// (workspaceConnection); the server derives WHO from the session — the user id
// is never sent.
import { workspaceConnection } from '@runhq/ui';

/**
 * One request to the connected workspace server's per-user (`/api/me/…`)
 * routes. Resolves null when there is no connection; throws on a failed
 * request. `keepalive` lets a write outlive the page that sent it (a reload
 * or a closed tab mid-save).
 */
export async function callWorkspaceMe<T>(
  method: string,
  suffix: string,
  body?: unknown,
  opts: { keepalive?: boolean } = {},
): Promise<T | null> {
  const c = workspaceConnection();
  if (!c) return null;
  const res = await fetch(c.buildUrl(suffix), {
    method,
    ...(opts.keepalive ? { keepalive: true } : {}),
    headers: c.getHeaders(body ? 'application/json' : undefined),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error((data as any)?.error ?? `Request failed: ${res.status}`);
  }
  const data = await res.json();
  return ((data as any)?.data ?? null) as T | null;
}

/**
 * Every UI preference the signed-in user has stored on this workspace server.
 * One request hydrates them all, so adding a preference costs no round trip.
 * Returns null when there is no connection yet.
 */
export function getUiPreferences(): Promise<{ preferences: Record<string, string> } | null> {
  return callWorkspaceMe<{ preferences: Record<string, string> }>('GET', '/api/me/ui-preferences');
}

/** Write one preference through to the server. */
export function putUiPreference(
  key: string,
  value: string,
): Promise<{ key: string; value: string } | null> {
  return callWorkspaceMe<{ key: string; value: string }>(
    'PUT',
    `/api/me/ui-preferences/${encodeURIComponent(key)}`,
    { value },
  );
}
