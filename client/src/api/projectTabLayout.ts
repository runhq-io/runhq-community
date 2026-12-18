import { workspaceConnection, type PaneLayoutWire } from '@runhq/ui';

// The connected workspace server, signed by its connection (workspaceConnection).
async function call<T>(method: string, suffix: string, body?: unknown): Promise<T | null> {
  const c = workspaceConnection();
  if (!c) return null;
  const res = await fetch(c.buildUrl(suffix), {
    method,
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
 * Read the persisted pane layout for a project from the workspace server.
 * Returns the WIRE shape (which still carries the legacy openTabs/activeTab
 * fields — the workspace server may be running an older image), or null if
 * none has been saved yet (or no connection). `tabLayoutSync` narrows it.
 */
export function getTabLayout(projectId: string): Promise<PaneLayoutWire | null> {
  return call<PaneLayoutWire>('GET', `/api/projects/${projectId}/tab-layout`);
}

/**
 * Read EVERY pane layout this user has on the connected workspace server, as
 * a map keyed by project id. Projects the user has never arranged are simply
 * absent — the map holds saved rows, not a row per project.
 *
 * The per-project read above is lazy on purpose (one project, when you select
 * it); this exists for the surfaces that need all of them at once, such as a
 * dashboard drawing a card per project and needing each project's enabled
 * tools and card order before anything is selected. Same WIRE shape per
 * entry, so `tabLayoutSync` narrows each the same way.
 */
export function getAllTabLayouts(): Promise<Record<string, PaneLayoutWire> | null> {
  return call<Record<string, PaneLayoutWire>>('GET', '/api/projects/tab-layouts');
}

/**
 * Persist the pane layout for a project to the workspace server.
 * Returns the sanitized layout the server saved.
 */
export function putTabLayout(
  projectId: string,
  layout: PaneLayoutWire,
): Promise<PaneLayoutWire | null> {
  return call<PaneLayoutWire>('PUT', `/api/projects/${projectId}/tab-layout`, layout);
}
