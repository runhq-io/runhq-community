/**
 * useDeployPanel — the headless state machine behind the Deploy surface.
 *
 * Everything about *what the Deploy tab knows* lives here: the deploy history,
 * which record is open, the staged-ticket previews, triggering/stopping a run,
 * and the reconciliation of live `deploy:update` events against all of it. The
 * renderers (the web Deploy tab and the native mobile Deploy pane) are then
 * pure presentation over this hook's return value.
 *
 * That split is deliberate rather than cosmetic. This state machine is where
 * all the genuinely subtle behavior lives — the trigger()-vs-WS ordering race,
 * the out-of-order `pending()` responses, the "default the selection, never
 * override it" reconnect rule — and every one of those rules is identical on a
 * phone and on a desktop. Duplicating them per platform would mean duplicating
 * each fix, so they are written once and consumed twice.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_DEPLOY_ENV_COLOR, deployAuditCooldown, deployAuditsForEnvironment, isStagedForDeploy, type DeployAuditCooldown } from '@runhq/server-protocol';
import type { DeployAudit, DeployEnvironment, DeployPendingPreview, DeployRecord, QueuedDeploy, Todo } from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';
import { useProjectStore } from '../stores/projectStore';

import {
  PENDING_DEPLOY_ID,
  defaultTabFor,
  upsertDeployRecord,
  type DeployDetailTab,
} from './deployFormat';

/**
 * A clock that advances every `intervalMs` (a second by default) while
 * `active`, and holds still otherwise. Drives the elapsed timer on a running
 * deploy without re-rendering the whole history list every second once
 * nothing is running.
 */
export function useTickingClock(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return now;
}

export interface UseDeployPanelOptions {
  projectId: string;
  /** The project's configured deploy environments (stable identity per render). */
  environments: DeployEnvironment[];
  /** The project's configured audits (`deployConfig.audits`); absent = none. */
  audits?: DeployAudit[];
  /** Whether the viewer holds Manage Project — gates deploy/stop and the preview. */
  isAdmin: boolean;
  /** The project's queued deploys (`Project.queuedDeploys`); absent = none. */
  queuedDeploys?: QueuedDeploy[];
  /**
   * A deploy to open — the one a shared link names. It wins the default
   * selection when history loads, and a later change (a link followed while
   * the panel is already open) opens the newly named one. An id the history
   * doesn't hold changes nothing.
   */
  requestedDeployId?: string | null;
}

export interface DeployPanel {
  // --- environment selection -------------------------------------------------
  environments: DeployEnvironment[];
  selectedEnvId: string;
  selectedEnv: DeployEnvironment | null;
  /** Select a target environment, invalidating any in-flight preview request. */
  selectEnv: (envId: string) => void;
  /** An environment's configured color, falling back to the neutral default. */
  envColorById: (id: string | null | undefined) => string;

  // --- history + selection ---------------------------------------------------
  history: DeployRecord[];
  selectedDeployId: string | null;
  selectedDeploy: DeployRecord | null;
  /** True when the pinned synthetic "Next deploy" row is open. */
  isPendingSelected: boolean;
  /** Whether the "Next deploy" row is offered at all (deployers only). */
  showPending: boolean;
  /** Open a history row (or {@link PENDING_DEPLOY_ID}), landing on its default tab. */
  selectDeploy: (id: string) => void;

  // --- detail pane -----------------------------------------------------------
  detailTab: DeployDetailTab;
  setDetailTab: (tab: DeployDetailTab) => void;
  /** The open record is itself streaming — render its live terminal. */
  showLiveTerminal: boolean;
  /** Staged preview for the SELECTED env, or null if it belongs to another env. */
  previewPending: DeployPendingPreview | null;
  /** Tickets the open row ships (staged preview, or the shipped snapshot). */
  selectedTasks: Array<{ canonicalTaskId: string; todoId: string; title: string }>;
  selectedTaskCount: number;

  // --- actions ---------------------------------------------------------------
  /** A deploy already running for the selected env — {@link deploy} then queues behind it. */
  runningForSelectedEnv: DeployRecord | null;
  /** The deploy queued behind {@link runningForSelectedEnv}, if any (one per environment). */
  queuedForSelectedEnv: QueuedDeploy | null;
  /** Drop the selected environment's queued deploy. */
  cancelQueued: () => Promise<void>;
  /** A {@link cancelQueued} is in flight. */
  cancellingQueued: boolean;
  /** The open row when it is a live run — what Stop acts on. */
  stoppableRecord: DeployRecord | null;
  triggering: boolean;
  /** Id of the run we've asked to halt, until it finalizes. */
  stopRequestedId: string | null;
  error: string | null;
  clearError: () => void;

