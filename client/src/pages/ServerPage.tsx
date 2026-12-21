import { useEffect, useState, useRef, useCallback } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router';
import { useShallow } from 'zustand/react/shallow';
import { Loader2, CreditCard, RefreshCw, AlertTriangle, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { GettingStartedPanel } from '@/components/GettingStartedPanel';
import { createProjectEvent } from '@/components/build/createProjectEvent';
import { PendingBuildLauncher } from '@/components/build/PendingBuildLauncher';
import { WorkspaceLoadFailed } from '@/components/WorkspaceLoadFailed';
import { QuickTaskModal } from '@/components/sidebar/QuickTaskModal';
import { JobNoticeHost } from '@/components/sidebar/JobConfirmDialog';
import { CreateTodoModal } from '@/components/CreateTodoModal';
import { useFormDraftSync } from '@/stores/formDraftSync';
import { hydrateTabLayoutsFromInit } from '@/stores/tabLayoutSync';
import { startWorkspaceOpen, markWorkspaceOpen, endWorkspaceOpen } from './workspaceOpenTimeline';
import { ViewTaskModal } from '@/components/ViewTaskModal';
import { MigrateHostModal } from '@/components/server/MigrateHostModal';
import { CapacityBlockedPanel } from '@/components/server/CapacityBlockedPanel';
import { readHostMigrationState } from '@/components/server/hostMigrationState';
import { useAuthStore, authedFetch, useNetworkBlockStore, isNetworkBlockedError, NetworkBlockedError, parseIpNotAllowed, readIpNotAllowed, tokenRefreshDueAt } from '@runhq/ui';
import { API_URL } from '@/lib/env';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import { singleServer } from '@runhq/ui/edition/singleServer';
import { checkLocalServer, isDevMode, LOCAL_SERVER_URL } from '../utils/localDev';
import { isQuarantineRefusal, isMachineMissingRefusal, isProvisioningRefusal, isStartingRefusal, isCreditSuspendedRefusal, isPlanRequiredRefusal, busyOpLabelKey } from './sessionRefusal';
import { machineOfflineRefusal, type MachineOfflineRefusal } from './machineOfflineRefusal';
import { ByodOfflineNotice } from '../components/byod/ByodOfflineNotice';
import { ComputerOfflineNotice } from '../components/computers/ComputerOfflineNotice';
import { seedEntryProject } from './seedEntryProject';
import { creditFundedAfterSync } from '@/components/billing/creditFunded';
import { hydrateWorkspaceFallback } from './hydrateWorkspaceFallback';

// Import stores - they work with window.server
import { useConnectionStore, useIsAdmin } from '@runhq/ui';
import { purchasesInApp, withoutPurchaseWording } from '@runhq/ui/platform/purchases';
import { useTabStore, DEFAULT_SELECTION } from '@runhq/ui';
import { useAgentStore } from '@runhq/ui';
import { useCategoryStore } from '@runhq/ui';
import { usePresenceStore } from '@runhq/ui';
import { useChannelStore, useSelectedChannelId } from '@runhq/ui';
import { useRoleStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { useServerStore } from '@runhq/ui';
import { onlineServerOpenAge } from '@/desktop/serverOpenHint';
import { useAgentEntityStore } from '@runhq/ui';
import { useTodoStore } from '@/stores/todoStore';
import { useBranchStatusStore } from '@/stores/branchStatusStore';
import { usePrAuditStore } from '@/stores/prAuditStore';
import { useAutoMergeStatusStore } from '../stores/autoMergeStatusStore';
import { useBaseBranchSyncStore } from '@/stores/baseBranchSyncStore';
import { BaseBranchSyncAlert } from '@/components/github/BaseBranchSyncAlert';
import { useJobListGitStatus } from '@/hooks/useJobListGitStatus';
import { useJobStore, useInstanceStore } from '@runhq/ui';
import {
  subscribeToAgentWorkflowUpdatedEvents,
  subscribeToJobWorkflowUpdatedEvents,
} from '@/stores/workflowStore';
import { useServerSettingsStore } from '@runhq/ui';
import { useUnreadStore, useChatActivityStore } from '@runhq/ui';

// Mirrors the RunHQ cloud API's PROVISION_STEPS. Kept in sync
// manually because the cloud API and this client are separate deployables with
// no shared package; the API also returns provisionStep so divergence is
// visible rather than silent.
const PROVISION_STEPS = [
  'queued',
  'creating_machine',
  'configuring_network',
  'booting',
  'waiting_for_server',
  'ready',
] as const;

// Mirrors the RunHQ cloud API's HOST_MIGRATION_STEPS. A host
// migration is a MOVE, not a build, so it reports its own phases — measuring
// them against the build progression above would score every one of them 0.
// `ready` is deliberately absent for the reason given there: a migration emits it
// BEFORE `migration_cleanup`, and both must score 1 or the bar retreats.
const HOST_MIGRATION_STEPS = [
  'migration_stopping',
  'migration_forking_volume',
  'migration_waiting_volume',
  'migration_creating_machine',
  'migration_verifying',
  'migration_cleanup',
] as const;

function isHostMigrationStep(step: string | null): boolean {
  return !!step && (HOST_MIGRATION_STEPS as readonly string[]).includes(step);
}

function provisionProgressFraction(step: string | null): number {
  if (!step) return 0;
  // The two progressions are disjoint, so lookup order is not load-bearing.
  const migrationIdx = (HOST_MIGRATION_STEPS as readonly string[]).indexOf(step);
  if (migrationIdx !== -1) return (migrationIdx + 1) / HOST_MIGRATION_STEPS.length;
  const idx = (PROVISION_STEPS as readonly string[]).indexOf(step);
  return idx === -1 ? 0 : (idx + 1) / PROVISION_STEPS.length;
}

// How often to re-attempt the session while a workspace is waking from suspend,
// and how long to keep trying before surfacing an error. The deadline comfortably
// covers a heavy cold boot (~90s) with margin.
const STARTING_POLL_INTERVAL_MS = 3000;
const STARTING_MAX_WAIT_MS = 3 * 60 * 1000; // 3 minutes
/** Backoff for re-asking for a workspace refresh that failed: 2s, 4s, 8s. */
const REFRESH_RETRY_BASE_MS = 2000;
const REFRESH_MAX_RETRIES = 3;

/**
 * Do the server-scoped stores actually hold a workspace right now?
 *
 * "There is a live socket for this server" is NOT the same question, and
 * answering the second in place of the first is a trap: the desktop server
 * switcher clears these stores and connects the new socket BEFORE it navigates
 * (Layout.handleServerSelect), so ServerPage can mount onto a perfectly live
 * connection with nothing behind it. Anything that decides "we already have
 * this workspace — skip the clear, skip the loader, keep serving it" has to ask
 * the stores, or it will happily serve an empty workspace as a loaded one.
 *
 * The same trio `hydrateWorkspaceFallback`'s `recovered()` asks about, so the
 * two cannot disagree about what "we have a workspace" means.
 */
function storesHoldWorkspaceData(): boolean {
  return useProjectStore.getState().projects.size > 0
    || useAgentEntityStore.getState().entities.size > 0
    || useAgentStore.getState().agents.size > 0;
}

/**
 * A session minted for a workspace, kept across server switches so a visit
 * skips the session request (a cloud round trip ahead of the socket). Reused
 * until its token is due for replacement (`tokenRefreshDueAt`, 80% of its own
 * lifetime) — the moment a live connection would swap it anyway; a token
 * without those claims is not kept. A reuse whose connect fails is not trusted
 * either: the connect path drops it and asks for a fresh session, which also
 * wakes a machine that went to sleep since.
 */
interface CachedSession {
  serverSessionToken: string;
  machineId: string | null;
  serverUrl: string | null;
  serverName: string;
  serverStatus: string;
  latestServerVersion: string | null;
  /** The API's probe of the address when this session was minted. A cached
   *  session is that same answer re-used, so it carries the probe with it:
   *  dropping it blanked the reason on every retry. */
  addressProblem: string | null;
  reusableUntil: number;
}
const sessionCache = new Map<string, CachedSession>();

function getCachedSession(serverId: string): CachedSession | null {
  const cached = sessionCache.get(serverId);
  if (!cached) return null;
  if (Date.now() >= cached.reusableUntil) {
    sessionCache.delete(serverId);
    return null;
  }
  return cached;
}

/** Keep a freshly minted session for later visits (see `CachedSession`). */
function cacheSession(serverId: string, session: {
  serverSessionToken: string;
  machineId?: string | null;
  serverUrl?: string | null;
  serverName?: string;
  serverStatus?: string;
  latestServerVersion?: string | null;
  addressProblem?: string | null;
}): void {
  const reusableUntil = tokenRefreshDueAt(session.serverSessionToken);
  if (reusableUntil === null) {
    sessionCache.delete(serverId);
    return;
  }
  sessionCache.set(serverId, {
    serverSessionToken: session.serverSessionToken,
    machineId: session.machineId ?? null,
    serverUrl: session.serverUrl ?? null,
    serverName: session.serverName || '',
    serverStatus: session.serverStatus || '',
    latestServerVersion: session.latestServerVersion ?? null,
    addressProblem: session.addressProblem ?? null,
    reusableUntil,
  });
}

/** Evict a cached session — used when a server is deleted/inaccessible so a
 *  stale token can't short-circuit the API check on a later visit. */
function evictCachedSession(serverId: string): void {
  sessionCache.delete(serverId);
}

// Import components
import Layout from '@/components/Layout';
import { DashboardView } from '@/components/DashboardView';
import { ServerHomeView } from '@/components/ServerHomeView';
import { AgentSprite } from '@/components/AgentSprite';
// Settings, the agent pages and Reports load when opened (lazyPages).
import {
  AgentEntitySettingsPage,
  AgentsPage,
  ChannelSettingsPage,
  ProjectSettingsPage,
  ReportsView,
  ServerSettings,
  Settings,
} from '@/pages/lazyPages';
import { TabContent } from '@/components/navbar/TabContent';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useServerTabRouting } from './useServerTabRouting';
import { useServerHomeNav } from './useServerHomeNav';
import { buildServerDocumentTitle, DEFAULT_DOCUMENT_TITLE } from './documentTitle';
import { buildServerSettingsPath, buildTabPath, isLegacyProjectAgentsPath, isServerDashboardPath, isServerHomePath, isServerReportsPath, isServerSettingsPath, parseServerHomeSection } from './serverPath';
import { shouldReuseLiveConnection } from './liveConnectionReuse';
import { applyWorkspaceSnapshot, assertWorkspaceSnapshot, captureWorkspaceBaseline, snapshotUnreadEntries } from '@runhq/ui';
import { isRetryableConnectError, shouldRideOutConnectFailure, shouldRideOutConnectStall } from './connectRetry';


interface Server {
  id: string;
  name: string;
  serverUrl: string;
  status: string;
  machineId?: string;
  isLocalDev?: boolean;
  provisionStep?: string | null;
  provisionEvents?: Array<{ step: string; message: string; createdAt: string }>;
}

export function ServerPage() {
  const { t } = useTranslation('serverConfig');
  const { serverId, '*': subPath } = useParams<{ serverId: string; '*': string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const urlSyncRef = useRef(false); // prevent URL↔store sync loops
  const { token } = useAuthStore();
  // Unsent New Job / New Task drafts saved while the workspace was unreachable
  // reach it once it is back.
  useFormDraftSync();
  const [server, setServer] = useState<Server | null>(null);
  // When this instance mounts onto a socket already live for this exact server
  // (returning from a non-server route like /settings, which unmounts ServerPage
  // but keeps the connection store connected) AND the stores still hold its
  // data, render it on the FIRST frame instead of flashing the loading spinner
  // for a tick before the teardown effect clears isLoading. A fresh load — and
  // a live socket whose stores were emptied under it — starts true.
  const mountedOnHydratedWorkspace =
    shouldReuseLiveConnection(useConnectionStore.getState(), serverId) && storesHoldWorkspaceData();
  const [isLoading, setIsLoading] = useState(!mountedOnHydratedWorkspace);
  const [isProvisioning, setIsProvisioning] = useState(false);
  // True while a suspended workspace is waking from sleep. The BE returns a fast
  // `409 { starting: true }` (instead of blocking the request until the cold
  // boot finishes and letting the edge gateway time out into an unrecoverable
  // 504); we re-attempt the session on an interval until its fast-path succeeds.
  const [isStarting, setIsStarting] = useState(false);
  // Wall-clock deadline for the starting-retry loop, so a machine that never
  // comes back doesn't spin forever (see branch-summary-infinite-spinner).
  const startingDeadlineRef = useRef<number | null>(null);
  const [provisionStep, setProvisionStep] = useState<string | null>(null);
  const [provisionEvents, setProvisionEvents] = useState<Array<{ step: string; message: string; createdAt: string }>>([]);
  const [error, setError] = useState<string | null>(null);

  // Detailed connection status
  const [connectionStep, setConnectionStep] = useState<string | null>(null);
  const [connectionStartTime, setConnectionStartTime] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);

  // Track if we've already started the connection process to prevent double-connect
  const connectionStartedRef = useRef(false);

  // Track whether initial data hydration is complete (prevents GettingStartedPanel flash on server switch)
  const [dataHydrated, setDataHydrated] = useState(mountedOnHydratedWorkspace);

  // Hydration has a third outcome besides "loading" and "done": it can FAIL.
  // Without somewhere to put that, a workspace whose data could not be loaded
  // rendered the same bare spinner as one that was still loading — forever,
  // with no message and no way out, on a machine that was online the whole
  // time. Holding the failure lets the shell offer a retry instead.
  const [hydrationError, setHydrationError] = useState<string | null>(null);
  // Incrementing re-runs the hydrate effect. Distinct from `retryCount`, which
  // re-runs the session/connect effect: by the time hydration fails we are
  // already connected, so that effect's deps would not change and nothing
  // would re-run.
  const [hydrationAttempt, setHydrationAttempt] = useState(0);

  // Retry counter - incrementing this re-triggers the load effect
  const [retryCount, setRetryCount] = useState(0);

  // Which workspace the server-scoped stores currently hold data for, or null
  // when they hold nothing (a fresh load, or a switch that cleared them).
  //
  // This is what decides whether the hydrate effect clears the stores up front:
  // clearing flashes the content out and back in (shown→blank→spinner→shown)
  // and nulls `selectedProjectId`, which unmounts the whole workspace tree and
  // takes every in-progress draft with it. That is right for a DIFFERENT
  // workspace (its data must never be shown under this one's name) and wrong
  // for the same one, where init() replaces the maps in place.
  //
  // It deliberately tracks the STORES, not the mount: the predecessor flag was
  // set once per mount ("did this mount re-attach to a live socket?"), so an
  // identical network blip was seamless for a user who had been to /settings
  // and back and a full rebuild for everyone else. A reconnect is a reconnect
  // either way.
  const hydratedServerRef = useRef<string | null>(mountedOnHydratedWorkspace ? serverId ?? null : null);

  // A refresh (the re-hydrate a reconnect performs over stores that already
  // hold this workspace) can fail on its own — the machine is often still
  // coming back when the socket does. Nothing is torn down for it, so there is
  // no error screen to show and nothing for the user to retry: this effect is
  // the only thing that re-reads the workspace, and its deps will not change
  // again while the socket stays up. Ask again, a bounded number of times,
  // then stop and leave the live listeners to carry the workspace.
  const refreshRetriesRef = useRef(0);
  const refreshRetryTimerRef = useRef<number | null>(null);
  // True while the NEXT run of the hydrate effect is one this retry loop asked
  // for. The budget is per reconnect, not per mount: without this, three failed
  // retries in the morning would leave the afternoon's blip with none.
  const refreshRetryPendingRef = useRef(false);

  // Whether current user is the server owner (null = not yet checked)
  const [isServerOwner, setIsServerOwner] = useState<boolean | null>(null);
  // Server unavailable for non-owners (owner needs to set up billing)
  const [serverUnavailable, setServerUnavailable] = useState(false);
  // Machine unresponsive — /info check failed or timed out
  const [machineUnresponsive, setMachineUnresponsive] = useState(false);
  // Machine's Fly volume is pinned to a host that has no capacity to start it —
  // restart/rebuild both fail identically. Owner/admin can migrate to another host.
  const [capacityBlocked, setCapacityBlocked] = useState(false);
  const [capacityBlockReason, setCapacityBlockReason] = useState<string | null>(null);
  // The last host migration this server attempted, if it failed. A migration
  // that fails before its point of no return puts the row back EXACTLY as it
  // was, so without this the capacity panel re-renders as an untouched first
  // offer seconds after an attempt the user watched die.
  const [migrationFailure, setMigrationFailure] = useState<{ at: string; error: string | null } | null>(null);
  // "The operation filling this progress screen is a host migration" — known
  // before any migration PHASE is, because the session refusal names the
  // operation while `provisionStep` only arrives with the first poll.
  const [migratingHost, setMigratingHost] = useState(false);
  const [showMigrateHost, setShowMigrateHost] = useState(false);
  // Server row no longer exists (deleted) — API returned 404. We auto-redirect.
  const [serverGone, setServerGone] = useState(false);
  // Server exists but the user is no longer a member — API returned 403.
  const [accessDenied, setAccessDenied] = useState(false);
  // RunHQ or the workspace machine refused this device's IP address (IP
  // allowlist). Terminal for this page's connect: the app-root blocked screen
  // explains it and owns the retry; when it lets us through (the network block
  // store clears) the effect below reconnects from scratch.
  const [networkBlocked, setNetworkBlocked] = useState(false);
  const networkBlockCleared = useNetworkBlockStore((s) => s.block === null);
  // The workspace is QUARANTINED: a previous operation left it in a state only an
  // operator can resolve, and the backend refuses every op on it. TERMINAL — nothing clears it but a
  // human, so we must never poll it. Before this existed, the quarantine 503 fell
  // through to the 502-504 fallback, which saw a machine-less row and opened the
  // provisioning spinner: an infinite wait on a status nothing would ever change.
  const [quarantined, setQuarantined] = useState(false);
  // The provider 404s the machine this row points at — it has been reaped.
  // Terminal like a quarantine, but the owner can fix it: the disk survived, so
  // a rebuild brings the workspace back. Before this existed the BE's verdict
  // lost a race with its own 20s wake budget and the page was told
  // `starting: true`, so it polled for three minutes and ended on a generic
  // timeout that never named the cause.
  const [machineMissing, setMachineMissing] = useState(false);
  // A workspace on the user's own machine (BYOD) whose machine is off. Not a
  // poll of the session: ByodOfflineNotice watches the workspace's status and
  // reconnects (`retryByodSession`) when the machine reports in.
  const [byodOffline, setByodOffline] = useState<MachineOfflineRefusal | null>(null);
  // What the server's address answered the API's probe at session time, when
  // it was not the server (`addressProblem` on the session response), e.g.
  // "https://srv-….<preview zone> answered HTTP 400: Bad Request: unrecognized
  // preview hostname". A WebSocket refused at the handshake tells the page
  // nothing but "Connection error", so this is the only account of WHY.
  const [addressProblem, setAddressProblem] = useState<string | null>(null);
  // The member's computer it runs on, if any: its offline screen names that computer.
  const runsOnComputer = useServerStore((s) => (serverId ? s.cloudServers.get(serverId)?.computer ?? null : null));
  const [rebuildingMissingMachine, setRebuildingMissingMachine] = useState(false);
  const [rebuildMissingError, setRebuildMissingError] = useState<string | null>(null);
  // Terminal until paid for: the owner's credit ran out and the grace period
  // has ended, so the BE refuses to start the machine (`402 { creditSuspended }`).
  // The owner is sent to billing; "check again" re-asks once the balance is
  // funded, exactly like the payment-method gate below.
  const [creditSuspended, setCreditSuspended] = useState(false);
  // The same screen, for a workspace its owner's plan doesn't include (`402 { code: 'plan_required' }`,
  // e.g. a cloud workspace on RunHQ Free): the owner is sent to choose a plan. The API's own sentence
  // (`error`) says which plan and what it lacks; null from an API that sends none.
  const [planRequired, setPlanRequired] = useState(false);
  const [planRefusalText, setPlanRefusalText] = useState<string | null>(null);
  const [creditChecking, setCreditChecking] = useState(false);
  // While `isStarting`: the i18n key naming the op that is holding the server's
  // lock ('serverBusy_restart'), or null for an ordinary cold boot. Lets the
  // spinner say "Restart in progress…" instead of a generic "Starting…".
  const [startingReasonKey, setStartingReasonKey] = useState<string | null>(null);

  // Every verdict above is about ONE workspace — the one that was asked. This
  // component is reused across `:serverId` changes, so a switch must forget
  // them all, or the last workspace's answer renders over the next one under
  // the next one's name: a member opening a credit-suspended workspace and
  // then their OWN funded one was told "<the first one> is suspended — ask the owner".
  // New per-workspace verdict state belongs in this reset.
  const resetWorkspaceVerdicts = useCallback(() => {
    setIsServerOwner(null);
    setServerUnavailable(false);
    setMachineUnresponsive(false);
    setCapacityBlocked(false);
    setCapacityBlockReason(null);
    setMigrationFailure(null);
    setMigratingHost(false);
    setShowMigrateHost(false);
    setServerGone(false);
    setAccessDenied(false);
    setQuarantined(false);
    setMachineMissing(false);
    setByodOffline(null);
    setRebuildingMissingMachine(false);
    setRebuildMissingError(null);
    setCreditSuspended(false);
    setPlanRequired(false);
    setPlanRefusalText(null);
    setCreditChecking(false);
    setStartingReasonKey(null);
    setAddressProblem(null);
    // A wait bounded for the previous server does not bound this one.
    startingDeadlineRef.current = null;
  }, []);

  // The credit-suspended screen's "check again": sync with Stripe (the webhook
  // that clears the suspension may lag the checkout by seconds), then retry the
  // session only once the BE reports the balance funded again — otherwise the
  // retry would just land on the same refusal.
  const checkCreditAndRetry = useCallback(async () => {
    setCreditChecking(true);
    try {
      // Synced either way (a plan just bought lands through the same sync). A
      // plan refusal is the API's to lift (which plan includes which workspace
      // is its rule): ask it again.
      const creditFunded = await creditFundedAfterSync();
      const funded = planRequired || creditFunded;
      if (funded) {
        setCreditSuspended(false);
        setPlanRequired(false);
        setError(null);
        setServerUnavailable(false);
        connectionStartedRef.current = false;
        setIsLoading(true);
        setRetryCount(c => c + 1);
      }
    } catch (err) {
      console.error('[ServerPage] Failed to check credit:', err);
    } finally {
      setCreditChecking(false);
    }
  }, [planRequired]);

  const retryByodSession = useCallback(() => {
    setByodOffline(null);
    setError(null);
    setServerUnavailable(false);
    connectionStartedRef.current = false;
    setIsLoading(true);
    setRetryCount(c => c + 1);
  }, []);

  // Check if the current user is the server owner via the members API
  const checkIsServerOwner = useCallback(async (sid: string): Promise<boolean> => {
    try {
      const authState = useAuthStore.getState();
      const authToken = authState.token;
      const userId = authState.user?.id;
      if (!authToken || !userId) return false;
      const res = await authedFetch(`${API_URL}/api/servers/${sid}/members`);
      if (!res.ok) return false;
      const data = await res.json();
      const members = data.data || data.members || [];
      const me = members.find((m: any) => m.user?.id === userId || m.userId === userId);
      return me?.role === 'owner';
    } catch {
      return false;
    }
  }, []);

  // Desktop stores
  // This page draws the whole workspace, so whatever re-renders it re-renders
  // everything on screen. Read whole (`useJobStore()`), a zustand store
  // re-renders its reader on EVERY write — each streamed agent event, presence
  // ping and job update re-drew the app while the person clicked and typed.
  // So: actions come from `getState()` (created once with the store, never
  // replaced — reading them subscribes to nothing), and state through
  // selectors for exactly what this page shows.
  const { connected, connecting, reconnecting, reconnectAttempt, connectedServerId, connectedServerName } = useConnectionStore(useShallow((s) => ({
    connected: s.connected,
    connecting: s.connecting,
    reconnecting: s.reconnecting,
    reconnectAttempt: s.reconnectAttempt,
    connectedServerId: s.serverId,
    connectedServerName: s.serverName,
  })));
  const { connect, disconnect, setupListeners: setupConnectionListeners, setServerName, setServerId, setIsLocalDev, setIsSingleServer } = useConnectionStore.getState();
  const { setupAgentListeners, fetchAgents, clearAll: clearAgents } = useAgentStore.getState();
  const { setupCategoryListeners, clearAll: clearCategories } = useCategoryStore.getState();
  const { setupPresenceListener } = usePresenceStore.getState();
  const { setupListeners: setupChannelListeners, clearAll: clearUnifiedChannels } = useChannelStore.getState();
  const { setupRoleListeners, fetchRoles, clearAll: clearRoles } = useRoleStore.getState();

  // Redesign stores
  const { setupListeners: setupProjectListeners, fetchProjects: fetchProjects, clearAll: clearProjects } = useProjectStore.getState();
  const { setupListeners: setupAgentEntityListeners, fetchEntities, clearAll: clearAgentEntities } = useAgentEntityStore.getState();
  const { setupListeners: setupTodoListeners, fetchTodos, clearAll: clearTodos } = useTodoStore.getState();
  const { setupListeners: setupJobListeners, fetchJobs, clearAll: clearJobs } = useJobStore.getState();
  const { clear: clearServerSettings } = useServerSettingsStore.getState();
  const selectedProjectId = useProjectStore((s) => s.selectedProjectId);
  const selectedProject = useProjectStore((s) => selectedProjectId ? s.projects.get(selectedProjectId) : undefined);
  const selectedAgentEntityId = useAgentEntityStore((s) => s.selectedAgentEntityId);
  const selectedAgentEntity = useAgentEntityStore((s) => selectedAgentEntityId ? s.entities.get(selectedAgentEntityId) : undefined);
  const selectedSessionId = useJobStore((s) => s.selectedJobId);
  const selectedSession = useJobStore((s) => selectedSessionId ? s.jobs.get(selectedSessionId) : undefined);

  // Keep this project's PR list, branch statuses and review verdicts live for the
  // whole job LIST — which is what lets a row show "PR #481, audit passed"
  // without the job being selected — and, as a side effect, makes the first open
  // of any job paint from the store instead of paying a round-trip.
  //
  // Gated on `dataHydrated` exactly as the warm-once pass it replaces was: before
  // hydration there is no connected server, and the reads would settle the caches
  // as "loaded, nothing there".
  useJobListGitStatus(dataHydrated ? selectedProjectId : null);
  // New Job dialog state. On desktop the legacy left sidebar (which used to
  // host this modal) is gone — the modal is mounted once below, in the desktop
  // shell, and opened by setting this global flag (from JobsSidebar's "+",
  // project context menus, and the Ctrl+Shift+J shortcut).
  const quickTaskProjectId = useJobStore((s) => s.quickTaskProjectId);
  const quickTaskSeed = useJobStore((s) => s.quickTaskSeed);
  const createTaskRequest = useTodoStore((s) => s.createTaskRequest);
  const viewTaskRequest = useTodoStore((s) => s.viewTaskRequest);
  const isAdmin = useIsAdmin();
  const selectedChannelId = useSelectedChannelId();
  const selectedChannel = useChannelStore((s) => (selectedChannelId ? s.channels.get(selectedChannelId) : undefined));
  // The project whose base-sync alert to show: the selected project, else the
  // one owning the job or channel on screen (mobile routing clears
  // selectedProjectId when it opens those).
  const alertProjectId = selectedProjectId
    || selectedSession?.projectId
    || selectedChannel?.projectId
    || null;
  const currentPage = useAppStore((s) => s.currentPage);
  const initializeApp = useAppStore.getState().initialize;
  const isMobile = useIsMobile();

  // The channel pane's selection for the open project — a workspace tab or a
  // chat channel. TabContent routes it; the pane itself lives in Layout.
  // Referentially stable: `layouts[pid].selection` is the stored object and
  // DEFAULT_SELECTION is a module constant.
  const paneSelection = useTabStore((s) =>
    selectedProjectId
      ? (s.layouts[selectedProjectId]?.selection ?? DEFAULT_SELECTION)
      : DEFAULT_SELECTION,
  );
  // URL ↔ tab-store routing (project/selection/job + legacy redirects), for
  // BOTH form factors — the pane is one shell now, so the routing under it is
  // one hook. Gated on `connected + same-server + dataHydrated` so
  // id-resolution (jobs/channels/todos) sees populated stores.
  const tabRoutingReady = connected && connectedServerId === serverId && dataHydrated;
  useEffect(() => { if (tabRoutingReady && serverId) endWorkspaceOpen(serverId); }, [tabRoutingReady, serverId]);
  useServerTabRouting({
    serverId,
    ready: tabRoutingReady,
    urlSyncRef,
  });

  // Server-home hub: are we on a server-home path (any section), and the
  // navigation handlers that take the user from the Dashboard into a project.
  // Mobile included — the hub replaced the old standalone /home shell, which
  // mobile reached via the drawer's "Show all".
  const atServerHome = !!serverId && isServerHomePath(serverId, location.pathname);
  // Server settings is likewise URL-driven (/server/:id/settings) so that
  // navigating elsewhere (server home, a project tab) replaces it like any
  // other page — it must never sit pinned over a view the user navigated to.
  const atServerSettings = !!serverId && isServerSettingsPath(serverId, location.pathname);
  // The Dashboard is likewise URL-driven (/server/:id/dashboard), for both form
  // factors — it left the home hub to become its own page under the project
  // picker, which is the pane header in the desktop column and in the mobile
  // drawer alike.
  const atServerDashboard = !!serverId && isServerDashboardPath(serverId, location.pathname);
  // The server-wide Reports (/server/:id/reports), reached from the
  // Dashboard's Reports card — URL-driven for the same reason.
  const atServerReports = !!serverId && isServerReportsPath(serverId, location.pathname);
  const serverHomeNav = useServerHomeNav(serverId);

  // The Agents project tab is retired — agents belong to the server, and the
  // flow lives in Server settings › Agents. Old tab links land there.
  useEffect(() => {
    if (serverId && isLegacyProjectAgentsPath(serverId, location.pathname)) {
      navigate(buildServerSettingsPath(serverId, 'agents'), { replace: true });
    }
  }, [serverId, location.pathname, navigate]);

  // Browser tab title: `<server> / <project>`. Server-level pages (home hub,
  // settings, dashboard) keep a project selected but don't show it, so they
  // name only the server.
  const titleProjectName =
    atServerHome || atServerSettings || atServerDashboard || atServerReports ? null : selectedProject?.name;
  useEffect(() => {
    document.title = buildServerDocumentTitle(connectedServerName, titleProjectName);
  }, [connectedServerName, titleProjectName]);
  useEffect(() => () => { document.title = DEFAULT_DOCUMENT_TITLE; }, []);

  // Disconnect and reset connection state when changing servers
  useEffect(() => {
    // Whichever branch below runs, nothing decided about the previous
    // workspace is true of this one.
    resetWorkspaceVerdicts();

    // Fast path: this effect also fires when ServerPage REMOUNTS for a server
    // whose socket is still live (returning from a non-server route such as
    // /settings, which unmounts ServerPage but leaves the connection store
    // connected). Read the live store (not a closed-over snapshot) so a genuine
    // A→B switch — which reuses this same component instance with only the
    // route param changed, and where the store still points at A — correctly
    // falls through to the full teardown below. For a same-server re-attach,
    // keep the connection and the already-hydrated stores: just present them.
    // The hydrate effect re-arms listeners + refreshes the snapshot in place
    // (no clear → no flicker, selections survive).
    if (shouldReuseLiveConnection(useConnectionStore.getState(), serverId)) {
      // Keep the socket. Whether the WORKSPACE can be presented as loaded is a
      // separate question, and only the stores can answer it: the desktop
      // switcher empties them before it connects and navigates, so a live
      // socket alone would have this branch declare an empty workspace hydrated
      // (a "create your first project" panel for someone who has eleven) and
      // let the hydrate effect skip the loader on the way to fixing it.
      const holds = storesHoldWorkspaceData();
      hydratedServerRef.current = holds ? serverId ?? null : null;
      connectionStartedRef.current = true; // suppress the connect effect's reconnect
      setIsLoading(false);
      setDataHydrated(holds);
      return;
    }

    if (serverId) startWorkspaceOpen(serverId, onlineServerOpenAge(serverId));
    console.log('[ServerPage] Disconnecting for server switch:', serverId);
    connectionStartedRef.current = false;
    // Reset server state to prevent connect effect from using stale machineId
    setServer(null);
    setIsLoading(true);
    setError(null);
    setDataHydrated(false);
    setProvisionStep(null);
    setProvisionEvents([]);
    // Clear server-scoped stores immediately so stale data from previous server isn't shown
    clearAgents();
    clearUnifiedChannels();
    clearRoles();
    clearCategories();
    clearProjects();
    clearAgentEntities();
    clearTodos();
    clearJobs();
    clearServerSettings();
    // The stores now hold nothing, so the next hydrate is a cold one.
    hydratedServerRef.current = null;
    // Actually disconnect WebSocket (not just reset state) to prevent race conditions
    // where onConnected listener sets connected=true before connect effect runs
    disconnect().then(() => {
      if (serverId) markWorkspaceOpen(serverId, 'previous workspace disconnected');
    }).catch(() => {
      // Ignore errors - might not be connected yet on first mount
    });
  }, [serverId, resetWorkspaceVerdicts, disconnect, clearAgents, clearUnifiedChannels, clearRoles, clearCategories, clearProjects, clearAgentEntities, clearTodos, clearJobs, clearServerSettings]);

  // Load server and connect - merged into a single effect to avoid sequential HTTP calls.
  // For remote servers, we skip the GET /api/servers/:id call entirely and go
  // straight to the session endpoint, which returns server metadata in its response.
  useEffect(() => {
    // Community: the one server is this page's own origin, signed in by the
    // session cookie — no cloud session, no machine to wake (edition/singleServer).
    if (IS_COMMUNITY) {
      const local = singleServer();
      if (!local) {
        setError(t('community:serverUnknown'));
        setIsLoading(false);
        return;
      }
      if (serverId !== local.id) {
        navigate(`/server/${encodeURIComponent(local.id)}`, { replace: true });
        return;
      }
      if (connectionStartedRef.current) return;
      connectionStartedRef.current = true;
      setServer({ id: local.id, name: local.name, serverUrl: local.url, status: 'online', machineId: undefined });
      setServerName(local.name);
      setIsSingleServer(true);
      setIsLoading(false);
      // The server-switch teardown above ends an attempt in flight ("Disconnected") when the effects run again
      // (StrictMode, a re-mount, a new session token): that attempt's outcome belongs to no one, the next
      // attempt's does — and the next run makes one.
      let superseded = false;
      connect(local.url).then(() => {
        if (!superseded) setServerId(local.id);
      }).catch((err: unknown) => {
        if (superseded) return;
        connectionStartedRef.current = false;
        setError(err instanceof Error ? err.message : String(err));
      });
      return () => {
        superseded = true;
        connectionStartedRef.current = false;
      };
    }

    // Special handling for /server/local route - direct local dev mode (dev only)
    if (serverId === 'local') {
      if (!isDevMode()) {
        console.warn('[ServerPage] /server/local route accessed in production, redirecting');
        localStorage.removeItem('last_server_id');
        navigate('/', { replace: true });
        return;
      }
      console.log('[ServerPage] Local server route - connecting directly to localhost');
      checkLocalServer().then(async (status) => {
        if (status.isAvailable) {
          setServer({
            id: 'local',
            name: 'Local Development',
            serverUrl: LOCAL_SERVER_URL,
            status: 'running',
            machineId: undefined,
            isLocalDev: true,
          });
          setServerName('Local Development');
          setIsLocalDev(true);
          setIsLoading(false);
          await connect(LOCAL_SERVER_URL, undefined, undefined, status.proxyWsUrl);
          setServerId('local');
        } else {
          setError(`Local server not running. Start it with: pnpm dev:server\n\nError: ${status.error}`);
          setIsLoading(false);
        }
      });
      return;
    }

    if (!serverId || !token) {
      console.log('[ServerPage] Missing serverId or token:', { serverId, token: !!token });
      return;
    }

    // Prevent double-connect from React StrictMode
    if (connectionStartedRef.current) {
      console.log('[ServerPage] Connection already started, skipping');
      return;
    }
    connectionStartedRef.current = true;

    const abortController = new AbortController();
    const { signal } = abortController;
    let cleanedUp = false;

    const loadAndConnect = async () => {
      try {
        const lap = (step: string) => markWorkspaceOpen(serverId, step);
        setConnectionStartTime(Date.now());

        // Status pre-check: a provisioning server gets the provisioning UI
        // immediately instead of a session request that would 504. The rail's
        // server list already answers this for every server it shows (it is
        // re-fetched after every connect), so the round trip — measured at
        // 0.7–2.4 s on the cloud API, serial, ahead of even a cached session —
        // is only paid when the list has no verdict for this server.
        const listed = useServerStore.getState().cloudServers.get(serverId);
        const listedStatus = listed?.status;
        const statusKnownOffProvisioning = typeof listedStatus === 'string'
          ? listedStatus !== 'provisioning'
          : onlineServerOpenAge(serverId) !== null;
        if (statusKnownOffProvisioning) lap('statusPrecheck (from server list)');
        try {
          const statusRes = statusKnownOffProvisioning ? null : await authedFetch(`${API_URL}/api/servers/${serverId}`, {
            signal,
          });
          if (statusRes?.ok) {
            const statusData = await statusRes.json();
            if (statusData.server?.status === 'provisioning') {
              const wsName = statusData.server.name || 'Server';
              // This is the FIRST branch a mid-migration reload reaches, ahead of
              // the session request — so it is where the screen has to learn that
              // the operation filling it is a MOVE, not a build, and where the
              // phase and event log can be seeded from the row already in hand
              // instead of three seconds later on the poll's first tick.
              //
              // Read straight off `hostMigration.inProgress` rather than through
              // readHostMigrationState: that helper answers "what should the
              // capacity panel say", and deliberately says nothing once the block
              // is cleared — which a migration does mid-flight, before its health
              // gate. The caption must survive that.
              setMigratingHost(Boolean(statusData.server.hostMigration?.inProgress));
              if (statusData.server.provisionStep !== undefined) {
                setProvisionStep(statusData.server.provisionStep);
              }
              if (Array.isArray(statusData.server.provisionEvents)) {
                setProvisionEvents(statusData.server.provisionEvents);
              }
              setIsProvisioning(true);
              setServer({
                id: serverId,
                name: wsName,
                serverUrl: '',
                status: 'provisioning',
                machineId: undefined,
                isLocalDev: false,
              });
              setServerName(wsName);
              setConnectionStep(null);
              setConnectionStartTime(null);
              setIsLoading(false);
              connectionStartedRef.current = false;
              return;
            }
          }
        } catch {
          // Pre-check failed, continue with normal session flow
        }

        if (cleanedUp) return;

        // Remote server: check session cache first, then fall back to API
        const cached = getCachedSession(serverId);
        let sessionData: {
          serverSessionToken: string;
          machineId?: string | null;
          serverUrl?: string | null;
          serverName?: string;
          serverStatus?: string;
          deploymentType?: string;
          latestServerVersion?: string | null;
          /** The API's pre-connect `/info` probe of a hosted machine failed. */
          machineUnresponsive?: boolean;
          /** Present when the API's probe of the server's address did not reach the server. */
          addressProblem?: string | null;
        };

        if (cached) {
          lap('sessionCache HIT');
          console.log('[ServerPage] Using cached session for:', serverId);
          sessionData = cached;
        } else {
          setConnectionStep(t('requestingSession'));
          const sessionUrl = `${API_URL}/api/servers/${serverId}/session`;
          console.log('[ServerPage] Getting session from:', sessionUrl);
          lap('beforeSessionRequest');

          // Timeout the session request after 60s (machine wake can take up to ~45s)
          const timeout = setTimeout(() => {
            if (!signal.aborted) abortController.abort();
          }, 60000);

          let sessionRes: Response;
          try {
            sessionRes = await authedFetch(sessionUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              signal,
            });
          } finally {
            clearTimeout(timeout);
          }
          lap('sessionResponse');

          if (cleanedUp) return;
          console.log('[ServerPage] Session response status:', sessionRes.status);

          if (!sessionRes.ok) {
            const errorData = await sessionRes.json().catch(() => ({}));

            // Refused for this device's IP address. authedFetch has already put
            // up the blocked screen; nothing here can change the verdict, so no
            // poll and no error page — wait for the screen's "Try again".
            const refusal = sessionRes.status === 403 ? parseIpNotAllowed(errorData) : null;
            if (refusal) throw new NetworkBlockedError(refusal);

            // Server row no longer exists (deleted, or never existed). Retrying
            // is futile — the URL is permanently dead. Drop the stale pointer +
            // any cached session and bounce through HomeRedirect, which routes
            // to a remaining server or the welcome page.
            if (sessionRes.status === 404) {
              console.warn('[ServerPage] Server not found (deleted) — redirecting away:', serverId);
              if (localStorage.getItem('last_server_id') === serverId) {
                localStorage.removeItem('last_server_id');
              }
              evictCachedSession(serverId);
              connectionStartedRef.current = false;
              setConnectionStep(null);
              setConnectionStartTime(null);
              setIsLoading(false);
              setIsStarting(false);
              startingDeadlineRef.current = null;
              setServerGone(true);
              window.setTimeout(() => {
                if (!cleanedUp) navigate('/', { replace: true });
              }, 1500);
              return;
            }

            // Server exists but the user is no longer a member (genuine
            // authorization denial — e.g. removed from the server, or opened
            // someone else's link). Retrying can't help; offer a way out
            // instead of a dead-end "Try again". MFA_REQUIRED is also a 403 but
            // a distinct flow — leave it to fall through unchanged.
            if (sessionRes.status === 403 && errorData.error === 'Forbidden') {
              console.warn('[ServerPage] Access denied for server:', serverId);
              if (localStorage.getItem('last_server_id') === serverId) {
                localStorage.removeItem('last_server_id');
              }
              evictCachedSession(serverId);
              connectionStartedRef.current = false;
              setConnectionStep(null);
              setConnectionStartTime(null);
              setIsLoading(false);
              setIsStarting(false);
              startingDeadlineRef.current = null;
              setAccessDenied(true);
              return;
            }

            // Resolve server name: prefer error response, then fetch from API, then fallback
            let resolvedWsName = errorData.serverName || '';
            if (!resolvedWsName) {
              try {
                const wsRes = await authedFetch(`${API_URL}/api/servers/${serverId}`);
                if (wsRes.ok) {
                  const wsData = await wsRes.json();
                  resolvedWsName = wsData.server?.name || '';
                }
              } catch { /* fallback below */ }
            }
            resolvedWsName = resolvedWsName || 'Server';

            // QUARANTINED — terminal. The backend has fenced this workspace off
            // for operator attention and refuses every operation on it; no amount
            // of retrying or waiting changes that. Checked BEFORE the retryable
            // refusals (and before the 502-504 fallback) precisely because those all
            // end in a poll: a quarantined row sits at 'offline' forever, so the
            // provisioning poll (which exits only on 'online'/'error') spun with
            // nothing on screen to explain why.
            if (isQuarantineRefusal(sessionRes.status, errorData)) {
              console.warn('[ServerPage] Server is quarantined:', serverId);
              setIsProvisioning(false);
              setIsStarting(false);
              startingDeadlineRef.current = null;
              setServerName(resolvedWsName);
              setServer({
                id: serverId,
                name: resolvedWsName,
                serverUrl: '',
                status: 'offline',
                isLocalDev: false,
              });
              setQuarantined(true);
              setIsLoading(false);
              setConnectionStep(null);
              setConnectionStartTime(null);
              connectionStartedRef.current = false;
              return;
            }

            // MACHINE GONE — terminal, for the same reason the quarantine above
            // is checked here: everything below this point ends in a poll, and
            // there is nothing to poll for. The machine id this row points at
            // does not exist at the provider, so no wake will ever find it and
            // the row will sit at 'offline' forever.
            //
            // Unlike a quarantine this is the OWNER's to fix — the volume was
            // never touched — so the screen offers a rebuild rather than "contact
            // support". Ownership decides which hint renders, so resolve it now.
            if (isMachineMissingRefusal(sessionRes.status, errorData)) {
              console.warn('[ServerPage] Machine no longer exists for server:', serverId);
              setIsProvisioning(false);
              setIsStarting(false);
              startingDeadlineRef.current = null;
              setServerName(resolvedWsName);
              setServer({
                id: serverId,
                name: resolvedWsName,
                serverUrl: '',
                status: 'offline',
                isLocalDev: false,
              });
              setIsServerOwner(await checkIsServerOwner(serverId));
              setMachineMissing(true);
              setIsLoading(false);
              setConnectionStep(null);
              setConnectionStartTime(null);
              connectionStartedRef.current = false;
              return;
            }

            // BYOD MACHINE OFFLINE — checked before the provisioning/starting
            // branches for the reason the two above are: each of those ends in
            // a poll, and nothing RunHQ does starts someone else's machine.
            // The owner is told how to start it (or shown the setup command if
            // it never connected); a member is told whom to ask.
            const offline = machineOfflineRefusal(sessionRes.status, errorData);
            if (offline) {
              setIsProvisioning(false);
              setIsStarting(false);
              startingDeadlineRef.current = null;
              setServerName(resolvedWsName);
              setServer({
                id: serverId,
                name: resolvedWsName,
                serverUrl: '',
                status: 'offline',
                isLocalDev: false,
              });
              setIsServerOwner(await checkIsServerOwner(serverId));
              setByodOffline(offline);
              setIsLoading(false);
              setConnectionStep(null);
              setConnectionStartTime(null);
              connectionStartedRef.current = false;
              return;
            }

            // Handle provisioning state (payment is checked server-side, returning 402 if needed)
            if (isProvisioningRefusal(sessionRes.status, errorData)) {
              const wsName = resolvedWsName;

              // The BE names the operation when it is a host migration. Without
              // it the screen opens captioned "setting up your server" until the
              // poll's first tick three seconds later — the wrong operation to
              // show someone who just asked to MOVE their workspace.
              setMigratingHost(errorData.busyOp === 'host_migration');
              setIsProvisioning(true);
              setServer({
                id: serverId,
                name: wsName,
                serverUrl: '',
                status: 'provisioning',
                machineId: undefined,
                isLocalDev: false,
              });
              setServerName(wsName);
              setIsLoading(false);
              setConnectionStep(null);
              setConnectionStartTime(null);
              connectionStartedRef.current = false;
              return;
            }

            // Workspace is waking from suspend — OR another operation holds its
            // op lock (`code: 'server_busy'`, e.g. the Restart the user just
            // clicked before reloading the page). The BE returns this fast — the
            // machine keeps booting / the other op keeps running in the
            // background — so we re-attempt the session on an interval (see the
            // starting-retry effect) until its fast-path succeeds, instead of
            // dead-ending on a gateway 504 (cold boot) or an error page (lock-out).
            if (isStartingRefusal(sessionRes.status, errorData)) {
              const wsName = resolvedWsName;
              if (startingDeadlineRef.current === null) {
                startingDeadlineRef.current = Date.now() + STARTING_MAX_WAIT_MS;
              }
              // Null for a plain cold boot; 'serverBusy_restart' &c. when the BE
              // named the op holding the lock, so the spinner can say which.
              setStartingReasonKey(busyOpLabelKey(errorData));
              setIsStarting(true);
              setServer({
                id: serverId,
                name: wsName,
                serverUrl: '',
                status: 'provisioning',
                machineId: undefined,
                isLocalDev: false,
              });
              setServerName(wsName);
              setIsLoading(false);
              setConnectionStep(null);
              setConnectionStartTime(null);
              connectionStartedRef.current = false;
              return;
            }

            // Suspended for exhausted credit: the owner's grace period has
            // ended and the BE will not start the machine until the balance is
            // funded. Terminal for this page — never a spinner — but the owner
            // gets the way out (billing + check again) and members are told
            // whom to ask.
            const noPlan = isPlanRequiredRefusal(sessionRes.status, errorData);
            if (noPlan || isCreditSuspendedRefusal(sessionRes.status, errorData)) {
              const wsName = resolvedWsName;
              setServer({ id: serverId, name: wsName, serverUrl: '', status: 'offline', isLocalDev: false });
              setServerName(wsName);
              setIsServerOwner(await checkIsServerOwner(serverId));
              if (noPlan) {
                setPlanRequired(true);
                setPlanRefusalText(typeof errorData?.error === 'string' && errorData.error ? withoutPurchaseWording(errorData.error) : null);
              }
              else setCreditSuspended(true);
              setIsLoading(false);
              setConnectionStep(null);
              setConnectionStartTime(null);
              connectionStartedRef.current = false;
              return;
            }

            console.error('[ServerPage] Failed to get session:', sessionRes.status, errorData);

            // On gateway errors (502/503/504), check if server is actually provisioning
            if (sessionRes.status >= 502 && sessionRes.status <= 504) {
              try {
                const checkRes = await authedFetch(`${API_URL}/api/servers/${serverId}`, {
                  signal: AbortSignal.timeout(10000),
                });
                if (checkRes.ok) {
                  const checkData = await checkRes.json();
                  const serverStatus = checkData.server?.status;
                  const wsName = checkData.server?.name || resolvedWsName || 'Server';
                  // A capacity-blocked machine can never start on its current host,
                  // so it must NOT fall into the (endless) provisioning screen below.
                  // Surface the offline/error screen with the host-migration path.
                  const migrationView = readHostMigrationState(checkData.server);
                  // A migration IS RUNNING on this blocked machine right now. The
                  // block stays stamped until the new machine is healthy, so
                  // without this the migration the user started renders as the
                  // very screen offering them to start one — what they reported.
                  if (migrationView.kind === 'migrating') {
                    setMigratingHost(true);
                    setIsProvisioning(true);
                    // Seed the phase and the log from the row we have ALREADY
                    // read. Without this the screen spends its first three
                    // seconds — until the poll's first tick — captioned "setting
                    // up your server", which is both the wrong operation and the
                    // wrong reassurance for someone who just clicked Migrate.
                    if (checkData.server?.provisionStep !== undefined) {
                      setProvisionStep(checkData.server.provisionStep);
                    }
                    if (Array.isArray(checkData.server?.provisionEvents)) {
                      setProvisionEvents(checkData.server.provisionEvents);
                    }
                    setServer({ id: serverId, name: wsName, serverUrl: '', status: 'provisioning', isLocalDev: false });
                    setServerName(wsName);
                    setIsLoading(false);
                    setConnectionStep(null);
                    setConnectionStartTime(null);
                    connectionStartedRef.current = false;
                    return;
                  }
                  if (migrationView.kind === 'blocked') {
                    setCapacityBlocked(true);
                    setCapacityBlockReason(migrationView.reason);
                    setMigrationFailure(migrationView.lastFailure);
                    const ownerCheck = await checkIsServerOwner(serverId);
                    setIsServerOwner(ownerCheck);
                    setServerName(wsName);
                    setServer({ id: serverId, name: wsName, serverUrl: '', status: 'offline', isLocalDev: false });
                    setError(t('serverIsOffline'));
                    setIsLoading(false);
                    setConnectionStep(null);
                    setConnectionStartTime(null);
                    connectionStartedRef.current = false;
                    return;
                  }
                  if (serverStatus === 'provisioning' || serverStatus === 'error' || !checkData.server?.machineId) {
                    // A build, not a move — do not inherit a migration caption
                    // from an earlier render of this page.
                    setMigratingHost(false);
                    setIsProvisioning(true);
                    setServer({
                      id: serverId,
                      name: wsName,
                      serverUrl: '',
                      status: 'provisioning',
                      machineId: undefined,
                      isLocalDev: false,
                    });
                    setServerName(wsName);
                    setIsLoading(false);
                    setConnectionStep(null);
                    setConnectionStartTime(null);
                    connectionStartedRef.current = false;
                    return;
                  }
                }
              } catch {
                // Status check failed too, fall through to error
              }
            }

            // Set server name even on error so the sidebar header shows it
            if (resolvedWsName) {
              setServerName(resolvedWsName);
              setServer({
                id: serverId,
                name: resolvedWsName,
                serverUrl: '',
                status: 'offline',
                isLocalDev: false,
              });
            }

            throw new Error(errorData.error || `Session request failed (HTTP ${sessionRes.status})`);
          }

          setConnectionStep(t('sessionReceived'));
          lap('sessionParsed');
          sessionData = await sessionRes.json();

          // Check if machine was unresponsive during /info verification
          if (sessionData.machineUnresponsive) {
            setMachineUnresponsive(true);
          }

          cacheSession(serverId, sessionData);
        }

        let serverUrl = sessionData.serverUrl ?? null;
        let machineId = sessionData.machineId ?? null;

        // Set server state from session response metadata.
        // If session doesn't include serverName (older API), fetch it separately.
        let wsName = sessionData.serverName || '';
        if (!wsName) {
          lap('beforeNameFetch');
          try {
            const wsRes = await authedFetch(`${API_URL}/api/servers/${serverId}`, {
              signal,
            });
            if (wsRes.ok) {
              const wsData = await wsRes.json();
              wsName = wsData.server?.name || serverId;
              // Also pick up serverUrl/machineId if session didn't have them
              if (!serverUrl) serverUrl = wsData.server?.serverUrl || null;
              if (!machineId) machineId = wsData.server?.machineId || null;
            }
          } catch {
            // Ignore - use serverId as fallback
          }
          lap('nameFetchDone');
          if (cleanedUp) return;
        }
        if (!wsName) wsName = serverId;

        // Session granted — the starting screen gives way to the connect. The
        // starting-poll's DEADLINE stays armed: it bounds asking-to-connected,
        // and is cleared only once the socket is up. Clearing it here re-armed
        // a fresh three minutes on every granted session, so a server whose
        // address never took the socket was re-asked forever behind
        // "Connecting to…" (atlas, This computer).
        setIsStarting(false);
        setAddressProblem(sessionData.addressProblem ?? null);

        setServer({
          id: serverId,
          name: wsName,
          serverUrl: serverUrl || '',
          status: sessionData.serverStatus || 'online',
          machineId: machineId || undefined,
          isLocalDev: false,
        });
        setServerName(wsName);
        setIsLocalDev(false);
        if (sessionData.latestServerVersion) {
          useAppStore.getState().setLatestServerVersion(sessionData.latestServerVersion);
        }
        setIsLoading(false);

        if (!serverUrl) {
          console.log('[ServerPage] No serverUrl, refetching server after reprovision...');
          const refreshRes = await authedFetch(`${API_URL}/api/servers/${serverId}`, {
            signal,
          });
          if (cleanedUp) return;
          if (refreshRes.ok) {
            const refreshData = await refreshRes.json();
            serverUrl = refreshData.server.serverUrl;
            machineId = refreshData.server.machineId;
            console.log('[ServerPage] Refreshed server:', { serverUrl, machineId });
          }
        }

        if (!serverUrl) {
          // Still no address after the refetch. Not a billing state: who may
          // run a workspace is the BE's plan gate, which answers with its own
          // refusal (plan_required / credit_suspended) before any session.
          setServerUnavailable(true);
          setIsLoading(false);
          setConnectionStep(null);
          setConnectionStartTime(null);
          connectionStartedRef.current = false;
          return;
        }

        console.log('[ServerPage] Connecting with:', { serverUrl, machineId });
        setConnectionStep(t('connectingTo', { name: wsName }));
        lap('beforeWsConnect');

        // Connect via WebSocket with retry logic.
        // Two layers of retry:
        // 1. Inner loop: retries connection with current session (handles routing mismatches, transient errors)
        // 2. Outer: if all inner retries fail AND we used a cached session, fetch a fresh
        //    session from the cloud API (which wakes the machine) and retry the inner loop.
        //    Cached sessions bypass the cloud API's machine wake flow, so a stopped machine
        //    won't be woken until we explicitly request a fresh session.
        const tryConnect = async (sessionToken: string, url: string, mid: string | undefined) => {
          const MAX_RETRIES = 3;
          for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            if (cleanedUp) return;
            try {
              await connect(url, sessionToken, mid, undefined, serverId);
              lap(`wsConnected (attempt ${attempt + 1})`);
              return; // success
            } catch (connectErr) {
              const msg = connectErr instanceof Error ? connectErr.message : String(connectErr);
              console.log(`[ServerPage] Connect attempt ${attempt + 1} failed:`, msg, 'cleanedUp:', cleanedUp);

              const isRetryable = isRetryableConnectError(msg);
              if (isRetryable && attempt < MAX_RETRIES && !cleanedUp) {
                const delay = (attempt + 1) * 2000;
                console.log(`[ServerPage] Retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})...`);
                setConnectionStep(t('retryingConnection', { attempt: attempt + 1, max: MAX_RETRIES }));
                await new Promise(r => setTimeout(r, delay));
                lap(`wsRetryWait (attempt ${attempt + 1})`);
                continue;
              }
              throw connectErr;
            }
          }
        };

        try {
          await tryConnect(sessionData.serverSessionToken, serverUrl, machineId || undefined);
        } catch (connectErr) {
          // If we used a cached session and connection failed, the machine may be
          // stopped/suspended. Fetch a fresh session (which wakes the machine) and retry.
          // An address refusal is not that: a fresh session would be refused too.
          if (!cached || cleanedUp || isNetworkBlockedError(connectErr)) throw connectErr;

          const msg = connectErr instanceof Error ? connectErr.message : String(connectErr);
          console.log('[ServerPage] Cached session failed, fetching fresh session to wake machine...', msg);
          evictCachedSession(serverId);
          setConnectionStep(t('wakingServer'));

          const freshRes = await authedFetch(`${API_URL}/api/servers/${serverId}/session`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
          });

          const freshRefusal = await readIpNotAllowed(freshRes);
          if (freshRefusal) throw new NetworkBlockedError(freshRefusal);
          if (!freshRes.ok || cleanedUp) throw connectErr;

          const freshData = await freshRes.json();
          sessionData = freshData;
          setAddressProblem(freshData.addressProblem ?? null);
          serverUrl = freshData.serverUrl ?? serverUrl;
          machineId = freshData.machineId ?? machineId;

          cacheSession(serverId, freshData);

          setConnectionStep(t('connectingTo', { name: freshData.serverName || wsName }));
          lap('freshSessionFetched');

          // Retry with fresh session (machine should be awake now)
          await tryConnect(freshData.serverSessionToken, serverUrl!, machineId || undefined);
        }

        setConnectionStep(null);
        setConnectionStartTime(null);
        setMachineUnresponsive(false);
        setAddressProblem(null);
        startingDeadlineRef.current = null;
        if (cleanedUp) return;
        lap('connected');
        console.log('[ServerPage] Connected successfully');
      } catch (err) {
        if (cleanedUp) return;
        console.error('[ServerPage] Connection error:', err);
        connectionStartedRef.current = false;

        if (isNetworkBlockedError(err)) {
          setIsStarting(false);
          startingDeadlineRef.current = null;
          setConnectionStep(null);
          setConnectionStartTime(null);
          setIsLoading(false);
          setNetworkBlocked(true);
          return;
        }

        const isAbort = err instanceof DOMException && err.name === 'AbortError';
        const msg = err instanceof Error ? err.message : String(err);

        // A workspace machine is briefly unreachable while it cold-boots from
        // suspend or restarts onto a new image — Fly's edge proxy reports "could
        // not find a good candidate ... at load balancing" and the connect
        // hangs/refuses. That window can outlast a single connect attempt, so
        // rather than dead-end the user on an error for something that resolves
        // itself in ~30-60s, re-enter the bounded starting-poll: it re-attempts
        // session+connect until the machine is routable again, or the wall-clock
        // deadline trips and surfaces the real error (see the isStarting effect).
        const deadlineExceeded =
          startingDeadlineRef.current !== null && Date.now() > startingDeadlineRef.current;
        if (shouldRideOutConnectFailure({ isAbort, message: msg, deadlineExceeded })) {
          if (startingDeadlineRef.current === null) {
            startingDeadlineRef.current = Date.now() + STARTING_MAX_WAIT_MS;
          }
          console.log('[ServerPage] Transient connect failure — riding out via starting-poll:', msg);
          setIsStarting(true);
          setConnectionStep(null);
          setConnectionStartTime(null);
          setIsLoading(false);
          return;
        }

        // A hard failure ends any waking-retry loop — surface the error now
        // rather than keep polling until the deadline.
        setIsStarting(false);
        startingDeadlineRef.current = null;
        setConnectionStep(null);
        setConnectionStartTime(null);
        setIsLoading(false);
        if (isAbort) {
          const elapsedSec = connectionStartTime ? Math.floor((Date.now() - (connectionStartTime || Date.now())) / 1000) : 0;
          setError(`Session request timed out after ${elapsedSec}s. The server may be unavailable or still starting up.`);
        } else {
          setError(msg || 'Failed to connect to server');
        }
      }
    };

    loadAndConnect();

    return () => {
      cleanedUp = true;
      abortController.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, token, retryCount]);

  // The blocked screen let this device through: connect again from scratch.
  useEffect(() => {
    if (!networkBlocked || !networkBlockCleared) return;
    setNetworkBlocked(false);
    setError(null);
    connectionStartedRef.current = false;
    setIsLoading(true);
    setRetryCount(c => c + 1);
  }, [networkBlocked, networkBlockCleared]);

  // Elapsed time ticker for connection steps
  useEffect(() => {
    if (!connectionStartTime) {
      setElapsed(0);
      return;
    }
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - connectionStartTime) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [connectionStartTime]);

  // Save last server ID to localStorage for auto-redirect on next visit
  useEffect(() => {
    if (serverId && serverId !== 'local') {
      localStorage.setItem('last_server_id', serverId);
    }
  }, [serverId]);

  // Poll for server status during provisioning
  useEffect(() => {
    if (!isProvisioning || !serverId || !token) return;

    console.log('[ServerPage] Starting provisioning poll for server:', serverId);
    const pollInterval = setInterval(async () => {
      try {
        const res = await authedFetch(`${API_URL}/api/servers/${serverId}`);
        if (!res.ok) return;
        const data = await res.json();
        const ws = data.server;

        if (ws.provisionStep !== undefined) setProvisionStep(ws.provisionStep);
        if (Array.isArray(ws.provisionEvents)) setProvisionEvents(ws.provisionEvents);

        // A HOST MIGRATION THAT ENDED WITHOUT UNBLOCKING THE MACHINE.
        //
        // This poll used to exit only on 'online' or 'error', and a rolled-back
        // migration restores the row to its pre-migration status — 'offline' —
        // so neither ever came. The spinner ran forever over a migration that had
        // been dead for minutes, which is why the user's page "didn't know".
        //
        // `blocked` is a statement about the present, not about history: nothing
        // is running and the machine is still capacity-blocked ⇒ whatever was
        // under way is over and it did not work. True on the very first tick if
        // the attempt died before it — exactly the four-second case reported.
        const migrationView = readHostMigrationState(ws);
        if (migrationView.kind === 'blocked') {
          setMigratingHost(false);
          setIsProvisioning(false);
          setCapacityBlocked(true);
          setCapacityBlockReason(migrationView.reason);
          setMigrationFailure(migrationView.lastFailure);
          setIsServerOwner(await checkIsServerOwner(serverId));
          setServer({ id: serverId, name: ws.name || 'Server', serverUrl: '', status: 'offline', isLocalDev: false });
          setError(t('serverIsOffline'));
          return;
        }

        if (ws.status === 'online' || ws.status === 'error') {
          console.log('[ServerPage] Provisioning complete, status:', ws.status);
          setIsProvisioning(false);

          if (ws.status === 'error') {
            const errEvent = Array.isArray(ws.provisionEvents)
              ? [...ws.provisionEvents].reverse().find((e: { step: string }) => e.step === 'error')
              : undefined;
            setError(errEvent?.message || t('provisioningFailed'));
            return;
          }

          // Allow connection to proceed by re-triggering the load+connect effect
          connectionStartedRef.current = false;
          setRetryCount(c => c + 1);
        }
      } catch (err) {
        console.error('[ServerPage] Poll error:', err);
      }
    }, 3000);

    return () => clearInterval(pollInterval);
  }, [isProvisioning, serverId, token]);

  // Re-attempt the session while a suspended workspace wakes from sleep. Unlike
  // the provisioning poll above (which watches /api/servers status), readiness
  // here is whatever the session endpoint's fast-path decides — a freshly
  // registered, healthy machine — so we simply re-run the connect effect until
  // it stops returning `{ starting }`. Bounded by startingDeadlineRef so a
  // machine that never recovers surfaces an error instead of spinning forever.
  useEffect(() => {
    if (!isStarting || !serverId || !token) return;

    console.log('[ServerPage] Workspace waking — polling session for server:', serverId);
    const pollInterval = setInterval(() => {
      if (startingDeadlineRef.current !== null && Date.now() > startingDeadlineRef.current) {
        console.warn('[ServerPage] Workspace start timed out for server:', serverId);
        startingDeadlineRef.current = null;
        setIsStarting(false);
        connectionStartedRef.current = false;
        setIsLoading(false);
        setError(t('serverStartTimeout'));
        return;
      }
      // Re-run the load+connect effect → re-POST the session. Its fast-path
      // succeeds once the machine has booted and registered.
      connectionStartedRef.current = false;
      setRetryCount(c => c + 1);
    }, STARTING_POLL_INTERVAL_MS);

    return () => clearInterval(pollInterval);
  }, [isStarting, serverId, token, t]);

  // Timeout for connecting state (WebSocket + auth) - 35 seconds
  // (auth timeout in serverApi is 30s, give 5s buffer)
  useEffect(() => {
    if (!connecting) return;
    const timer = setTimeout(() => {
      // A connect that simply HUNG (no throw) for 35s against a machine the BE
      // flagged as transiently unreachable (machineUnresponsive — its pre-connect
      // /info probe failed) is the cold-boot / restart signature: the edge proxy
      // is holding the connection with "no good candidate" while the machine
      // comes up. Ride it out via the bounded starting-poll instead of
      // dead-ending; the deadline (armed here if needed) still bounds it.
      const deadlineExceeded =
        startingDeadlineRef.current !== null && Date.now() > startingDeadlineRef.current;
      if (shouldRideOutConnectStall({ machineUnresponsive, deadlineExceeded })) {
        if (startingDeadlineRef.current === null) {
          startingDeadlineRef.current = Date.now() + STARTING_MAX_WAIT_MS;
        }
        console.log('[ServerPage] Connect stalled on unresponsive machine — riding out via starting-poll');
        setConnectionStep(null);
        setConnectionStartTime(null);
        connectionStartedRef.current = false;
        setIsStarting(true);
        disconnect().catch(() => {});
        return;
      }
      setError(t('connectionTimedOut'));
      setConnectionStep(null);
      setConnectionStartTime(null);
      connectionStartedRef.current = false;
      disconnect().catch(() => {});
    }, 35000);
    return () => clearTimeout(timer);
  }, [connecting, disconnect, machineUnresponsive, t]);

  // Connection listeners must be active at all times (not just when connected),
  // so that onConnected can fire after a reconnect and clear the reconnecting state.
  useEffect(() => {
    const cleanup = setupConnectionListeners();
    return cleanup;
  }, [setupConnectionListeners]);

  // Setup data listeners when connected.
  // Keyed on `connected` + `connectedServerId` (from the WS state), and GATED on the
  // connected server matching the route's `serverId` (same equality tabRoutingReady
  // uses). When the user switches servers, the route param changes immediately but
  // the old WS is still alive briefly: without the gate, this effect re-fires on
  // mount against the OLD connection, re-hydrating the previous server's
  // channels/projects/todos into the new server's view mid-teardown. That stale
  // data let Layout's channel auto-select restore a previous-server channel, which
  // mounted the persistent-layer TodoView and crashed the app with React #185
  // ("Maximum update depth exceeded") during server switches. With the gate, the
  // effect fires exactly once per successful connection TO THE ROUTED SERVER.
  useEffect(() => {
    if (!connected || !connectedServerId || connectedServerId !== serverId) return;

    // This effect run IS one initialization generation. `init()` and the entry
    // seed's storage read are both in-flight work that outlives a teardown — a
    // workspace switch, a reconnect, an unmount — and a superseded generation
    // must not commit anything: its payload describes a server (or a socket
    // generation) the app has already moved off. Without this, a late
    // continuation re-installs the previous workspace's unread counts and
    // permissions over the current one's and flips `dataHydrated` on its
    // behalf, which lets the routing layer resolve deep links against stores
    // that are still empty. Route equality alone can't catch it: two
    // generations for the SAME server (disconnect → reconnect) are
    // indistinguishable by id.
    let cancelled = false;

    // Clear connection loading state - we're connected now
    setConnectionStep(null);
    setConnectionStartTime(null);
    // This generation gets a clean verdict: a previous failure must not keep
    // the error screen up over a hydration that is now succeeding.
    setHydrationError(null);

    // Immediately clear stale data from previous connections so the UI doesn't
    // flash old sessions/entities that no longer exist on the new server.
    // EXCEPT when the stores already hold THIS workspace: clearing would blank
    // the screen until init() resolves (shown→blank→shown) and, because it
    // nulls `selectedProjectId`, unmount the workspace tree along with every
    // draft the user had in progress. We still re-arm listeners + refresh the
    // snapshot below — every hydrate* replaces its map wholesale, so nothing
    // that disappeared during the gap survives the refresh, and it lands in
    // place with no visible clear.
    //
    // Two connections reach here holding this workspace's data: a remount that
    // re-attached to a live socket (back from /settings), and — the common one
    // — a RECONNECT after the socket dropped on a network blip. Both are the
    // same workspace coming back, and both must be seamless.
    const holdsThisWorkspace = hydratedServerRef.current === serverId;
    if (!holdsThisWorkspace) {
      setDataHydrated(false);
      clearJobs();
      clearTodos();
      clearAgentEntities();
      clearProjects();
      // Branch statuses are git facts about THIS workspace's repos — they must
      // never survive into a different server's session.
      useBranchStatusStore.getState().clearAll();
      usePrAuditStore.getState().clearAll();
      useAutoMergeStatusStore.getState().clearAll();
      useInstanceStore.getState().clearAll();
      useChatActivityStore.getState().clearAll();
    }

    initializeApp();

    const cleanupAgents = setupAgentListeners();
    const cleanupInstances = useInstanceStore.getState().setupListeners();
    const cleanupCategories = setupCategoryListeners();
    const cleanupPresence = setupPresenceListener();
    const cleanupUnifiedChannels = setupChannelListeners();
    const cleanupRoles = setupRoleListeners();

    // Redesign listeners
    const cleanupProjects = setupProjectListeners();
    const cleanupAgentEntities = setupAgentEntityListeners();
    const cleanupTodos = setupTodoListeners();
    const cleanupSessions = setupJobListeners();
    // `pr:linked` + `branch-status:invalidated` → the project-scoped branch store.
    const cleanupBranchStatus = useBranchStatusStore.getState().setupListeners();
    // `pr-audit:updated` → the project-scoped audit store, so a review verdict
    // lands live on every job row showing that PR, not just an open job header.
    const cleanupPrAudits = usePrAuditStore.getState().setupListeners();
    // `auto-merge:status` → what "Merge when ready" is doing with each branch.
    const cleanupAutoMergeStatus = useAutoMergeStatusStore.getState().setupListeners();
    // `base-branch:synced` → the local base couldn't follow a push/merge on
    // GitHub; raised as a modal on whichever project tab the user is on.
    const cleanupBaseBranchSync = useBaseBranchSyncStore.getState().setupListeners();
    // `chat:activity` → which agent chats are working or armed (the Agent Chat
    // button's count). Re-read on every connection generation: a socket that
    // was down missed the news.
    const cleanupChatActivity = useChatActivityStore.getState().setupListeners();
    const cleanupAgentWorkflowUpdated = subscribeToAgentWorkflowUpdatedEvents(
      (cb) => window.server.agentEntities.onAgentWorkflowUpdated(cb),
    );
    const cleanupJobWorkflowUpdated = subscribeToJobWorkflowUpdatedEvents(
      (cb) => window.server.jobs.onJobWorkflowUpdated(cb),
    );

    // A run this retry loop did not ask for is a new connection generation, and
    // it gets a fresh budget.
    if (refreshRetryPendingRef.current) refreshRetryPendingRef.current = false;
    else refreshRetriesRef.current = 0;

    /** Re-run this effect after a failed refresh: 2s, 4s, 8s, then give up. */
    const scheduleRefreshRetry = () => {
      if (refreshRetriesRef.current >= REFRESH_MAX_RETRIES) {
        console.warn('[ServerPage] Workspace refresh still failing; serving the loaded workspace on live events alone');
        return;
      }
      const attempt = ++refreshRetriesRef.current;
      refreshRetryPendingRef.current = true;
      refreshRetryTimerRef.current = window.setTimeout(() => {
        refreshRetryTimerRef.current = null;
        setHydrationAttempt((c) => c + 1);
      }, REFRESH_RETRY_BASE_MS * 2 ** (attempt - 1));
    };

    // What this client knew when the refresh was requested. Only meaningful on
    // the skip path: there the stores stay LIVE (and the user keeps working)
    // while init() is in flight, so the snapshot cannot be applied as the whole
    // truth — see reconcileRefresh.
    const baseline = holdsThisWorkspace ? captureWorkspaceBaseline() : null;

    // Batch-fetch all entities via single init call, fall back to individual fetches
    // `async` for the desktop seed's storage read below — the trailing
    // `.catch` still receives a rejection from anywhere inside.
    window.server.init().then(async (data) => {
      if (cancelled) return;
      markWorkspaceOpen(serverId!, 'workspace data received');
      // A payload that does not carry the entity lists is not an init response
      // (a proxy's 200, a truncated body). Hydrating its absences as "empty"
      // would wipe a workspace that is merely unreachable — on the skip path,
      // over data that is still perfectly good. Fail instead: the catch below
      // retries a refresh and recovers a cold load.
      assertWorkspaceSnapshot(data);
      // Every store from the one snapshot (the phone app hydrates through the
      // same function). On a refresh the snapshot is reconciled against what
      // this client learned while it was in flight; on a cold load `baseline`
      // is null and each is a plain wholesale replace.
      const { channels: unifiedChannelList } = applyWorkspaceSnapshot(data, baseline);
      // A workspace older than `tabLayouts` leaves each project to load its own on entry.
      if (data.tabLayouts) hydrateTabLayoutsFromInit(data.tabLayouts as Parameters<typeof hydrateTabLayoutsFromInit>[0], data.tanks.map((p) => p.id));

      // The entry project, for BOTH form factors: useServerTabRouting owns
      // URL↔store resolution (canonical project-selection + legacy redirects),
      // so all that is needed here is a project for TabContent to render
      // immediately; the routing hook then reconciles the selection and job
      // from the URL.
      //
      // Which project this workspace entry opens: the URL's project (a deep
      // link) → the one the user last had open here → the first by sort order.
      // Asynchronous because the remembered id comes from the platform storage
      // adapter (a filesystem store on the desktop app), so the seed re-reads
      // the live URL after that and honours this generation's cancellation —
      // see seedEntryProject.
      //
      // The mobile single-selection bridge that used to run instead of this —
      // resolving /session|/channel|/todo|/agent and ?todo=|?channel= straight
      // onto a lone selection with the project nulled — is gone with the shell
      // it served. Those pathnames are canonicalised by useServerTabRouting,
      // which is no longer gated on form factor.
      await seedEntryProject({
        serverId: serverId!,
        getPathname: () => window.location.pathname,
        isCancelled: () => cancelled,
      });
      if (cancelled) return;
      // Restore the unread baselines the user already has here, THEN baseline
      // the channels not yet tracked (new since the last visit) — all of them
      // in one update. The load has to finish first: it replaces the map, so
      // baselines written before it resolved were thrown away, and every
      // channel counted as new on every switch.
      const unread = useUnreadStore.getState();
      await unread.loadFromStorage(connectedServerId!);
      if (cancelled) return;
      unread.setServerCounts(data.chatMessageCounts ?? {});
      unread.initChannels(snapshotUnreadEntries(data, unifiedChannelList));
      // The stores hold this workspace now, so the next connection to it (a
      // reconnect) refreshes in place instead of clearing.
      hydratedServerRef.current = serverId ?? null;
      refreshRetriesRef.current = 0;
      setDataHydrated(true);

    }).catch(async (err) => {
      if (cancelled) return;
      // The socket layer aborts an init when the connection it belonged to is
      // torn down (a switch, a reconnect). That generation is over; the next
      // effect run hydrates the new one. Recovering here would fetch the NEW
      // server's entities on behalf of the old generation.
      if ((err as { name?: string })?.name === 'AbortError') return;

      // A failed REFRESH is not a failed load, and the cold-load recovery below
      // is the wrong tool for it — it is built to rebuild stores this effect
      // just emptied, and against live ones it does damage:
      //   - `recovered()` asks the stores whether anything landed, which is
      //     only honest when they were empty to begin with. Here it reads the
      //     pre-gap data and calls a hydration that fetched nothing a success.
      //   - `projects.list` answers `[]` for any non-OK response (a machine
      //     still booting after the reconnect answers 502), and an empty
      //     snapshot retires the selected project — unmounting the workspace
      //     and the drafts in it, which is the very bug this path exists for.
      //   - `fetchTodos` MERGES rather than replaces, so it cannot express a
      //     deletion anyway.
      // The stores still hold this workspace and the listeners are re-armed, so
      // the honest move is to keep serving it and ask again.
      if (holdsThisWorkspace) {
        console.warn('[ServerPage] Workspace refresh failed; keeping the loaded workspace:', err);
        scheduleRefreshRetry();
        return;
      }
      console.warn('[ServerPage] Batch init failed, falling back to individual fetches:', err);

      // Recovery must reach the SAME end state as the success path above:
      // entities loaded AND an entry project selected. It previously did only
      // the first half — it fired these fetches without awaiting them, flipped
      // `dataHydrated`, and never seeded a project. With projects loaded and
      // none selected, renderContent falls past the getting-started branch to a
      // textless spinner that nothing re-runs, which is how a healthy, online
      // workspace became permanently "stuck loading". See
      // hydrateWorkspaceFallback for the full account.
      const result = await hydrateWorkspaceFallback({
        fetches: [
          () => Promise.resolve(fetchAgents()),
          () => Promise.resolve(fetchRoles()),
          () => Promise.resolve(fetchProjects(connectedServerId!)),
          () => Promise.resolve(fetchEntities(connectedServerId!)),
          () => Promise.resolve(fetchTodos({ serverId: connectedServerId! })),
          () => Promise.resolve(fetchJobs({ serverId: connectedServerId! })),
        ],
        // Ask the stores, not the promises: each fetch* above swallows its own
        // error and resolves regardless, so a total outage is indistinguishable
        // from success at the promise level.
        recovered: () =>
          useProjectStore.getState().projects.size > 0 ||
          useAgentEntityStore.getState().entities.size > 0 ||
          useAgentStore.getState().agents.size > 0,
        seed: () =>
          seedEntryProject({
            serverId: serverId!,
            getPathname: () => window.location.pathname,
            isCancelled: () => cancelled,
          }),
        isCancelled: () => cancelled,
      });

      if (cancelled) return;

      if (!result.ok) {
        // Recovery produced nothing. Saying so beats hydrating into an empty
        // shell, which would tell a user with 11 projects that they have none.
        setHydrationError(err instanceof Error ? err.message : String(err));
        return;
      }
      hydratedServerRef.current = serverId ?? null;
      refreshRetriesRef.current = 0;
      setDataHydrated(true);
    });

    return () => {
      // Supersede this generation: any init/seed work still in flight becomes
      // a no-op instead of committing state on behalf of a connection the app
      // has already torn down.
      cancelled = true;
      if (refreshRetryTimerRef.current !== null) {
        // Cancelled before it fired: the run it would have caused never
        // happens, so the next one is a new generation.
        window.clearTimeout(refreshRetryTimerRef.current);
        refreshRetryTimerRef.current = null;
        refreshRetryPendingRef.current = false;
      }
      cleanupAgents();
      cleanupCategories();
      cleanupPresence();
      cleanupUnifiedChannels();
      cleanupRoles();
      cleanupProjects();
      cleanupAgentEntities();
      cleanupTodos();
      cleanupSessions();
      cleanupInstances();
      cleanupBranchStatus();
      cleanupPrAudits();
      cleanupAutoMergeStatus();
      cleanupBaseBranchSync();
      cleanupChatActivity();
      cleanupAgentWorkflowUpdated();
      cleanupJobWorkflowUpdated();
      useUnreadStore.getState().clearAll();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, connectedServerId, serverId, hydrationAttempt, initializeApp, setupAgentListeners, setupCategoryListeners, setupPresenceListener, setupRoleListeners, setupProjectListeners, setupAgentEntityListeners, setupTodoListeners, setupJobListeners, fetchAgents, fetchRoles, fetchProjects, fetchEntities, fetchTodos, fetchJobs]);

  // Project / channel / agent settings render as an overlay on top of the
  // home view so the underlying work session (channel, project view, etc.)
  // stays mounted and is restored when settings closes.
  const renderSettingsOverlay = () => {
    switch (currentPage) {
      case 'channel-settings': {
        const settingsChannel = selectedChannel;
        return settingsChannel ? (
          <ChannelSettingsPage
            channel={settingsChannel as any}
            onBack={() => useAppStore.getState().setCurrentPage('home')}
          />
        ) : null;
      }
      case 'agent-entity-settings':
        return selectedAgentEntity ? (
          <AgentEntitySettingsPage
            agent={selectedAgentEntity}
            onBack={() => useAppStore.getState().setCurrentPage('home')}
          />
        ) : null;
      case 'project-settings':
        return selectedProject ? (
          <ProjectSettingsPage
            project={selectedProject}
            onBack={() => useAppStore.getState().setCurrentPage('home')}
          />
        ) : null;
      default:
        return null;
    }
  };

  // Content for the main area - depends on connection state and current page
  const renderContent = () => {
    // What the address answered, on EVERY waiting screen, not only the final
    // error: the API names it on the first session, and holding it back behind
    // three minutes of "Retrying connection…" / "Starting…" left the member
    // with no reason at all.
    const addressProblemLine = addressProblem ? (
      <p className="text-slate-400 text-xs font-mono max-w-md text-center break-words">
        {addressProblem}
      </p>
    ) : null;

    // Pages accessible regardless of connection state
    switch (currentPage) {
      case 'settings':
        return <Settings />;
      case 'agents':
        return (
          <AgentsPage
            onBack={() => useAppStore.getState().setCurrentPage('home')}
            onCreateAgent={() => window.dispatchEvent(new CustomEvent('runhq:create-agent'))}
            onSelectAgent={(id) => {
              useAgentEntityStore.getState().selectAgentEntity(id);
              useAppStore.getState().setCurrentPage('home');
            }}
          />
        );
    }

    // Server settings — URL-driven (/server/:id/settings), rendered like page
    // content below the navbar (desktop) / inside the shell (mobile). Checked
    // before the connection gates for parity with the old overlay, which was
    // reachable while the WS was still connecting (it's mostly cloud-API data).
    if (atServerSettings) {
      return <ServerSettings />;
    }

    // Server-home hub — URL-driven (/server/:id/home[/section]), like server
    // settings above, and checked BEFORE the connection gates for the same
    // reason: its Servers / Pull Requests / Billing sections are all cloud-API
    // data with no server bridge. A stuck, unreachable, or errored server must
    // NOT trap the user behind the loading/error spinner here — the hub's
    // "Servers" section is the escape hatch for switching to another server
    // (reached via the server rail's Home square). Mobile reaches the hub
    // via an early return before the main Layout (so it is also outside the
    // drawer — see the note on that branch); this is the desktop,
    // embedded-below-navbar path.
    // The server-home hub, embedded below the navbar for BOTH form factors.
    // Mobile used to get a standalone full-viewport copy rendered OUTSIDE
    // Layout, which carried neither the navbar nor the drawer — so reaching the
    // hub on a phone stranded you with no navigation, the same dead end the
    // per-view hamburgers left on Deploy/Git/Members/… Now that the navbar
    // renders on mobile, that special case had no premise left and is gone.
    if (atServerHome) {
      return (
        <ServerHomeView
          section={parseServerHomeSection(serverId!, location.pathname) ?? 'dashboard'}
        />
      );
    }

    // Dashboard — URL-driven (/server/:id/dashboard) for BOTH form factors, the
    // sortable project grid over the aquarium backdrop. Unlike the hub above it
    // IS server-scoped, so it waits on hydration with its own loader rather
    // than rendering an empty grid. Mobile used to render it from
    // `currentPage`, set by the drawer's Dashboard row; the drawer hosts the
    // channel pane now, whose server header menu navigates to this URL.
    if (atServerDashboard) {
      return (
        <div className="h-full">
          {dataHydrated ? (
            <DashboardView
              onOpenProject={serverHomeNav?.onOpenProject}
              onOpenSelection={serverHomeNav?.onOpenSelection}
              onOpenChannel={serverHomeNav?.onOpenChannel}
              onOpenTodo={serverHomeNav?.onOpenTodo}
              onOpenJob={serverHomeNav?.onOpenJob}
              onOpenAgents={serverHomeNav?.onOpenAgents}
            />
          ) : (
            <div className="h-full flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-slate-500" />
            </div>
          )}
        </div>
      );
    }

    // Server-wide Reports — like the Dashboard, server-scoped and so behind
    // hydration: its rows name projects from the project store.
    if (atServerReports) {
      return (
        <div className="h-full">
          {dataHydrated && serverHomeNav ? (
            <ReportsView scope={{ kind: 'server', onOpenTask: serverHomeNav.onOpenTodoById }} />
          ) : (
            <div className="h-full flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-slate-500" />
            </div>
          )}
        </div>
      );
    }

    // Home page - show connection status when not ready
    if (isLoading) {
      return (
        <div className="h-full relative flex flex-col items-center justify-center">
          <Loader2 className="w-8 h-8 animate-spin text-slate-400 mb-4" />
          <p className="text-slate-400">{t('loadingServer')}</p>
        </div>
      );
    }

    if (serverGone) {
      return (
        <div className="h-full flex flex-col">
          <div className="flex-1 flex flex-col items-center justify-center px-6">
            <div className="text-center max-w-md flex flex-col items-center">
              <p className="text-slate-300 text-lg mb-2">{t('serverNoLongerExists')}</p>
              <p className="text-slate-500 text-sm mb-6 flex items-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                {t('redirectingToServers')}
              </p>
            </div>
          </div>
        </div>
      );
    }

    // The app-root blocked screen covers this; render nothing behind it.
    if (networkBlocked) {
      return <div className="h-full" />;
    }

    if (accessDenied) {
      return (
        <div className="h-full flex flex-col">
          <div className="flex-1 flex flex-col items-center justify-center px-6">
            <div className="text-center max-w-md">
              <p className="text-slate-300 text-lg mb-6">{t('serverAccessRevoked')}</p>
              <button
                onClick={() => navigate('/', { replace: true })}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors text-sm"
              >
                {t('goToYourServers')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    // Quarantined — a dead end by design, so it gets a DEAD-END screen: no
    // spinner, no poll, no "Try again" (there is nothing to try). The reason the
    // operator recorded (machine/volume ids, which migration step failed) is
    // deliberately not in the response body and not shown here — it lives in the
    // admin UI and the API logs.
    if (quarantined) {
      return (
        <div className="h-full flex flex-col">
          <div className="flex-1 flex flex-col items-center justify-center px-6">
            <div className="text-center max-w-md">
              <AlertTriangle className="w-8 h-8 mx-auto text-amber-400 mb-4" />
              <p className="text-slate-300 text-lg mb-2">{server?.name || connectedServerName || 'Server'}</p>
              <p className="text-slate-300 mb-2">{t('serverQuarantined')}</p>
              <p className="text-slate-500 text-sm">{t('serverQuarantinedHint')}</p>
            </div>
          </div>
        </div>
      );
    }

    // Machine reaped by the provider — a dead end for waiting, but NOT a dead
    // end for the user: the disk is intact, so the owner gets a rebuild button
    // and everyone else gets told who can press it. No spinner, no poll.
    if (machineMissing) {
      return (
        <div className="h-full flex flex-col">
          <div className="flex-1 flex flex-col items-center justify-center px-6">
            <div className="text-center max-w-md">
              <AlertTriangle className="w-8 h-8 mx-auto text-amber-400 mb-4" />
              <p className="text-slate-300 text-lg mb-2">{server?.name || connectedServerName || 'Server'}</p>
              <p className="text-slate-300 mb-2">{t('serverMachineMissing')}</p>
              <p className="text-slate-500 text-sm mb-4">{t('serverMachineMissingHint')}</p>
              {/* `isServerOwner` alone, NOT the usual `isServerOwner || isAdmin`:
                  `useIsAdmin()` reports true whenever `myPermissions` is null
                  ("not yet received, backend enforces"), and on this screen it is
                  ALWAYS null — we return before the workspace connection that
                  would populate it, and that connection can never succeed against
                  a machine that does not exist. The gate would be permanently
                  open. `isServerOwner` is resolved just above from a real
                  membership fetch, so it is the only trustworthy signal here. */}
              {isServerOwner ? (
                <>
                  <p className="text-slate-500 text-sm mb-4">{t('serverMachineMissingOwnerHint')}</p>
                  <button
                    onClick={async () => {
                      if (rebuildingMissingMachine) return;
                      setRebuildingMissingMachine(true);
                      setRebuildMissingError(null);
                      try {
                        const result = await window.server?.cloud?.rebuildMachine?.(serverId) as
                          | { success?: boolean; error?: string }
                          | undefined;
                        // Require an explicit success. `undefined` means the RPC
                        // surface isn't there at all — treating that as "started"
                        // would show a provisioning spinner for a rebuild that
                        // never happened.
                        if (!result?.success) {
                          setRebuildMissingError(result?.error || t('rebuildFailed'));
                          setRebuildingMissingMachine(false);
                          return;
                        }
                        // Rebuild claimed the server and parks it in
                        // 'provisioning'. Hand the page to the provisioning
                        // screen, which already polls for it coming back.
                        setMachineMissing(false);
                        setIsProvisioning(true);
                      } catch (err) {
                        setRebuildMissingError(err instanceof Error ? err.message : String(err));
                        setRebuildingMissingMachine(false);
                      }
                    }}
                    disabled={rebuildingMissingMachine}
                    className="px-4 py-2 text-sm bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white rounded"
                  >
                    {rebuildingMissingMachine ? t('rebuilding') : t('rebuildMachine')}
                  </button>
                  {rebuildMissingError && (
                    <p className="text-sm text-red-400 mt-3">{rebuildMissingError}</p>
                  )}
                </>
              ) : (
                <p className="text-slate-500 text-sm">{t('serverMachineMissingContactOwner')}</p>
              )}
            </div>
          </div>
        </div>
      );
    }

    if (byodOffline && serverId && runsOnComputer) {
      return (
        <ComputerOfflineNotice
          serverId={serverId}
          computer={runsOnComputer}
          isOwner={!!isServerOwner}
          onBackOnline={retryByodSession}
        />
      );
    }

    if (byodOffline && serverId) {
      return (
        <ByodOfflineNotice
          serverId={serverId}
          serverName={server?.name || connectedServerName || 'Server'}
          isOwner={isServerOwner}
          neverConnected={byodOffline.neverConnected}
          containerName={byodOffline.containerName}
          hostOs={byodOffline.hostOs}
          onBackOnline={retryByodSession}
        />
      );
    }

    if (serverUnavailable) {
      return (
        <div className="h-full flex flex-col">
          <div className="flex-1 flex flex-col items-center justify-center px-6">
            <div className="text-center max-w-md">
              <p className="text-slate-300 text-lg mb-6">{t('serverIsOffline')}</p>
              <button
                onClick={() => {
                  connectionStartedRef.current = false;
                  setServerUnavailable(false);
                  setServer(null);
                  setIsLoading(true);
                  setRetryCount(c => c + 1);
                }}
                className="px-4 py-2 bg-slate-700 hover:bg-slate-600 rounded-lg transition-colors text-sm text-slate-300"
              >
                {t('tryAgain')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (error) {
      return (
        <div className="h-full flex flex-col">
          <div className="flex-1 flex flex-col items-center justify-center">
            <p className="text-red-400 mb-4">{error}</p>
            {addressProblemLine && <div className="mb-4">{addressProblemLine}</div>}
            {machineUnresponsive && (
              <p className="text-amber-400 text-sm mb-4 max-w-md text-center">
                {t('serverUnresponsive')}
              </p>
            )}
            {capacityBlocked && (isServerOwner || isAdmin) && (
              <CapacityBlockedPanel
                className="mb-4 max-w-md w-full"
                reason={capacityBlockReason}
                lastFailure={migrationFailure}
                onMigrate={() => setShowMigrateHost(true)}
              />
            )}
            {showMigrateHost && (
              <MigrateHostModal
                serverId={serverId}
                onClose={() => setShowMigrateHost(false)}
                onMigrationStarted={() => {
                  setShowMigrateHost(false);
                  setCapacityBlocked(false);
                  // The previous attempt's failure belongs to the previous
                  // attempt. The poll re-reads the row and will surface THIS
                  // one's outcome if it also fails.
                  setMigrationFailure(null);
                  setError(null);
                  setMigratingHost(true);
                  setIsProvisioning(true);
                }}
              />
            )}
            <div className="flex gap-3">
              {machineUnresponsive && (
                <button
                  onClick={async () => {
                    try {
                      await window.server?.cloud?.restartMachine?.(serverId);
                      setMachineUnresponsive(false);
                      connectionStartedRef.current = false;
                      setError(null);
                      setServer(null);
                      setIsLoading(true);
                      setRetryCount(c => c + 1);
                    } catch {
                      setError(t('failedToRestartServer'));
                    }
                  }}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-700 rounded-lg transition-colors text-sm flex items-center gap-2"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  {t('restartServer')}
                </button>
              )}
              <button
                onClick={() => {
                  connectionStartedRef.current = false;
                  setError(null);
                  setMachineUnresponsive(false);
                  setServer(null);
                  setIsLoading(true);
                  setRetryCount(c => c + 1);
                }}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors text-sm"
              >
                {t('tryAgain')}
              </button>
            </div>
          </div>
        </div>
      );
    }

    // Suspended for exhausted credit — terminal until the owner pays, and the
    // owner is the only one who can. No spinner, no poll; a way out for both.
    if (creditSuspended || planRequired) {
      return (
        <div className="h-full flex flex-col">
          <div className="flex-1 flex flex-col items-center justify-center px-6">
            <div className="text-center max-w-md">
              <CreditCard className="w-10 h-10 mx-auto text-amber-400 mb-3" />
              <p className="text-slate-300 text-lg mb-2">{server?.name || connectedServerName || 'Server'}</p>
              <h2 className="text-xl font-semibold text-white mb-2">{t(planRequired ? 'serverPlanRequired' : 'serverCreditSuspended')}</h2>
              <p className="text-slate-400 mb-6 text-sm">{planRequired ? (planRefusalText ?? t('serverPlanRequiredHint')) : t('serverCreditSuspendedHint')}</p>
              {/* `isServerOwner` alone — see the machine-missing screen above for
                  why `useIsAdmin()` cannot be trusted before a connection exists. */}
              {!purchasesInApp() ? (
                // The Mac App Store build sells nothing: no price, no way to buy, only a fresh look.
                isServerOwner && (
                  <button
                    onClick={checkCreditAndRetry}
                    disabled={creditChecking}
                    className="mt-2 flex items-center gap-2 mx-auto px-4 py-2 text-slate-400 hover:text-white transition-colors disabled:opacity-50 text-sm"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {creditChecking ? t('checking') : t('recheck')}
                  </button>
                )
              ) : isServerOwner ? (
                <>
                  {/* The API's sentence already says what to choose. */}
                  {!(planRequired && planRefusalText) && (
                    <p className="text-slate-500 text-sm mb-4">{t(planRequired ? 'serverPlanRequiredOwnerHint' : 'serverCreditSuspendedOwnerHint')}</p>
                  )}
                  <button
                    onClick={() => navigate('/settings?section=billing')}
                    className="px-6 py-3 bg-blue-300 hover:bg-blue-200 text-slate-950 font-medium rounded-xl transition-colors"
                  >
                    {t(planRequired ? 'choosePlan' : 'subscribeOrAddCredits')}
                  </button>
                  <button
                    onClick={checkCreditAndRetry}
                    disabled={creditChecking}
                    className="mt-4 flex items-center gap-2 mx-auto px-4 py-2 text-slate-400 hover:text-white transition-colors disabled:opacity-50 text-sm"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {creditChecking ? t('checking') : t(planRequired ? 'planCheckAgain' : 'creditCheckAgain')}
                  </button>
                </>
              ) : (
                <p className="text-slate-500 text-sm">{t(planRequired ? 'serverPlanRequiredContactOwner' : 'serverCreditSuspendedContactOwner')}</p>
              )}
            </div>
          </div>
        </div>
      );
    }

    if (isStarting) {
      return (
        <div className="h-full relative flex flex-col items-center justify-center px-6 text-center">
          <Loader2 className="w-8 h-8 animate-spin text-blue-400 mb-4" />
          {/* `connectedServerName`, not a bare `serverName` — the latter is not a
              binding in this component (only the STORE SETTER `setServerName` is),
              so it was a live ReferenceError waiting for a `server` with no name to
              reach the right-hand side of the `||`. */}
          <p className="text-slate-300 font-medium">{server?.name || connectedServerName || 'Server'}</p>
          {/* When another op holds the server's lock the BE names it, so say so
              ("Restart in progress…") rather than showing an unexplained spinner.
              Any kind we have no copy for falls back to the cold-boot wording. */}
          <p className="text-slate-400 mt-1">
            {startingReasonKey ? t(startingReasonKey, { defaultValue: t('serverStarting') }) : t('serverStarting')}
          </p>
          <p className="text-slate-500 text-sm mt-2">
            {startingReasonKey ? t('serverBusyHint') : t('serverStartingHint')}
          </p>
          {addressProblemLine && <div className="mt-4">{addressProblemLine}</div>}
        </div>
      );
    }

    if (isProvisioning) {
      const fraction = provisionProgressFraction(provisionStep);
      const pct = Math.max(8, Math.round(fraction * 100));
      // A migration is not a build, and saying "Setting up your server" over one
      // is how a user watching their workspace MOVE ends up unsure anything they
      // asked for is happening. The heading names the operation; the phase label
      // and the event log below say where it has got to.
      const migrating = migratingHost || isHostMigrationStep(provisionStep);
      const phaseLabel = provisionStep
        ? t(`provisionStep_${provisionStep}`, {
            defaultValue: migrating ? t('migratingHostTitle') : t('settingUpServer'),
          })
        : t('settingUpServer');
      return (
        <div className="h-full relative flex flex-col items-center justify-center px-6 text-center">
          <Loader2 className="w-8 h-8 animate-spin text-blue-400 mb-4" />
          <p className="text-slate-300 font-medium">{server?.name || 'Server'}</p>
          {migrating && <p className="text-amber-300 text-sm mt-1">{t('migratingHostTitle')}</p>}
          <p className="text-slate-400 mt-1">{phaseLabel}</p>
          <div className="w-full max-w-sm mt-4">
            <div className="h-1.5 w-full rounded-full bg-slate-700 overflow-hidden">
              <div
                className="h-full bg-blue-400 transition-all duration-500 ease-out"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
          <p className="text-slate-500 text-sm mt-2">
            {migrating ? t('migratingHostHint') : t('settingUpMayTakeMinutes')}
          </p>
          {provisionEvents.length > 0 && (
            <div className="w-full max-w-sm mt-4 max-h-40 overflow-y-auto rounded bg-slate-800/60 p-2 text-left font-mono text-[11px] text-slate-400 space-y-0.5">
              {provisionEvents.map((e, i) => (
                <div key={`${e.createdAt}-${e.step}-${i}`} className={e.step === 'error' ? 'text-red-400' : ''}>
                  <span className="text-slate-600">
                    {new Date(e.createdAt).toLocaleTimeString()}
                  </span>{' '}
                  {e.message}
                </div>
              ))}
            </div>
          )}
        </div>
      );
    }


    if ((connectionStep || connecting) && !connected) {
      return (
        <div className="h-full relative flex flex-col items-center justify-center px-6 text-center">
          <Loader2 className="w-8 h-8 animate-spin text-blue-400 mb-4" />
          <p className="text-slate-300 font-medium max-w-sm break-words">{connectionStep || t('connecting')}</p>
          {elapsed > 0 && (
            <p className="text-slate-500 text-sm mt-2">{t('elapsed', { seconds: elapsed })}</p>
          )}
          {elapsed >= 5 && !machineUnresponsive && (
            <p className="text-slate-600 text-xs mt-1">{t('serverWakingUp')}</p>
          )}
          {machineUnresponsive && (
            <div className="mt-4 flex items-center gap-2 text-amber-400 text-sm">
              <AlertTriangle className="w-4 h-4" />
              <span>{t('serverMayBeUnresponsive')}</span>
            </div>
          )}
          {addressProblemLine && <div className="mt-4">{addressProblemLine}</div>}
        </div>
      );
    }

    // The project workspace, for BOTH form factors: TabContent is the one view
    // router, driven by the channel pane's selection. Desktop used to enforce
    // "a channel selection nulls the project" and render channels from a
    // separate persistent layer; a chat channel is a pane selection like any
    // other, so both are gone and there is a single render path.
    //
    // Server-home landing is handled above the connection gates (see the
    // `atServerHome` branch) so it stays reachable while the
    // routed server is loading/unreachable. Project content follows.
    if (selectedProjectId) {
      return (
        <TabContent
          projectId={selectedProjectId}
          selection={paneSelection}
          onSelectJob={(id) => useJobStore.getState().selectJob(id)}
          selectedJobId={selectedSessionId}
          isAdmin={isAdmin}
        />
      );
    }
    // A known hydration failure outranks every "looks empty" reading below:
    // `dataHydrated` can already be true when re-attaching to a live
    // connection, so without this an outage renders "create your first
    // project" to someone who has eleven.
    if (hydrationError) {
      return (
        <WorkspaceLoadFailed
          serverName={server?.name || connectedServerName}
          error={hydrationError}
          onRetry={() => setHydrationAttempt((c) => c + 1)}
        />
      );
    }
    // No project selected: if the server has none, show getting-started;
    // otherwise the seed logic in the connect effect will select one shortly.
    // Agents do not count: every server is seeded with built-in ones, so a
    // workspace without projects has agents and nothing would ever select one.
    const projectCount = useProjectStore.getState().projects.size;
    if (dataHydrated && projectCount === 0) {
      return (
        <GettingStartedPanel
          isAdmin={isAdmin}
          onCreateProject={(mode) => window.dispatchEvent(createProjectEvent(mode))}
          onCreateAgent={() => window.dispatchEvent(new CustomEvent('runhq:create-agent'))}
          onInviteMember={() => window.dispatchEvent(new CustomEvent('runhq:invite-member'))}
        />
      );
    }
    return (
      <div className="h-full flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-slate-500" />
      </div>
    );
  };

  // The persistent channel layer is GONE. It kept every visited channel mounted
  // and toggled visibility, which only made sense while a channel selection was
  // mutually exclusive with a project — it pinned itself over TabContent
  // otherwise, which is exactly why desktop routing had to keep clearing the
  // channel. TabContent owns keep-alive now (keyed by selection, chat included),
  // so there is one mounting story instead of two competing ones.
  const isHomePage = currentPage === 'home';
  // Settings pages overlay home content — treat them as home for base-layer
  // rendering. (Server settings is NOT an overlay — it's a URL-driven page,
  // see atServerSettings.)
  const isSettingsOverlay = currentPage === 'channel-settings'
    || currentPage === 'project-settings'
    || currentPage === 'agent-entity-settings';
  const showHomeBase = isHomePage || isSettingsOverlay;
  // The disconnected/reconnecting overlay COVERS renderContent only when a
  // CHANNEL was open on the now-down server: a chat channel is live, per-message
  // content that is simply wrong to leave readable while the socket is down.
  // Covering, not replacing: it used to render instead of the workspace, which
  // unmounted the whole tree the moment the socket dropped and destroyed
  // whatever the user was typing — over a blip that fixes itself in seconds.
  // The panel is opaque, so it says exactly as much as it did before.
  // It must NOT cover the URL-driven hub pages (server-home, server-settings):
  // those are cloud-API escape hatches that must stay usable while the server is
  // unreachable — switching servers from the home hub's "Servers" section is the
  // whole point. The dashboard is server-scoped, so it is NOT excluded here — a
  // downed server means it has nothing live to show and the overlay is honest.
  const showDisconnectedOverlay =
    showHomeBase && !!selectedChannelId && !connected && !isLoading && !atServerHome && !atServerSettings;

  // Always render Layout - sidebar is always visible
  return (
    <Layout>
      {/* The workspace — TabContent for a project, otherwise the page-level
          views renderContent falls through to. Rendered unconditionally so a
          dropped socket never unmounts it: the disconnected panel below is an
          overlay over this, not a replacement for it. */}
      {renderContent()}
      {/* Disconnected/reconnecting overlay — covers the content while the
          socket is down and a chat channel is what's on screen. Absolute
          against the Layout content column, which is `relative` (the same
          anchor its "Restarting server..." overlay uses). */}
      {showDisconnectedOverlay && (
        <>
          {reconnecting ? (
            <div className="absolute inset-0 z-50 flex flex-col items-center justify-center bg-slate-900">
              <Loader2 className="w-8 h-8 animate-spin text-blue-400 mb-4" />
              <p className="text-slate-300 font-medium">{t('reconnecting')}</p>
              <p className="text-slate-500 text-sm mt-2">
                {t('reconnectAttempt', { attempt: reconnectAttempt })}
              </p>
              {/* Escape hatch — reconnection retries forever on its own, but a
                  hard reload can help if client state is wedged. */}
              <button
                onClick={() => window.location.reload()}
                className="mt-6 px-4 py-2 bg-slate-700 hover:bg-slate-600 rounded-lg transition-colors text-sm text-slate-300"
              >
                {t('reconnect')}
              </button>
            </div>
          ) : (
            <div className="absolute inset-0 z-50 flex flex-col items-center justify-center bg-slate-900">
              <p className="text-slate-400 mb-4">{t('disconnected')}</p>
              <button
                onClick={() => window.location.reload()}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors text-sm"
              >
                {t('reconnect')}
              </button>
            </div>
          )}
        </>
      )}
      {/* "Local main wasn't updated" after a push/merge on GitHub the workspace
          couldn't apply. Mounted once for both form factors, so it is raised
          wherever the user is looking — a modal, not tab content. The project is
          taken from what IS on screen, because the legacy shells could leave
          `selectedProjectId` null while a job or channel was open. Only while
          connected to the ROUTED server (the outcome is fetched from the
          workspace on mount): during a server switch the old socket can outlive
          the route change for a render, and the alert must not hydrate against it. */}
      {connected && serverId && connectedServerId === serverId && alertProjectId && (
        <BaseBranchSyncAlert projectId={alertProjectId} serverId={serverId} onOpenJob={serverHomeNav?.onOpenJobById} />
      )}
      {/* Project/channel/agent settings overlay — sits above the home view so the
          underlying channel/project stays mounted and is restored on close. */}
      {isSettingsOverlay && (
        <div className="absolute inset-0 z-20 bg-slate-900 overflow-hidden">
          {renderSettingsOverlay()}
        </div>
      )}
      {/* New Job dialog, for BOTH form factors. It used to be guarded with
          !isMobile because the drawer's own channel list mounted a second copy;
          that list is gone, so this is the only mount and the guard would simply
          make the dialog unreachable on mobile. The modal is a fixed/portal
          overlay, so its position in the tree is irrelevant. */}
      {quickTaskProjectId && (
        <QuickTaskModal
          projectId={quickTaskProjectId}
          seed={quickTaskSeed}
          onClose={() => useJobStore.getState().setQuickTaskProjectId(null)}
          onSaved={(todoId) => serverHomeNav?.onOpenTodoById(quickTaskProjectId, todoId)}
          // On a phone Start leaves the screen as it is — the Jobs list stays
          // the Jobs list while several jobs are started in a row, and a job
          // opens when it's tapped. On a wide screen the list comes forward
          // and the new job opens beside it.
          onShowJobs={isMobile ? undefined : () => {
            useProjectStore.getState().selectProject(quickTaskProjectId);
            useTabStore.getState().selectTab(quickTaskProjectId, 'jobs');
          }}
          onSelectJob={isMobile ? undefined : (jobId) => {
            useProjectStore.getState().selectProject(quickTaskProjectId);
            useTabStore.getState().selectTab(quickTaskProjectId, 'jobs');
            useJobStore.getState().selectJob(jobId);
          }}
        />
      )}
      {/* What an ended or deleted job's action has to tell the user (a kept
          worktree, a failed request). Page-level because the menu or job view
          that confirmed it is gone by the time it answers. */}
      <JobNoticeHost />
      {/* Page-level New-Task modal (Ctrl+Shift+K). Mounted here, like
          QuickTaskModal, so it opens over the current tab instead of forcing a
          switch to the project's Todo tab. */}
      {createTaskRequest && (
        <CreateTodoModal
          channelId={createTaskRequest.channelId}
          initialDescription={createTaskRequest.initialDescription}
          isAdmin={isAdmin}
          onClose={() => useTodoStore.getState().clearCreateTask()}
        />
      )}
      {/* Page-level "View Task" modal, opened from a job's View Task link. Mounted
          here (like CreateTodoModal) so it opens over the current tab — the job
          stays behind it — instead of navigating away to the Todo tab. */}
      {viewTaskRequest && (
        <ViewTaskModal
          todoId={viewTaskRequest.todoId}
          isAdmin={isAdmin}
          onClose={() => useTodoStore.getState().clearViewTask()}
        />
      )}
      {/* A build asked for before this workspace existed (welcome-screen prompt
          → Stripe → machine boot). Renders nothing unless one is parked for
          THIS workspace; `tabRoutingReady` is the same connected + hydrated
          signal the routing layer waits on, which is exactly when creating a
          project and reading the existing ones both become safe. */}
      {serverId && (
        <PendingBuildLauncher serverId={serverId} ready={tabRoutingReady} />
      )}
    </Layout>
  );
}
