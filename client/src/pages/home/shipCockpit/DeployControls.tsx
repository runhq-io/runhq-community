/**
 * DeployControls — the cockpit's per-project deploy trigger, mirroring the
 * Deploy tab's trigger bar in compact form: an environment `<select>` plus a
 * split Deploy button whose caret offers "Force deploy (skip tests)" when the
 * selected environment has a test command.
 *
 * Renders in BOTH cockpit modes, with the cockpit's usual data discipline:
 *
 *  - Selected-project mode gets live enrichment (workspace session + tank) and
 *    behaves exactly like before — disabled with an explanatory reason while a
 *    deploy runs, when the server is unreachable, or when the user lacks
 *    manage_project (the workspace's 403 is shown verbatim, never hidden).
 *  - All-projects mode renders from the MIRRORED overview (deploy-queue env
 *    list) so mounting never touches a workspace; the session + full env
 *    config (branch, test command) are fetched lazily on the first interaction
 *    with the control — one server, one explicit user intent — and the deploy
 *    itself awaits that mint. This preserves the page's no-wake-stampede
 *    guarantee while making every project card deployable.
 *
 * The force-deploy menu is a fixed-position portal (useAnchoredPopover) so the
 * project card's overflow-hidden section can't crop it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Loader2, Rocket } from 'lucide-react';
import { GithubApiError, type Conn } from '@/api/githubApi';
import { useAnchoredPopover } from '@/hooks/useAnchoredPopover';
import type { ShipDeploy, ShipProject } from '@/lib/shipOverview';
import { getWorkspaceConn } from '@/lib/serverSessions';
import { fetchTank, triggerDeploy, type ShipTankEnvironment } from '@/lib/workspaceShip';
import type { ProjectEnrichment } from './useProjectEnrichment';

interface Props {
  project: ShipProject;
  /**
   * Live workspace enrichment when this project is the selected one; null in
   * All-projects mode, where the session is minted lazily on interaction.
   */
  enrichment: ProjectEnrichment | null;
  /**
   * The deploy currently in flight for this project (mirrored, or the page's
   * optimistic record right after triggering) — gates re-triggering.
   */
  runningDeploy: ShipDeploy | null;
  /** Called after a deploy was accepted — the caller records it and refetches. */
  onDeployed: (env: { environmentId: string; environmentName: string | null }) => void;
}

const FORCE_MENU_WIDTH = 232;

/** Lazily-fetched workspace target for All-projects mode. */
interface LazyTarget {
  conn: Conn;
  environments: ShipTankEnvironment[];
}

