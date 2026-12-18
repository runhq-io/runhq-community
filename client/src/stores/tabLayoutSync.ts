import { useTabStore } from './tabStore';
import { retiredPlaceFromWire, layoutFromWire, layoutToWire, type PaneLayoutWire, type ProjectPaneLayout } from '@runhq/ui';
import { getAllTabLayouts, getTabLayout, putTabLayout } from '../api/projectTabLayout';

const SAVE_DEBOUNCE_MS = 300;

// Per-project debounce timers so rapid mutations to one project's layout
// coalesce into a single PUT, while distinct projects save independently.
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Every change the member makes to a project's layout, counted. The saver is
 * called for each of them and never for `hydrate` (the server's own value), so
 * this tells "the member changed something" apart from "a layout was loaded".
 */
const localChanges = new Map<string, number>();

/** How many changes the member has made to `projectId`'s layout this session. */
export function localChangeCount(projectId: string): number {
  return localChanges.get(projectId) ?? 0;
}

function debouncedSave(projectId: string, layout: ProjectPaneLayout): void {
  localChanges.set(projectId, localChangeCount(projectId) + 1);
  const existing = saveTimers.get(projectId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    saveTimers.delete(projectId);
    const wire = layoutToWire(layout);
    // Fire-and-forget: a failed save must never surface to the UI.
    void putTabLayout(projectId, wire).catch(() => {});
  }, SAVE_DEBOUNCE_MS);
  saveTimers.set(projectId, timer);
}

/**
 * Put one persisted layout in the store — and, for a layout saved on a tool
 * that has since become a place in another (`RETIRED_TOOLS[id].section`),
 * that place too, so the project reopens where it was left.
 */
function applyWire(projectId: string, wire: PaneLayoutWire): void {
  const layout = layoutFromWire(wire);
  useTabStore.getState().hydrate(projectId, layout);
  const place = retiredPlaceFromWire(wire);
  if (place && layout.selection.kind === 'tab') useTabStore.getState().setToolPlace(projectId, layout.selection.tab, place);
}

/**
 * Register the debounced saver into the tab store. After this runs, every
 * tab-store mutation schedules a debounced PUT of the resulting layout to the
 * workspace server.
 */
export function registerTabLayoutSaver(): void {
  useTabStore.getState().setSaver(debouncedSave);
}

// Projects whose persisted layout has already been loaded this session. We
// hydrate a project's layout exactly ONCE: re-selecting a project must not
// re-fetch and clobber a newer local change (e.g. the user just switched tabs)
// with a stale server response — that caused the active tab to "bounce" back.
const hydratedProjects = new Set<string>();

/**
 * Load a project's persisted pane layout from the workspace server and apply it
 * to the store via hydrate (which does NOT trigger the saver). Runs at most once
 * per project per session. Errors are swallowed (and the project left
 * un-hydrated so a later select can retry) so a missing layout or offline
 * server never breaks project select.
 *
 * The server speaks the WIRE shape — a superset that still carries the legacy
 * `{openTabs, activeTab}` fields — so the translation happens here, at the
 * boundary, and the store only ever sees a PaneSelection.
 */
export async function hydrateTabLayout(projectId: string): Promise<void> {
  if (hydratedProjects.has(projectId)) return;
  hydratedProjects.add(projectId);
  const changesBefore = localChangeCount(projectId);
  try {
    const wire = await getTabLayout(projectId);
    // A change the member made while this was loading is newer than it.
    if (wire && localChangeCount(projectId) === changesBefore) applyWire(projectId, wire);
  } catch {
    // Best-effort: allow a retry on a later select.
    hydratedProjects.delete(projectId);
  }
}

/**
 * Load EVERY project's persisted pane layout in one request and apply each to
 * the store. For the surfaces that need all of them before anything is
 * selected — a dashboard that draws a card per project has to know each
 * project's enabled tools and card order, and `hydrateTabLayout` only ever
 * covers the project you are looking at.
 *
 * A project already hydrated this session is SKIPPED, layout and all: the
 * once-per-project rule above is what keeps a server response from clobbering
 * a newer local change, and a bulk read is the easiest way to break it (it
 * answers for the project you are in the middle of using as well as the
 * ninety-nine you are not). So this only ever fills in the gaps; it never
 * overwrites.
 *
 * Errors are swallowed, like the per-project load, and nothing is marked
 * hydrated on the way in — a failure leaves every project retryable by a
 * later select or a later bulk load.
 */
export async function hydrateAllTabLayouts(): Promise<void> {
  try {
    const all = await getAllTabLayouts();
    if (all) applyUnhydrated(all);
  } catch {
    // Best-effort: the projects this never reached stay un-hydrated, so a
    // select (or another bulk load) retries them.
  }
}

/**
 * The layouts a workspace sends with its data (`/api/init`'s `tabLayouts`):
 * the member's saved rows for EVERY project, so a project missing from them
 * has none saved — each of `projectIds` counts as loaded and entering it needs
 * no request. Projects already hydrated are skipped, as in the bulk load.
 */
export function hydrateTabLayoutsFromInit(layouts: Record<string, PaneLayoutWire>, projectIds: Iterable<string>): void {
  applyUnhydrated(layouts);
  for (const projectId of projectIds) hydratedProjects.add(projectId);
}

function applyUnhydrated(layouts: Record<string, PaneLayoutWire>): void {
  for (const [projectId, wire] of Object.entries(layouts)) {
    if (hydratedProjects.has(projectId)) continue;
    hydratedProjects.add(projectId);
    applyWire(projectId, wire);
  }
}
