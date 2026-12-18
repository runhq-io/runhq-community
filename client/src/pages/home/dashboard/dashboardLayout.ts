/**
 * The Account Dashboard's layout — WHICH projects are pinned, WHICH servers
 * are shown and in WHAT order — as pure operations: what the Customize
 * dialog's checkboxes, radio and arrows do to it, what dragging a card on the
 * page does to it, the rule the Dashboard renders it by, and the lookups that
 * give a pin its names.
 *
 * A project id is only unique within its server, so every project comparison
 * is on the (server, project) pair.
 */
import type {
  DashboardPinRef,
  DashboardServerVisibility,
  PinCatalogServer,
} from '@/api/homeDashboardApi';

export function pinKey(pin: DashboardPinRef): string {
  return `${pin.serverId}\u0000${pin.projectId}`;
}

export function isPinned(pins: DashboardPinRef[], pin: DashboardPinRef): boolean {
  const key = pinKey(pin);
  return pins.some((p) => pinKey(p) === key);
}

/** Pin `pin` at the end, or unpin it if it is already pinned. */
export function togglePin(pins: DashboardPinRef[], pin: DashboardPinRef): DashboardPinRef[] {
  const key = pinKey(pin);
  return isPinned(pins, pin) ? pins.filter((p) => pinKey(p) !== key) : [...pins, pin];
}

/**
 * Move the entry at `index` by `delta` places; a move past either end is a
 * no-op that returns the very same array (so a render can skip it). Both
 * ordered lists — pins and chosen servers — are arranged with it.
 */
export function moveItem<T>(items: T[], index: number, delta: number): T[] {
  const target = index + delta;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) return items;
  const next = [...items];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

export function samePins(a: DashboardPinRef[], b: DashboardPinRef[]): boolean {
  return a.length === b.length && a.every((pin, i) => pinKey(pin) === pinKey(b[i]));
}

// ---------------------------------------------------------------------------
// Which servers the Dashboard shows
// ---------------------------------------------------------------------------

/** Does the Dashboard show this server — the state of its tickbox. */
export function isServerShown(visibility: DashboardServerVisibility, serverId: string): boolean {
  return visibility.mode === 'all' || visibility.serverIds.includes(serverId);
}

/**
 * Tick or untick one server, given every server the user can reach.
 *
 * While the mode is 'all' every box is ticked, so the only move available is
 * unticking one — and that means "all of them EXCEPT this one", not "none but
 * this one". Reading it any other way would throw away eleven servers because
 * the user hid one, which is the bug this whole affordance exists to fix.
 *
 * Unticking never switches back to 'all': a user who unticks their last server
 * means "no servers", which is exactly 'chosen' with an empty list.
 */
export function toggleServerChoice(
  visibility: DashboardServerVisibility,
  serverId: string,
  allServerIds: string[],
): DashboardServerVisibility {
  if (visibility.mode === 'all') {
    return { mode: 'chosen', serverIds: allServerIds.filter((id) => id !== serverId) };
  }
  return {
    mode: 'chosen',
    serverIds: visibility.serverIds.includes(serverId)
      ? visibility.serverIds.filter((id) => id !== serverId)
      : [...visibility.serverIds, serverId],
  };
}

/**
 * Back to every server the user can reach — including ones they join later,
 * which is why this is a mode and not "tick them all". The picks are kept so
 * the switch is reversible until the dialog is saved.
 */
export function showAllServers(visibility: DashboardServerVisibility): DashboardServerVisibility {
  return visibility.mode === 'all' ? visibility : { mode: 'all', serverIds: visibility.serverIds };
}

/**
 * The whole order behind the Dashboard's server cards. The two modes mean two
 * different things by `serverIds`, and this is the one place that says which:
 *
 *  - 'chosen': it is the SET and the order. Nothing outside it is shown, so
 *    nothing outside it belongs in it.
 *  - 'all': it is ONLY an order over the roster — the servers it names, then
 *    every other server the user can reach. A server they join tomorrow is in
 *    no stored list and must still appear, which is why 'all' is a mode and
 *    not a list of ticks.
 *
 * While the mode is 'all' a named server that has left `allServerIds` is
 * dropped: it is an order, membership decides what is in it, and the BE
 * refuses a save naming a server the user cannot reach. While it is 'chosen'
 * the list is left exactly as stored — there, dropping an id would unchoose a
 * server because a roster snapshot lagged.
 */
