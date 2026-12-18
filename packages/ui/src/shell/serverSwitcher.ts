/**
 * quickSwitchList — pure ordering for the server-name switcher's list.
 *
 * Order: the active server first (so it always shows with its checkmark), then
 * the most-recently-used servers (in MRU order), then any remaining servers by
 * `updatedAt` descending. Every server is listed — the switcher scrolls past
 * `SWITCHER_VISIBLE_ROWS` rather than hiding the rest behind "All servers".
 *
 * Kept as a pure function so the switchers stay presentational and the
 * ordering rules are unit-tested in isolation — the web's `ServerSwitcherMenu`
 * and the app's server drawer header both list servers through it.
 */

/**
 * How many server rows the switcher shows before its list scrolls. The half
 * row is deliberate: a row cut in two tells the eye there is more below.
 */
export const SWITCHER_VISIBLE_ROWS = 5.5;

/**
 * Whether a server is up — the green dot beside its name. `running` is a
 * machine's state as the cloud API lists it (Fly's own `started` never leaves
 * the API); `online` is the status of a server without a machine.
 */
export function isServerOnline(status?: string | null): boolean {
  return status === 'running' || status === 'online';
}

export interface SwitchableServer {
  id: string;
  name: string;
  updatedAt?: number;
}

export function quickSwitchList<T extends SwitchableServer>(
  servers: T[],
  activeId: string | null,
  recentIds: readonly string[],
): T[] {
  const byId = new Map(servers.map((s) => [s.id, s]));
  const ordered: T[] = [];
  const seen = new Set<string>();

  const take = (id: string | null | undefined) => {
    if (!id || seen.has(id)) return;
    const s = byId.get(id);
    if (s) {
      ordered.push(s);
      seen.add(id);
    }
  };

  take(activeId);
  for (const id of recentIds) take(id);

  const rest = servers
    .filter((s) => !seen.has(s.id))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  for (const s of rest) take(s.id);

  return ordered;
}