  /**
   * What the next deploy runs — the launcher's checklist. Reset to the
   * environment's defaults whenever the environment changes: tests ticked
   * when it has a test command, each audit as configured (`enabled`).
   */
  plan: DeployPlan;
  /**
   * Start a deploy of the selected environment running exactly {@link plan} —
   * or, while one is running there, queue it to start when that one ends
   * (replacing a deploy queued there before).
   */
  deploy: () => Promise<void>;
  /** Deploy `rec`'s environment again with the steps `rec` ran — after fixing what stopped it. */
  redeploy: (rec: DeployRecord) => Promise<void>;
  /** Untick (true) or tick back (false) an audit the running deploy has not reached (deployAuditSkipToggleable). */
  setAuditSkipped: (rec: DeployRecord, auditId: string, skipped: boolean) => Promise<void>;
  /** Audit ids whose untick / tick-back is in flight. */
  togglingAuditIds: ReadonlySet<string>;
  stop: () => Promise<void>;

  /** Ticking clock (1Hz while anything is running) for elapsed durations. */
  now: number;
}

/** The steps the next deploy will run, as the launcher's checklist shows and edits them. */
export interface DeployPlan {
  /** The selected environment has a test command to run. */
  hasTests: boolean;
  runTests: boolean;
  setRunTests: (run: boolean) => void;
  /** The audits configured for the selected environment, in run order. */
  audits: DeployAudit[];
  /** Ids of {@link audits} this deploy will run. */
  auditIds: string[];
  setAuditRun: (auditId: string, run: boolean) => void;
  /** The {@link audits} cooling down, by id — unticked by default until `dueAt`. */
  cooldowns: Record<string, DeployAuditCooldown>;
  /** When {@link cooldowns} was worked out — what their time left reads against. */
  cooldownsAt: number;
}