function orderedServerIds(visibility: DashboardServerVisibility, allServerIds: string[]): string[] {
  if (visibility.mode === 'chosen') return visibility.serverIds;
  const reachable = new Set(allServerIds);
  const named = visibility.serverIds.filter((id) => reachable.has(id));
  const rest = new Set(named);
  return [...named, ...allServerIds.filter((id) => !rest.has(id))];
}

/**
 * Arrange the server cards: `orderedIds` is the list the user just dragged.
 *
 * It is usually only PART of the dashboard — the roster renders as two
 * sections ("you own" and "shared with you") and the search box narrows it
 * further — so the dragged ids are dealt back into the slots they already
 * held. A drag inside one section therefore never moves a card in the other,
 * and a drag inside a search never reorders what the search hid.
 *
 * The mode is untouched, in either direction. Arranging your servers is not
 * the same statement as choosing which ones to show: turning a drag in 'all'
 * into a 'chosen' list would freeze the roster, and every server joined after
 * it would silently never appear.
 */
export function reorderServers(
  visibility: DashboardServerVisibility,
  orderedIds: string[],
  allServerIds: string[],
): DashboardServerVisibility {
  const full = orderedServerIds(visibility, allServerIds);
  const slots = new Set(full);
  // An id the drag names that is not on this dashboard is ignored rather than
  // added — see the mode rule above.
  const moved = orderedIds.filter((id) => slots.has(id));
  const taking = new Set(moved);
  const queue = [...moved];
  return { mode: visibility.mode, serverIds: full.map((id) => (taking.has(id) ? queue.shift()! : id)) };
}

/** Move a chosen server one place; a move past either end is a no-op. */
export function moveChosenServer(
  visibility: DashboardServerVisibility,
  index: number,
  delta: number,
): DashboardServerVisibility {
  const serverIds = moveItem(visibility.serverIds, index, delta);
  return serverIds === visibility.serverIds ? visibility : { ...visibility, serverIds };
}

export function sameVisibility(a: DashboardServerVisibility, b: DashboardServerVisibility): boolean {
  return (
    a.mode === b.mode &&
    a.serverIds.length === b.serverIds.length &&
    a.serverIds.every((id, i) => id === b.serverIds[i])
  );
}

/**
 * THE rule the Dashboard renders by, in one place — the read side of the two
 * meanings `orderedServerIds` sets out:
 *
 *  - 'chosen': exactly the servers the user picked, in THEIR order. The list
 *    is the set as well as the order.
 *  - 'all': every server, with the ones the user has DRAGGED leading in that
 *    order and everything else after them in roster order. The list is only
 *    an order here, so a server it has never heard of is still shown.
 *
 * A server named but not in `servers` (left, deleted, or filtered out by the
 * page's search box) simply is not there; the caller decides what the input
 * list means.
 */
export function visibleServers<T extends { id: string }>(
  servers: T[],
  visibility: DashboardServerVisibility,
): T[] {
  if (visibility.mode === 'all') {
    // Nothing arranged — the roster's own order, and the very same array, so
    // a page that has never been dragged re-renders nothing.
    if (visibility.serverIds.length === 0) return servers;
    const rank = new Map(visibility.serverIds.map((id, i) => [id, i]));
    const arranged: T[] = [];
    const rest: T[] = [];
    for (const server of servers) (rank.has(server.id) ? arranged : rest).push(server);
    arranged.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
    return [...arranged, ...rest];
  }
  const byId = new Map(servers.map((s) => [s.id, s]));
  return visibility.serverIds.flatMap((id) => {
    const server = byId.get(id);
    return server ? [server] : [];
  });
}

export interface PinLabel {
  projectName: string;
  server: PinCatalogServer;
}

/** Each catalog project's names, keyed by `pinKey`. */
export function indexCatalog(servers: PinCatalogServer[]): Map<string, PinLabel> {
  const index = new Map<string, PinLabel>();
  for (const server of servers) {
    for (const project of server.projects) {
      index.set(pinKey({ serverId: server.id, projectId: project.id }), { projectName: project.name, server });
    }
  }
  return index;
}

/**
 * The catalog narrowed to `query`: a server whose name matches keeps all its
 * projects; otherwise it keeps only the projects whose name matches, and drops
 * out when none do.
 */
export function filterCatalog(servers: PinCatalogServer[], query: string): PinCatalogServer[] {
  const q = query.trim().toLowerCase();
  if (!q) return servers;
  return servers.flatMap((server) => {
    if (server.name.toLowerCase().includes(q)) return [server];
    const projects = server.projects.filter((p) => p.name.toLowerCase().includes(q));
    return projects.length > 0 ? [{ ...server, projects }] : [];
  });
}
