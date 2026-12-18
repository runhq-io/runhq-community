/**
 * CustomizeDashboardModal — choose WHAT the Account Dashboard shows: which
 * projects are pinned, which servers appear, and in what order.
 *
 * Left, everything the user can put on it — every server they belong to, each
 * with a tickbox of its own, and under it that server's projects, each with a
 * tickbox — searchable. Right, the dashboard as it will look: the pinned
 * projects in order, then the servers, with arrows to rearrange and a button
 * to take something off.
 *
 * Every server starts ticked, because the Dashboard starts by showing every
 * server the user can reach ("all"). Unticking one is the moment the roster
 * becomes a CHOICE: from then on the Dashboard shows exactly what is ticked
 * (see `toggleServerChoice`), and "Show all servers" puts it back — including
 * servers joined later, which is why it is a mode and not a full tick list.
 *
 * Nothing is written until Save, which replaces both lists in one request —
 * so Cancel always leaves the Dashboard exactly as it was.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Folder, Loader2, Search, Server, X } from 'lucide-react';
import {
  MAX_DASHBOARD_PINS,
  fetchDashboardLayout,
  saveDashboardLayout,
  type DashboardLayout,
  type DashboardPinRef,
  type DashboardServerVisibility,
} from '@/api/homeDashboardApi';
import { ServerIcon } from '@/components/ServerIcon';
import { useFocusTrap } from '@/components/useFocusTrap';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '@/components/users/crmControls';

/** A list row's arrow button. */
const ROW_BUTTON = 'rounded-md p-1 text-slate-400 hover:bg-slate-700/60 hover:text-slate-100 disabled:opacity-30 disabled:hover:bg-transparent';
import {
  filterCatalog,
  indexCatalog,
  isPinned,
  isServerShown,
  moveChosenServer,
  moveItem,
  pinKey,
  samePins,
  sameVisibility,
  showAllServers,
  toggleServerChoice,
  togglePin,
  visibleServers,
} from './dashboardLayout';