export function useDeployPanel({ projectId, environments, audits: configuredAudits, isAdmin, queuedDeploys, requestedDeployId = null }: UseDeployPanelOptions): DeployPanel {
  const [selectedEnvId, setSelectedEnvId] = useState<string>(() => environments[0]?.id ?? '');
  const [history, setHistory] = useState<DeployRecord[]>([]);
  const [triggering, setTriggering] = useState(false);
  // Id of the deploy we've asked to halt; drives the "Stopping…" affordance until
  // that run actually finalizes (its SIGINT may take up to the escalation grace).
  const [stopRequestedId, setStopRequestedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Master-detail selection: which deploy's row is open, and which of its panes
  // (Tests / Deploy log / shipped Tickets) is showing.
  const [selectedDeployId, setSelectedDeployId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DeployDetailTab>('deploy');
  // Read-only preview of the merged/staged tickets the next deploy to the
  // selected environment would promote. Only meaningful for users who can deploy.
  const [pending, setPending] = useState<DeployPendingPreview | null>(null);
  // Staged-ticket preview for a RUNNING deploy whose environment differs from the
  // one the trigger bar is pointed at. Kept separate from `pending` so fetching
  // it never clobbers the "Next deploy" preview for the selected env. When the
  // running deploy targets the selected env, `pending` already covers it and this
  // stays null (see the effect + `runningEnvPending` below).
  const [runningPending, setRunningPending] = useState<DeployPendingPreview | null>(null);
  // The pinned "Next deploy" row is only shown to users who can trigger a deploy
  // (the preview endpoint is gated the same way).
  const showPending = !!isAdmin;

  // Mirrors of `history` and `selectedDeployId`, so the `onUpdate` subscription
  // (deps: [projectId]) can read current values without re-subscribing on every
  // change — and, critically, so the "is the operator already watching a
  // running deploy" / "is this deploy already present" checks below can be
  // resolved synchronously from a ref. `historyRef` is kept fresh at the write
  // site (see `commitHistory` below); `selectedDeployIdRef` via a passive effect
  // (nothing reads it in the same tick it's written).
  //
  // `historyRef` is the SYNCHRONOUS source of truth for "latest history". Every
  // history write goes through `commitHistory`, which assigns the ref at the
  // CALL SITE — synchronously and unconditionally — and only then mirrors the
  // value into React render state. Crucially the assignment is NOT inside the
  // `setHistory` updater: React runs an updater eagerly only when no update is
  // already queued, so an updater-side assignment could be DEFERRED behind a
  // pending lane and a same-tick read would go stale. Assigning here makes the
  // ref correct for same-tick reads regardless of React's scheduling — the
  // window where the live WS `onUpdate` sets history and a slow `trigger()`
  // promise resolves in the SAME tick (before any commit/effect) can no longer
  // let `deploy()`'s `historyRef.current` presence check read a pre-update value
  // and clobber the newer WS state. The updater form receives `historyRef.current`
  // as `prev` (the ref, being written on every commit, IS the latest history);
  // `setHistory` uses the value form so render state simply mirrors the ref.
  const historyRef = useRef<DeployRecord[]>([]);
  const commitHistory = useCallback(
    (next: DeployRecord[] | ((prev: DeployRecord[]) => DeployRecord[])) => {
      const value =
        typeof next === 'function'
          ? (next as (p: DeployRecord[]) => DeployRecord[])(historyRef.current)
          : next;
      historyRef.current = value; // synchronous, unconditional — the source of truth
      setHistory(value);          // render state mirrors the ref
    },
    [],
  );
  const selectedDeployIdRef = useRef<string | null>(null);
  useEffect(() => { selectedDeployIdRef.current = selectedDeployId; }, [selectedDeployId]);
  // Guards the "keep a valid deploy selected" effect below against firing on
  // the transient (history: [], selectedDeployId: null) render that exists for
  // one synchronous flush after a mount/project-switch reset — BEFORE
  // `loadHistory`'s async fetch resolves. Without this, that effect would
  // pre-empt the reset with its own empty-history fallback (`PENDING_DEPLOY_ID`
  // when `showPending`), which — now that `loadHistory` only DEFAULTS the
  // selection (`cur ?? ...`) instead of unconditionally overwriting it — would
  // permanently block the real default (e.g. a running deploy) from landing.
  const historyLoadedRef = useRef(false);
  // Read by `loadHistory` without making its identity (and so a refetch)
  // follow every link the panel is pointed at.
  const requestedDeployIdRef = useRef(requestedDeployId);
  requestedDeployIdRef.current = requestedDeployId;

  // Guards `refreshPending` against an out-of-order response: switching the
  // target env (or refetching after a deploy finishes) can fire a second
  // request before the first resolves, and network timing gives no guarantee
  // the first request resolves first. Only the result of the MOST RECENT
  // request is ever applied, so a slow stale-env response can't overwrite the
  // newer one just because it resolves later.
  const pendingReqRef = useRef(0);
  // The request id of the `pending()` read that is out (null when none), and
  // whether something changed since it was sent. A burst of ticket changes (a
  // deploy promotes its tickets one by one) then costs one follow-up read, not
  // one read each. The flag is owned by its read's id, not cleared by "a newer
  // id exists": `selectEnv` bumps the sequence even when it re-selects the
  // current env, which sends no newer read to clear it.
  const pendingInFlightRef = useRef<number | null>(null);
  const pendingStaleRef = useRef(false);

  // Fetch the staged-ticket preview for the selected environment. Best-effort:
  // the endpoint returns null for non-deployers / unconfigured envs, which just
  // leaves the "Next deploy" row showing 0 staged.
  const refreshPendingRef = useRef<() => void>(() => {});
  const refreshPending = useCallback(() => {
    pendingStaleRef.current = false;
    if (!isAdmin || !selectedEnvId) {
      // Bump the sequence too, so an already-in-flight request from before
      // (e.g. isAdmin flipped false, or the env cleared) can't land afterward.
      pendingReqRef.current += 1;
      pendingInFlightRef.current = null;
      setPending(null);
      return;
    }
    const reqId = ++pendingReqRef.current;
    const request = serverBridge()?.deploy?.pending?.(projectId, selectedEnvId);
    if (!request) return;
    pendingInFlightRef.current = reqId;
    void request
      .then((res) => {
        if (reqId === pendingReqRef.current) setPending(res);
      })
      .finally(() => {
        if (pendingInFlightRef.current !== reqId) return; // a newer read is out and owns the flags
        pendingInFlightRef.current = null;
        // Read again if something changed meanwhile, or if this answer was
        // dropped (superseded) with no newer read sent to replace it.
        if (pendingStaleRef.current || reqId !== pendingReqRef.current) refreshPendingRef.current();
      });
  }, [projectId, selectedEnvId, isAdmin]);
  refreshPendingRef.current = refreshPending;

  // Re-read the preview because what it is made of changed: now when no read is
  // out, else once the current one returns (its answer may predate the change).
  const invalidatePending = useCallback(() => {
    if (pendingInFlightRef.current !== null) pendingStaleRef.current = true;
    else refreshPendingRef.current();
  }, []);

  // Refetch whenever the target env (or project/permission) changes.
  useEffect(() => { refreshPending(); }, [refreshPending]);

  // Keep a valid environment selected as config changes.
  useEffect(() => {
    if (!environments.some((e) => e.id === selectedEnvId)) {
      // Invalidate any in-flight old-env `pending()` request the instant the env
      // changes out from under us, mirroring `selectEnv` — so a stale response
      // can't land under the newly-selected env.
      pendingReqRef.current += 1;
      setSelectedEnvId(environments[0]?.id ?? '');
    }
  }, [environments, selectedEnvId]);

  // Invalidate any in-flight old-env `pending()` request the instant the operator
  // switches, SYNCHRONOUSLY — `refreshPending` only bumps this ref later (from its
  // effect, after commit), so without this an old-env response resolving in the
  // gap would still pass its `reqId === pendingReqRef.current` check and show the
  // wrong env's staged tickets under the newly-selected env.
  const selectEnv = useCallback((envId: string) => {
    pendingReqRef.current += 1;
    setSelectedEnvId(envId);
  }, []);

  // Fetch deploy history and reconcile local state: sort most-recent-first and
  // default the selection. The live terminal itself is no longer tracked here —
  // it derives from whichever record is selected (see `showLiveTerminal` below),
  // so a still-running deploy's terminal is restored simply by it being selected.
  // Extracted so both the mount/project-change effect AND the reconnect resync
  // below can drive it. The optional `cancelledRef` lets the mount effect drop a
  // late resolution after unmount/project switch.
  //
  // Selection is only ever DEFAULTED here, never overridden: `cur ?? ...` leaves
  // an operator's existing selection alone on a reconnect refetch, so resyncing
  // history after a dropped socket doesn't bounce them off a deploy they were
  // deliberately viewing.
  const loadHistory = useCallback((cancelledRef?: { current: boolean }) => {
    void serverBridge()?.deploy?.history(projectId).then((list) => {
      if (cancelledRef?.current) return;
      historyLoadedRef.current = true;
      const records = [...(list ?? [])].sort((a, b) => b.startedAt - a.startedAt);
      commitHistory(records);
      const running = records.filter((r) => r.outcome === 'running' && r.terminalId)[0];
      // Open the in-flight deploy by default so the live feed is front-and-centre.
      // With nothing running, land on the "Next deploy" preview so the operator
      // sees what's about to ship; otherwise fall back to the most recent entry.
      // A deploy a link asked for comes before all of those.
      const requested = requestedDeployIdRef.current;
      const defaultId = (requested && records.some((r) => r.id === requested) ? requested : null)
        ?? running?.id ?? (showPending ? PENDING_DEPLOY_ID : records[0]?.id ?? null);
      setSelectedDeployId((cur) => cur ?? defaultId);
      const defaultRec = defaultId === PENDING_DEPLOY_ID ? null : records.find((r) => r.id === defaultId) ?? null;
      setDetailTab(defaultRec ? defaultTabFor(defaultRec) : 'tickets');
    });
  }, [projectId, showPending, commitHistory]);

  // Load history on mount / project change. Reset selection first so a project
  // switch re-applies the default selection (the reconnect resync below must
  // NOT do this — it preserves whatever the operator is currently viewing). The
  // deploy session lives on the server (a background PTY), so reopening the tab
  // after closing the window must restore the live terminal — attaching to the
  // terminal replays the server-buffered output.
  useEffect(() => {
    const cancelledRef = { current: false };
    historyLoadedRef.current = false;
    commitHistory([]);
    setSelectedDeployId(null);
    loadHistory(cancelledRef);
    return () => { cancelledRef.current = true; };
  }, [projectId, loadHistory, commitHistory]);

  // Reconnect resync: live `deploy:update` events fired while the socket was
  // disconnected are lost (there is no replay), so a long deploy can finish
  // during the gap and leave stale state. Refetch history whenever the socket
  // reconnects to recover anything missed. The panel is NOT remounted on
  // project switch, so a reconnect fetch for the old project could still be in
  // flight when the operator switches projects — pass a `cancelledRef` (mirroring
  // the mount effect) so the stale resolution is dropped instead of clobbering
  // the new project's state. `loadHistory`'s identity changes with `projectId`,
  // so this effect's cleanup flips the ref exactly on project switch/unmount.
  useEffect(() => {
    const cancelledRef = { current: false };
    const unsub = serverBridge()?.connection?.onConnected?.(() => loadHistory(cancelledRef));
    return () => { cancelledRef.current = true; unsub?.(); };
  }, [loadHistory]);

  // Live updates for every viewer (running → success/failure, task-update patch).
  // The live terminal is no longer tracked separately — it's derived from
  // whichever record is selected, so a finished deploy's terminal disappears
  // automatically once its updated (non-running, `terminalId: null`) record
  // lands in `history` and `selectedDeploy` re-derives from it.
  useEffect(() => {
    const unsub = serverBridge()?.deploy?.onUpdate(({ projectId: pid, record }) => {
      if (pid !== projectId) return;
      // Snapshot the currently-selected record BEFORE committing — `commitHistory`
      // updates `historyRef` synchronously, so reading it afterward would compare
      // the incoming record against itself (masking a phase transition).
      const cur = selectedDeployIdRef.current;
      const curRec = cur ? historyRef.current.find((r) => r.id === cur) : null;
      commitHistory((prev) => upsertDeployRecord(prev, record));
      if (record.outcome === 'running') {
        // A deploy is in flight — adopt it as the selection only when we
        // aren't already showing a running one (covers a deploy started from
        // another window/viewer). If the operator is watching a *different*
        // running deploy, leave their selection alone.
        if (curRec?.outcome !== 'running') {
          setSelectedDeployId(record.id);
          // Open the tab where its live terminal renders (Tests during the test
          // phase, Deploy during the deploy phase) — the operator may currently
          // be parked on the "Next deploy" Tickets tab.
          setDetailTab(defaultTabFor(record));
        } else if (cur === record.id && curRec.phase !== record.phase) {
          // The deploy we're already watching advanced to its next phase
          // (test → deploy): follow the live terminal to that phase's tab so
          // the feed keeps streaming in view instead of vanishing.
          setDetailTab(defaultTabFor(record));
        }
      }
      // A finished deploy promotes tasks, shrinking the staged set — refresh the
      // "Next deploy" preview so it reflects what's left to ship.
      if (record.outcome !== 'running') invalidatePending();
    });
    return () => { unsub?.(); };
  }, [projectId, invalidatePending, commitHistory]);

  // The staged set is made of tickets, so the preview follows them. The Deploy
  // tab is a keep-alive pane: read only on mount, an env switch and a finished
  // deploy, a ticket merged while the operator was elsewhere never showed up
  // ("0 tickets staged" beside a merged ticket) until a reload. A ticket change
  // re-reads it when it would move the set — a ticket now staged that the
  // preview lacks, or a previewed one no longer staged or gone — and a reconnect
  // re-reads it always, since changes made while disconnected were never heard.
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const environmentsRef = useRef(environments);
  environmentsRef.current = environments;
  useEffect(() => {
    if (!showPending || !selectedEnvId) return;
    const bridge = serverBridge();
    const previewed = (todoId: string): boolean =>
      !!pendingRef.current?.tickets.some((t) => t.todoId === todoId);
    const onTodo = (data: unknown): void => {
      const todo = ((data as { todo?: unknown })?.todo ?? data) as Partial<Todo> | null;
      if (!todo?.id || todo.projectId !== projectId) return;
      const staged = !todo.isArchived && !!todo.status
        && isStagedForDeploy(todo.status, selectedEnvId, environmentsRef.current);
      if (staged !== previewed(todo.id)) invalidatePending();
    };
    const onTodoDeleted = (data: unknown): void => {
      const d = data as { todoId?: string; id?: string } | string | null;
      const todoId = typeof d === 'string' ? d : d?.todoId ?? d?.id;
      if (todoId && previewed(todoId)) invalidatePending();
    };
    const unsubs = [
      bridge?.todos?.onCreated?.(onTodo),
      bridge?.todos?.onUpdated?.(onTodo),
      bridge?.todos?.onDeleted?.(onTodoDeleted),
      bridge?.connection?.onConnected?.(invalidatePending),
    ];
    return () => { for (const unsub of unsubs) unsub?.(); };
  }, [projectId, selectedEnvId, showPending, invalidatePending]);

  const selectedEnv = environments.find((e) => e.id === selectedEnvId) ?? null;

  // The launcher's checklist. Keyed by environment and by what it offers: a
  // pick made for staging does not leak into production, and a config change
  // (an audit added, a test command removed) re-derives the defaults instead
  // of keeping a stale pick.
  const envAudits = useMemo(() => deployAuditsForEnvironment(configuredAudits, selectedEnvId), [configuredAudits, selectedEnvId]);
  const hasTests = !!selectedEnv?.testCommand?.trim();
  // An audit with a cooldown starts unticked until it is due: the same rule
  // the workspace applies to a run with no explicit pick. A minute clock
  // keeps the time left current and re-ticks it the minute it falls due.
  const cooldownClock = useTickingClock(envAudits.some((a) => a.cooldownHours), 60_000);
  const cooldowns = useMemo(() => {
    const out: Record<string, DeployAuditCooldown> = {};
    for (const audit of envAudits) {
      const cooling = deployAuditCooldown(audit, history, cooldownClock);
      if (cooling) out[audit.id] = cooling;
    }
    return out;
  }, [envAudits, history, cooldownClock]);
  const planKey = `${selectedEnvId}|${hasTests}|${envAudits.map((a) => `${a.id}:${a.enabled}:${a.id in cooldowns}`).join(',')}`;
  const defaultsFor = (key: string) => ({ key, runTests: hasTests, auditIds: envAudits.filter((a) => a.enabled && !(a.id in cooldowns)).map((a) => a.id) });
  const [planState, setPlanState] = useState<{ key: string; runTests: boolean; auditIds: string[] }>(() => defaultsFor(planKey));
  const currentPlan = planState.key === planKey ? planState : defaultsFor(planKey);
  const currentPlanRef = useRef(currentPlan);
  currentPlanRef.current = currentPlan;
  const setRunTests = useCallback((run: boolean) => {
    setPlanState({ ...currentPlanRef.current, runTests: run });
  }, []);
  const setAuditRun = useCallback((auditId: string, run: boolean) => {
    const cur = currentPlanRef.current;
    const ids = new Set(cur.auditIds);
    if (run) ids.add(auditId); else ids.delete(auditId);
    setPlanState({ ...cur, auditIds: [...ids] });
  }, []);
  const plan: DeployPlan = useMemo(() => ({
    hasTests,
    runTests: hasTests && currentPlan.runTests,
    setRunTests,
    audits: envAudits,
    // In configured order.
    auditIds: envAudits.filter((a) => currentPlan.auditIds.includes(a.id)).map((a) => a.id),
    setAuditRun,
    cooldowns,
    cooldownsAt: cooldownClock,
  }), [hasTests, currentPlan.runTests, currentPlan.auditIds, envAudits, setRunTests, setAuditRun, cooldowns, cooldownClock]);
  // Resolve an environment's configured color by id (falling back to the neutral
  // default), so deploy rows and the trigger bar tint their rocket per env. A
  // history record keeps its own environmentId even after the env is edited.
  const envColorById = useCallback(
    (id: string | null | undefined): string => environments.find((e) => e.id === id)?.color || DEFAULT_DEPLOY_ENV_COLOR,
    [environments],
  );
  // A deploy running for the CURRENTLY-SELECTED environment (if any). Deploys are
  // serialized per environment — deploying staging while production runs is fine —
  // so only a same-env run disables the Deploy button for that env. A deploy
  // session lives server-side, so this surfaces one started from any window/viewer.
  const runningForSelectedEnv = useMemo(
    () => history.find((r) => r.outcome === 'running' && r.environmentId === selectedEnvId) ?? null,
    [history, selectedEnvId],
  );
  const queuedForSelectedEnv = queuedDeploys?.find((q) => q.environmentId === selectedEnvId) ?? null;
  const [cancellingQueued, setCancellingQueued] = useState(false);

  // Drives the elapsed timer on running deploys. Finished durations are fixed, so
  // once nothing is running the clock stops and the list stops re-rendering.
  const now = useTickingClock(history.some((r) => r.outcome === 'running'));

  // Keep a valid deploy selected as history changes (e.g. the open one is pruned).
  // The synthetic "Next deploy" row isn't in history, so never reset away from it.
  // Skip entirely until `loadHistory` has resolved at least once for the current
  // project: otherwise this would race the async fetch, seeing the transient
  // (history: [], selectedDeployId: null) reset and pre-empting it with its own
  // empty-history fallback before the real default (e.g. a running deploy) can
  // land — `loadHistory` only DEFAULTS the selection, it no longer overwrites it.
  useEffect(() => {
    if (!historyLoadedRef.current) return;
    if (selectedDeployId === PENDING_DEPLOY_ID) return;
    if (history.length === 0) {
      const fallback = showPending ? PENDING_DEPLOY_ID : null;
      if (selectedDeployId !== fallback) setSelectedDeployId(fallback);
      return;
    }
    if (!history.some((r) => r.id === selectedDeployId)) {
      setSelectedDeployId(showPending ? PENDING_DEPLOY_ID : history[0].id);
    }
  }, [history, selectedDeployId, showPending]);

  // Open the deploy a link names once history holds it — each named id once, so
  // the operator clicking elsewhere afterwards isn't pulled back to it. On a
  // first load `loadHistory` already defaulted to it; this covers a link
  // followed while the panel is open, and a run the history only gains later.
  const openedRequestRef = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedDeployId || openedRequestRef.current === requestedDeployId) return;
    const rec = history.find((r) => r.id === requestedDeployId);
    if (!rec) return;
    openedRequestRef.current = requestedDeployId;
    if (selectedDeployIdRef.current === requestedDeployId) return;
    setSelectedDeployId(requestedDeployId);
    setDetailTab(defaultTabFor(rec));
  }, [requestedDeployId, history]);

  const isPendingSelected = selectedDeployId === PENDING_DEPLOY_ID;
  const selectedDeploy = useMemo(
    () => history.find((r) => r.id === selectedDeployId) ?? null,
    [history, selectedDeployId],
  );
  // Show the live terminal only when the open deploy is itself the one
  // streaming — keyed off the SELECTED record's own `terminalId`, not a global
  // slot, so selecting a different concurrently-running deploy shows that
  // deploy's own terminal instead of whichever one was attached last.
  const showLiveTerminal =
    !!selectedDeploy && selectedDeploy.outcome === 'running' && !!selectedDeploy.terminalId;
  // The Stop control and the phase indicator follow the deploy the operator is
  // VIEWING: with concurrent per-env deploys the trigger bar reflects whichever
  // run's row is selected. Stop production while watching staging by selecting the
  // production row first. Null when the open row isn't a live deploy.
  const stoppableRecord = selectedDeploy && selectedDeploy.outcome === 'running' ? selectedDeploy : null;
  // For a RUNNING deploy the Tickets tab previews the set it will promote — the
  // staged preview for ITS OWN env. That's `pending` when the running deploy
  // targets the selected env, otherwise the separately-fetched `runningPending`.
  const runningEnvPending =
    selectedDeploy && selectedDeploy.environmentId === selectedEnvId ? pending : runningPending;
  // Fetch the staged preview for a running deploy whose env differs from the one
  // the trigger bar points at, so its Tickets tab can show what it's shipping
  // without disturbing the "Next deploy" preview for the selected env.
  useEffect(() => {
    if (
      isAdmin &&
      selectedDeploy?.outcome === 'running' &&
      selectedDeploy.environmentId &&
      selectedDeploy.environmentId !== selectedEnvId
    ) {
      let cancelled = false;
      void serverBridge()?.deploy?.pending?.(projectId, selectedDeploy.environmentId)?.then((res) => {
        if (!cancelled) setRunningPending(res);
      });
      return () => { cancelled = true; };
    }
    setRunningPending(null);
  }, [isAdmin, projectId, selectedDeploy?.outcome, selectedDeploy?.environmentId, selectedEnvId]);

  // Only trust the "Next deploy" staged preview when it actually belongs to the
  // currently-selected env. `pending` is fetched asynchronously, so a response
  // for a since-changed/removed env (e.g. the env dropped from deploy config
  // while its request was in flight) could otherwise render under the new env.
  // Guarding at render time closes that race independently of fetch/effect timing.
  const previewPending = pending?.environmentId === selectedEnvId ? pending : null;

  // On the "Next deploy" row the ticket list is the live staged preview; on a
  // RUNNING deploy it's the staged preview for that deploy's own env; on a
  // finished record it's the snapshot of what that run shipped.
  const selectedTasks = isPendingSelected
    ? previewPending?.tickets ?? []
    : selectedDeploy?.outcome === 'running'
      ? runningEnvPending?.environmentId === selectedDeploy.environmentId
        ? runningEnvPending?.tickets ?? []
        : []
      : selectedDeploy?.updatedTasks ?? [];
  const selectedTaskCount = isPendingSelected
    ? previewPending?.tickets.length ?? 0
    : selectedDeploy?.outcome === 'running'
      ? selectedTasks.length
      : selectedTasks.length || selectedDeploy?.updatedTaskIds?.length || 0;

  const start = useCallback(async (environmentId: string, steps: { skipTests: boolean; auditIds: string[] }) => {
    setError(null);
    setTriggering(true);
    try {
      const record = await serverBridge()!.deploy!.trigger(projectId, environmentId, steps);
      // The live WS `onUpdate` subscription may have already delivered a NEWER
      // version of this same deploy (e.g. a fast test command advanced it
      // test → deploy) while this POST was in flight. If so, `onUpdate` has
      // ALREADY seeded history + selection + tab from that newer record — this
      // stale POST reply must not touch ANY of them: not history (would clobber
      // the newer phase/terminal), and not the selection/tab side-effects
      // either (the stale `record.phase` would flip the tab back to Tests,
      // stranding the operator on "Waiting for the test phase…" while the live
      // deploy streams invisibly on the Deploy tab). Read current history via
      // the `historyRef` mirror to avoid a stale closure.
      const present = historyRef.current.some((r) => r.id === record.id);
      if (!present) {
        commitHistory((prev) => upsertDeployRecord(prev, record));
        // Open the new deploy's Tests/Deploy tab so the operator watches it live.
        setSelectedDeployId(record.id);
        // A fresh deploy opens on the tab of the phase it starts in.
        setDetailTab(defaultTabFor(record));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start deploy');
    } finally {
      setTriggering(false);
    }
  }, [projectId, commitHistory]);

  // Queue behind the run in flight. The workspace starts it when that run
  // ends — or now, when it ended meanwhile; either way the run's own
  // `deploy:update` brings it in like a run started from another window.
  const queue = useCallback(async (environmentId: string, steps: { skipTests: boolean; auditIds: string[] }) => {
    setError(null);
    setTriggering(true);
    try {
      useProjectStore.getState().applyProject(await serverBridge()!.deploy!.queue(projectId, environmentId, steps));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to queue the deploy');
    } finally {
      setTriggering(false);
    }
  }, [projectId]);

  // Exactly what the checklist shows: an unticked test step skips the gate,
  // and the audits are sent by id (an empty list runs none).
  const deploy = useCallback(async () => {
    if (!selectedEnv) return;
    const steps = { skipTests: plan.hasTests && !plan.runTests, auditIds: plan.auditIds };
    if (runningForSelectedEnv) await queue(selectedEnv.id, steps);
    else await start(selectedEnv.id, steps);
  }, [start, queue, selectedEnv, plan, runningForSelectedEnv]);

  const cancelQueued = useCallback(async () => {
    if (!selectedEnvId) return;
    setError(null);
    setCancellingQueued(true);
    try {
      useProjectStore.getState().applyProject(await serverBridge()!.deploy!.cancelQueued(projectId, selectedEnvId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel the queued deploy');
    } finally {
      setCancellingQueued(false);
    }
  }, [projectId, selectedEnvId]);

  // The same steps `rec` ran — its tests unless it skipped them, its audits
  // less any a person unticked mid-run.
  const redeploy = useCallback(async (rec: DeployRecord) => {
    await start(rec.environmentId, {
      skipTests: rec.testOutcome === 'skipped',
      auditIds: (rec.audits ?? []).filter((a) => !a.skippedBy).map((a) => a.auditId),
    });
  }, [start]);

  // Untick / tick back an audit the running deploy has not reached yet (see
  // deployAuditSkipToggleable). The ids in flight, so a box is not clicked twice.
  const [togglingAuditIds, setTogglingAuditIds] = useState<ReadonlySet<string>>(() => new Set());
  const setAuditSkipped = useCallback(async (rec: DeployRecord, auditId: string, skipped: boolean) => {
    setError(null);
    setTogglingAuditIds((prev) => new Set(prev).add(auditId));
    try {
      const record = await serverBridge()!.deploy!.setAuditSkipped(projectId, rec.id, auditId, skipped);
      commitHistory((prev) => upsertDeployRecord(prev, record));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to change the audits');
    } finally {
      setTogglingAuditIds((prev) => { const next = new Set(prev); next.delete(auditId); return next; });
    }
  }, [projectId, commitHistory]);

  const stop = useCallback(async () => {
    if (!stoppableRecord) return;
    setError(null);
    setStopRequestedId(stoppableRecord.id);
    try {
      const record = await serverBridge()!.deploy!.interrupt(projectId, stoppableRecord.id);
      // The run stays `running` until its session exits and finalizes as
      // `cancelled`; reflect the acknowledged interrupt immediately.
      commitHistory((prev) => upsertDeployRecord(prev, record));
    } catch (err) {
      setStopRequestedId(null);
      setError(err instanceof Error ? err.message : 'Failed to stop deploy');
    }
  }, [projectId, stoppableRecord, commitHistory]);

  // Clear the stopping affordance once the halted deploy has finalized (its row
  // is no longer `running`) so a subsequent deploy starts from a clean state.
  useEffect(() => {
    if (stopRequestedId && !history.some((r) => r.id === stopRequestedId && r.outcome === 'running')) {
      setStopRequestedId(null);
    }
  }, [history, stopRequestedId]);

  const selectDeploy = useCallback((id: string) => {
    setSelectedDeployId(id);
    if (id === PENDING_DEPLOY_ID) {
      setDetailTab('tickets');
      return;
    }
    const rec = historyRef.current.find((r) => r.id === id);
    if (rec) setDetailTab(defaultTabFor(rec));
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return {
    environments,
    selectedEnvId,
    selectedEnv,
    selectEnv,
    envColorById,
    history,
    selectedDeployId,
    selectedDeploy,
    isPendingSelected,
    showPending,
    selectDeploy,
    detailTab,
    setDetailTab,
    showLiveTerminal,
    previewPending,
    selectedTasks,
    selectedTaskCount,
    runningForSelectedEnv,
    queuedForSelectedEnv,
    cancelQueued,
    cancellingQueued,
    stoppableRecord,
    triggering,
    stopRequestedId,
    error,
    clearError,
    plan,
    deploy,
    redeploy,
    setAuditSkipped,
    togglingAuditIds,
    stop,
    now,
  };
}