export function DeployControls({ project, enrichment, runningDeploy, onDeployed }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedEnvId, setSelectedEnvId] = useState<string>('');
  const [forceMenuOpen, setForceMenuOpen] = useState(false);
  const caretRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuPos = useAnchoredPopover(forceMenuOpen, caretRef, menuRef, FORCE_MENU_WIDTH, 'right');

  // ---- All-projects mode: lazy workspace target ---------------------------
  // The promise ref is the single-flight guard (interaction handlers can fire
  // several times before the mint resolves); the state mirror re-renders the
  // control once full env config (branch, testCommand) is known. A failed
  // attempt clears the ref so the next interaction retries — a machine that
  // was waking up shouldn't leave the control dead.
  const lazyPromiseRef = useRef<Promise<LazyTarget> | null>(null);
  const [lazyTarget, setLazyTarget] = useState<LazyTarget | null>(null);
  const [lazyLoading, setLazyLoading] = useState(false);

  // Reset per-project lazy state if this control is ever re-pointed.
  const projectIdent = `${project.serverId}/${project.projectId}`;
  const prevIdentRef = useRef(projectIdent);
  useEffect(() => {
    if (prevIdentRef.current === projectIdent) return;
    prevIdentRef.current = projectIdent;
    lazyPromiseRef.current = null;
    setLazyTarget(null);
    setLazyLoading(false);
    setError(null);
    setSelectedEnvId('');
  }, [projectIdent]);

  const ensureLazyTarget = useCallback((): Promise<LazyTarget> => {
    if (!lazyPromiseRef.current) {
      const ident = projectIdent;
      setLazyLoading(true);
      const promise = (async (): Promise<LazyTarget> => {
        const conn = await getWorkspaceConn(project.serverId);
        const tank = await fetchTank(conn, project.projectId);
        return { conn, environments: tank?.deployConfig?.environments ?? [] };
      })();
      lazyPromiseRef.current = promise;
      promise.then(
        (target) => {
          if (prevIdentRef.current !== ident) return;
          setLazyTarget(target);
          setLazyLoading(false);
        },
        () => {
          if (prevIdentRef.current !== ident) return;
          lazyPromiseRef.current = null; // next interaction retries
          setLazyLoading(false);
        },
      );
    }
    return lazyPromiseRef.current;
  }, [project.serverId, project.projectId, projectIdent]);

  // First user intent on the control (opening the env select, pressing the
  // button…) warms the workspace target so the full env config — and with it
  // the force-deploy caret — is there by the time the deploy is clicked.
  const warm = useCallback(() => {
    if (enrichment) return;
    void ensureLazyTarget().catch(() => {
      /* surfaced on the deploy attempt; warming is best-effort */
    });
  }, [enrichment, ensureLazyTarget]);

  // ---- Environment list resolution ---------------------------------------
  // Live (tank) config wins — it carries branch/testCommand. Until it exists,
  // the mirrored deploy-queue env list (id + name, configured order) keeps the
  // select usable without touching the workspace.
  const liveEnvs: ShipTankEnvironment[] | null = enrichment
    ? enrichment.environments.status === 'ready'
      ? enrichment.environments.data
      : null
    : lazyTarget?.environments ?? null;
  const mirroredEnvs: ShipTankEnvironment[] = (project.deployQueue?.environments ?? []).map((e) => ({
    id: e.id,
    name: e.name,
  }));
  const environments = liveEnvs ?? mirroredEnvs;
  const envsKnown = liveEnvs != null; // full config (incl. testCommand) resolved

  // Queued-for-deploy count per environment, from the mirrored overview. An
  // env missing here (config changed since the workspace's last mirror push)
  // simply shows no count — the deploy itself is unaffected.
  const queuedByEnv = new Map((project.deployQueue?.environments ?? []).map((e) => [e.id, e.queued]));

  // Keep a valid environment selected as the list resolves/changes.
  useEffect(() => {
    if (environments.length === 0) return;
    if (!environments.some((e) => e.id === selectedEnvId)) {
      setSelectedEnvId(environments[0].id);
    }
  }, [environments, selectedEnvId]);

  const selectedEnv = environments.find((e) => e.id === selectedEnvId) ?? null;

  // ---- Gating -------------------------------------------------------------
  // Deploys are serialized per environment on the workspace, so only a run
  // against the SELECTED env blocks the button (a record without an env id —
  // legacy mirror — conservatively blocks everything).
  const runningBlocksSelected =
    runningDeploy != null && (runningDeploy.environmentId == null || runningDeploy.environmentId === selectedEnvId);

  const enrichLoading =
    enrichment != null &&
    (enrichment.environments.status === 'loading' || enrichment.environments.status === 'idle');

  const disabledReason = runningBlocksSelected
    ? `A deploy to ${runningDeploy?.environmentName ?? 'an environment'} is already running`
    : enrichment?.serverError != null
      ? 'Server unreachable'
      : enrichment?.environments.status === 'error'
        ? `Couldn't load deploy environments (${enrichment.environments.error})`
        : enrichment != null && enrichment.conn == null
          ? 'Connecting to server…'
          : enrichLoading && environments.length === 0
            ? 'Connecting to server…'
            : environments.length === 0 && envsKnown
              ? 'No deploy environments configured'
              : null;

  // With no envs known yet (All-projects, empty/stale mirror) the button stays
  // enabled: clicking it fetches the real config instead of deploying blind.
  const mustResolveFirst = environments.length === 0 && !envsKnown && enrichment == null;

  // ---- Actions ------------------------------------------------------------
  const deploy = useCallback(
    async (skipTests: boolean) => {
      setError(null);
      if (mustResolveFirst) {
        // First click on a mirror-less project: resolve the env list so the
        // operator can pick one — never auto-deploy an environment they
        // haven't seen.
        try {
          const target = await ensureLazyTarget();
          if (target.environments.length === 0) setError('No deploy environments configured');
        } catch (e) {
          setError(e instanceof Error ? e.message : 'Server unreachable');
        }
        return;
      }
      if (!selectedEnv) return;
      setBusy(true);
      try {
        const conn = enrichment ? enrichment.conn : (await ensureLazyTarget()).conn;
        if (!conn) throw new Error('Server unreachable');
        await triggerDeploy(conn, project.projectId, selectedEnv.id, { skipTests });
        onDeployed({ environmentId: selectedEnv.id, environmentName: selectedEnv.name ?? null });
      } catch (e) {
        setError(e instanceof GithubApiError ? e.message : e instanceof Error ? e.message : 'Deploy failed');
      } finally {
        setBusy(false);
      }
    },
    [mustResolveFirst, selectedEnv, enrichment, ensureLazyTarget, project.projectId, onDeployed],
  );

  // Force-deploy caret only when the selected env is KNOWN to have a test
  // phase — same rule as the Deploy tab; mirrored-only data can't know, and
  // the warm() fetch resolves it on first interaction.
  const selectedEnvHasTests = !!(envsKnown && selectedEnv?.testCommand?.trim());

  useEffect(() => {
    if (!forceMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (caretRef.current?.contains(e.target as Node) || menuRef.current?.contains(e.target as Node)) return;
      setForceMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [forceMenuOpen]);

  const deployDisabled = disabledReason != null || busy || (!mustResolveFirst && !selectedEnv);

  const envLabel = (env: ShipTankEnvironment): string => {
    const queued = queuedByEnv.get(env.id);
    return [
      env.name || env.id,
      env.branch ? env.branch : null,
      queued != null && queued > 0 ? `${queued} queued` : null,
    ]
      .filter(Boolean)
      .join(' · ');
  };

  return (
    <div className="shrink-0 flex flex-col items-end gap-1" onPointerDownCapture={warm} onFocusCapture={warm}>
      <div className="flex items-center gap-2">
        {environments.length > 0 && (
          <select
            aria-label="Deploy environment"
            value={selectedEnvId}
            onChange={(e) => setSelectedEnvId(e.target.value)}
            disabled={busy}
            className="max-w-[13rem] px-2 py-1.5 rounded-md bg-slate-900 border border-slate-600 text-xs text-slate-100 focus:outline-none focus:border-sky-500"
          >
            {environments.map((env) => (
              <option key={env.id} value={env.id}>
                {envLabel(env)}
              </option>
            ))}
          </select>
        )}
        <div className="inline-flex">
          <button
            onClick={() => void deploy(false)}
            disabled={deployDisabled}
            title={disabledReason ?? undefined}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border transition-colors ${
              selectedEnvHasTests ? 'rounded-l-md' : 'rounded-md'
            } ${
              deployDisabled
                ? 'text-slate-500 border-slate-700 cursor-not-allowed'
                : 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20'
            }`}
          >
            {busy || (lazyLoading && mustResolveFirst) ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Rocket className="w-3.5 h-3.5" />
            )}
            {busy ? 'Deploying…' : 'Deploy'}
          </button>
          {selectedEnvHasTests && (
            <button
              ref={caretRef}
              type="button"
              aria-label="More deploy options"
              onClick={() => setForceMenuOpen((o) => !o)}
              disabled={deployDisabled}
              className={`inline-flex items-center px-1 rounded-r-md border border-l-0 transition-colors ${
                deployDisabled
                  ? 'text-slate-500 border-slate-700 cursor-not-allowed'
                  : 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20'
              }`}
            >
              <ChevronDown className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {forceMenuOpen &&
        createPortal(
          <div
            ref={menuRef}
            style={{
              position: 'fixed',
              top: menuPos?.top ?? 0,
              left: menuPos?.left ?? 0,
              width: FORCE_MENU_WIDTH,
              visibility: menuPos ? undefined : 'hidden',
            }}
            className="z-50 rounded-md border border-slate-600 bg-slate-800 shadow-xl overflow-hidden"
          >
            <button
              type="button"
              onClick={() => {
                setForceMenuOpen(false);
                if (window.confirm(`Skip tests and deploy ${selectedEnv?.name || selectedEnv?.id} directly?`)) {
                  void deploy(true);
                }
              }}
              className="block w-full text-left px-3 py-2 text-xs text-slate-200 hover:bg-slate-700 whitespace-nowrap"
            >
              Force deploy (skip tests)
            </button>
          </div>,
          document.body,
        )}

      {error && (
        <div className="max-w-[16rem] text-right text-xs text-red-300 truncate" title={error}>
          {error}
        </div>
      )}
    </div>
  );
}