export function CustomizeDashboardModal({
  onClose,
  onSaved,
  waitForPendingSaves,
}: {
  onClose: () => void;
  /** Called with the saved state once the BE has accepted it; the caller closes the dialog. */
  onSaved: (saved: DashboardLayout) => void;
  /**
   * Resolves when the page's own writes (unpinning a project, hiding a server
   * from its card) have landed. The catalog is read after it, so the dialog
   * never opens on a layout the BE is about to change under it.
   */
  waitForPendingSaves?: () => Promise<unknown>;
}) {
  const [loaded, setLoaded] = useState<DashboardLayout | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [pins, setPins] = useState<DashboardPinRef[]>([]);
  const [visibility, setVisibility] = useState<DashboardServerVisibility>({ mode: 'all', serverIds: [] });
  const [query, setQuery] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Focus starts inside the dialog (on Close, until the search box exists),
  // Tab cannot walk the page behind the overlay, and closing hands focus back
  // to whatever opened it — the same contract every other modal here keeps.
  useFocusTrap(dialogRef, true);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    Promise.resolve(waitForPendingSaves?.())
      .catch(() => {}) // a failed page save is reported there; still show the truth
      .then(() => fetchDashboardLayout())
      .then((state) => {
        if (cancelled) return;
        setLoaded(state);
        setPins(state.pinned);
        setVisibility(state.serverVisibility);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : 'Could not load your projects.');
      });
    return () => {
      cancelled = true;
    };
    // `waitForPendingSaves` reads a ref; it is deliberately not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAttempt]);

  const catalog = useMemo(() => loaded?.servers ?? [], [loaded]);
  const allServerIds = useMemo(() => catalog.map((s) => s.id), [catalog]);
  const labels = useMemo(() => indexCatalog(catalog), [catalog]);
  const serversById = useMemo(() => new Map(catalog.map((s) => [s.id, s])), [catalog]);
  const matches = useMemo(() => filterCatalog(catalog, query), [catalog, query]);
  /** The servers that will be on the Dashboard, in the order they will be in. */
  const chosenServers = useMemo(() => visibleServers(catalog, visibility), [catalog, visibility]);
  const atLimit = pins.length >= MAX_DASHBOARD_PINS;
  const dirty =
    loaded !== null && (!samePins(pins, loaded.pinned) || !sameVisibility(visibility, loaded.serverVisibility));

  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      onSaved(await saveDashboardLayout({ projects: pins, servers: visibility }));
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save your dashboard.');
      setSaving(false);
    }
  };

  const close = () => {
    if (!saving) onClose();
  };

  // Escape closes from anywhere in the dialog, including while it is still
  // loading and nothing inside it can hold focus yet.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [saving, onClose]);

  /** One row of the right-hand list: what it is, and the controls to arrange it. */
  const listRow = (
    key: string,
    icon: React.ReactNode,
    title: string,
    subtitle: string | null,
    controls: { onUp: () => void; onDown: () => void; onRemove: () => void; first: boolean; last: boolean },
  ) => (
    <li key={key} className="flex items-center gap-2.5 rounded-lg border border-slate-700/70 bg-slate-900/40 py-2 pl-3 pr-1.5">
      {icon}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm text-slate-100">{title}</div>
        {subtitle && <div className="truncate text-xs text-slate-400">{subtitle}</div>}
      </div>
      <button
        type="button"
        onClick={controls.onUp}
        disabled={controls.first}
        aria-label={`Move ${title} up`}
        className={ROW_BUTTON}
      >
        <ArrowUp className="w-4 h-4" />
      </button>
      <button
        type="button"
        onClick={controls.onDown}
        disabled={controls.last}
        aria-label={`Move ${title} down`}
        className={ROW_BUTTON}
      >
        <ArrowDown className="w-4 h-4" />
      </button>
      <button
        type="button"
        onClick={controls.onRemove}
        aria-label={`Remove ${title} from your dashboard`}
        className="rounded-md p-1 text-slate-400 hover:bg-slate-700/60 hover:text-rose-300"
      >
        <X className="w-4 h-4" />
      </button>
    </li>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="customize-dashboard-title"
    >
      <div className="absolute inset-0 bg-black/60" onClick={close} />
      <div
        ref={dialogRef}
        className="relative flex max-h-[85vh] w-full max-w-3xl flex-col rounded-xl border border-slate-700 bg-slate-800 text-roomy shadow-xl shadow-black/40"
      >
        <div className="flex items-start gap-3 border-b border-slate-700/70 px-5 py-4">
          <div className="min-w-0 flex-1">
            <h2 id="customize-dashboard-title" className="text-[15px] font-semibold text-slate-100">
              Customize dashboard
            </h2>
            <p className="mt-0.5 text-sm text-slate-400">Pick the projects and servers it shows, in order.</p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-700/60 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {!loaded ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-10 text-sm text-slate-400">
            {loadError ? (
              <>
                <p role="alert" className="text-rose-300">{loadError}</p>
                <button
                  type="button"
                  onClick={() => setLoadAttempt((n) => n + 1)}
                  className={SECONDARY_BUTTON}
                >
                  Try again
                </button>
              </>
            ) : (
              <Loader2 className="w-5 h-5 animate-spin" aria-label="Loading projects" />
            )}
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 divide-slate-700/70 overflow-y-auto md:grid-cols-2 md:divide-x md:overflow-hidden">
            {/* The catalog. */}
            <section aria-label="Everything you can show" className="md:min-h-0 flex flex-col">
              <div className="px-5 pt-4 pb-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search projects or servers"
                    aria-label="Search projects or servers"
                    autoFocus
                    className="h-9 w-full rounded-lg border border-slate-600 bg-slate-900 pl-9 pr-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
                  />
                </div>
              </div>
              <div className="md:flex-1 md:min-h-0 md:overflow-y-auto px-3 pb-4">
                {matches.length === 0 && (
                  <p className="px-2 py-6 text-sm text-slate-400">
                    {query.trim() ? `No projects match “${query.trim()}”.` : 'You are not on any server yet.'}
                  </p>
                )}
                {matches.map((server) => (
                  <div key={server.id} className="mt-2">
                    {/* The server's own tickbox — the roster is a choice like
                        the pins are, not a fixed list bolted under them. */}
                    <label className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-slate-700/40">
                      <input
                        type="checkbox"
                        checked={isServerShown(visibility, server.id)}
                        onChange={() => setVisibility((v) => toggleServerChoice(v, server.id, allServerIds))}
                        aria-label={`Show ${server.name}`}
                        className="accent-blue-300"
                      />
                      <ServerIcon name={server.name} iconUrl={server.iconUrl} size="sm" />
                      <span className="truncate text-sm font-semibold text-slate-100">
                        {server.name}
                      </span>
                    </label>
                    {server.projects.length === 0 ? (
                      <p className="py-1 pl-8 pr-2 text-xs text-slate-400">No projects yet</p>
                    ) : (
                      <ul className="pl-6">
                        {server.projects.map((project) => {
                          const ref = { serverId: server.id, projectId: project.id };
                          const checked = isPinned(pins, ref);
                          return (
                            <li key={project.id}>
                              <label
                                className={`flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm ${
                                  !checked && atLimit ? 'cursor-not-allowed text-slate-500' : 'cursor-pointer text-slate-200 hover:bg-slate-700/40'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={!checked && atLimit}
                                  onChange={() => setPins((current) => togglePin(current, ref))}
                                  className="accent-blue-300"
                                />
                                <span className="truncate">{project.name}</span>
                              </label>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            </section>

            {/* The dashboard as it will look. */}
            <section aria-label="On your dashboard" className="flex flex-col border-t border-slate-700/70 md:min-h-0 md:border-t-0">
              <div className="md:flex-1 md:min-h-0 md:overflow-y-auto px-3 pb-4">
                <div className="px-2 pt-4 pb-2 flex items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-100">Pinned projects</h3>
                  <span className={`text-xs tabular-nums ${atLimit ? 'text-amber-300' : 'text-slate-400'}`}>
                    {pins.length} / {MAX_DASHBOARD_PINS}
                  </span>
                </div>
                {pins.length === 0 ? (
                  <p className="px-2 py-3 text-sm text-slate-400">No projects pinned</p>
                ) : (
                  <ol className="space-y-1">
                    {pins.map((pin, index) => {
                      const label = labels.get(pinKey(pin));
                      const name = label?.projectName ?? pin.projectId;
                      return listRow(
                        pinKey(pin),
                        <Folder className="w-4 h-4 text-slate-400 shrink-0" aria-hidden />,
                        name,
                        label?.server.name ?? null,
                        {
                          onUp: () => setPins((current) => moveItem(current, index, -1)),
                          onDown: () => setPins((current) => moveItem(current, index, 1)),
                          onRemove: () => setPins((current) => togglePin(current, pin)),
                          first: index === 0,
                          last: index === pins.length - 1,
                        },
                      );
                    })}
                  </ol>
                )}

                <div className="px-2 pt-5 pb-2 flex items-baseline justify-between gap-2">
                  <h3 className="text-sm font-semibold text-slate-100">Servers</h3>
                  {visibility.mode === 'all' ? (
                    <span className="text-xs text-slate-400">all {catalog.length}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setVisibility(showAllServers)}
                      className="text-sm text-blue-300 hover:text-blue-200"
                    >
                      Show all servers
                    </button>
                  )}
                </div>
                {visibility.mode === 'all' ? (
                  <p className="px-2 py-3 text-sm text-slate-400">Every server, including ones you join later.</p>
                ) : chosenServers.length === 0 ? (
                  <p className="px-2 py-3 text-sm text-slate-400">No servers</p>
                ) : (
                  <ol className="space-y-1">
                    {chosenServers.map((server, index) =>
                      listRow(
                        server.id,
                        <Server className="w-4 h-4 text-slate-400 shrink-0" aria-hidden />,
                        server.name,
                        null,
                        {
                          onUp: () => setVisibility((v) => moveChosenServer(v, index, -1)),
                          onDown: () => setVisibility((v) => moveChosenServer(v, index, 1)),
                          onRemove: () => setVisibility((v) => toggleServerChoice(v, server.id, allServerIds)),
                          first: index === 0,
                          last: index === chosenServers.length - 1,
                        },
                      ),
                    )}
                  </ol>
                )}
                {/* A pin whose server is hidden still shows as a project card —
                    naming that here stops it reading as a bug. */}
                {visibility.mode === 'chosen' &&
                  pins.some((pin) => !visibility.serverIds.includes(pin.serverId) && serversById.has(pin.serverId)) && (
                    <p className="px-2 pt-3 text-xs text-slate-400">
                      Pinned projects appear even when their server is hidden.
                    </p>
                  )}
              </div>
            </section>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-700/70 px-5 py-3">
          {saveError && (
            <p role="alert" className="mr-auto text-sm text-rose-300">
              {saveError}
            </p>
          )}
          <button
            type="button"
            onClick={close}
            disabled={saving}
            className={SECONDARY_BUTTON}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!dirty || saving}
            className={PRIMARY_BUTTON}
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
