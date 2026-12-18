/**
 * Auto-heal Store
 *
 * Monitors the connection state for prolonged outages and reports
 * unreachability to BE, which then decides whether to act (wake/restart)
 * based on objective signals (provider machine state + machine-targeted
 * /health probe). Non-admin members cannot directly force a restart.
 *
 * UI states:
 *   idle              — connected, or not yet disconnected long enough to care
 *   taking_longer     — disconnected >15s; show inline "Try restarting" button
 *   checking          — asking BE what is wrong; nothing has been restarted
 *   healing           — BE is acting (waking or restarting); poll for outcome
 *   flapping          — BE returned flapping; refuses to restart again
 *   heal_failed       — attempt marked failed, or terminal server error
 *   workspace_missing — BE returned missing (Fly machine destroyed)
 *   machine_offline   — BYOD: the workspace runs on the user's own machine and
 *                       it stopped heartbeating. Nothing RunHQ can restart —
 *                       the person with the machine starts it, and the socket's
 *                       own reconnect brings the page back when they do.
 *   credit_suspended  — BE refused: the owner is past the credit grace period.
 *                       Terminal until the balance is funded — a Retry cannot
 *                       work, so the UI must say "fund it" (and since when:
 *                       `graceEndedAt`), not "unable to restart".
 *
 * The viewer's OWN network is the commonest reason the socket is down, and
 * none of the above describe it — an offline laptop used to be told "Still
 * reconnecting… Check workspace", then (when the report itself could not be
 * sent) "Unable to restart workspace", though nothing was ever restarted:
 *   offline             — the browser says it has no network
 *                         (`navigator.onLine === false`). Shown at once, and
 *                         BE is not asked (it cannot be reached). The
 *                         'online' event re-arms the normal timeline.
 *   cloud_unreachable   — the report never got an HTTP answer: this browser
 *                         cannot reach RunHQ either, so the fault is between
 *                         the viewer and the internet. Re-checks every 60s.
 *   connection_unstable — BE answered `no_op` (the workspace is up) but this
 *                         socket is still down: the viewer's path to the
 *                         workspace is slow or lossy. Re-checks every 60s, so
 *                         a workspace that dies later still gets healed.
 * `navigator.onLine === true` proves nothing (a captive portal or a dead
 * uplink still reads online), which is why the last two are decided by what
 * actually happened to a request, not by the flag.
 *
 * Outcome tracking: once BE returns an attemptId, the store polls
 * GET /api/servers/:id/heal-attempts/:attemptId every 3s. When the server
 * reports succeeded/failed the store transitions to idle/heal_failed
 * accordingly — without this the UI would be stuck on "healing" forever
 * if the workspace fails to come back. A 150s absolute watchdog remains
 * as a backstop in case polling itself fails.
 *
 * Auto-fire behavior: at 60s of continuous disconnection, the client reports
 * unreachability. BE decides the action — a member whose local network is
 * merely flaky cannot restart a shared workspace because BE's independent
 * /health probe will return no_op.
 */

import { create } from 'zustand';
import { useConnectionStore } from './connectionStore';
import { useNetworkBlockStore } from './networkBlockStore';

export type AutoHealUiState =
  | 'idle'
  | 'taking_longer'
  | 'checking'
  | 'healing'
  | 'flapping'
  | 'heal_failed'
  | 'workspace_missing'
  | 'machine_offline'
  | 'credit_suspended'
  /** BE refused: the owner has no paid plan. */
  | 'plan_required'
  | 'offline'
  | 'cloud_unreachable'
  | 'connection_unstable';

const TAKING_LONGER_AFTER_MS = 15_000;
const AUTO_TRIGGER_AFTER_MS = 60_000;
const POLL_INTERVAL_MS = 3_000;
const HEALING_ABSOLUTE_TIMEOUT_MS = 150_000; // 120s server poller + 30s buffer

interface AutoHealStoreState {
  state: AutoHealUiState;
  attemptId: string | null;
  /** Either 'wake' or 'restart' once BE commits to an action. */
  action: 'wake' | 'restart' | null;
  /** `credit_suspended` only: when the owner's grace period ended (ISO 8601). */
  graceEndedAt: string | null;

  handleDisconnect: (serverId: string) => void;
  handleReconnect: () => void;
  /** The browser's network went offline or came back (`online`/`offline` events). */
  handleNetworkChange: () => void;
  /**
   * User clicked "Check workspace" (or the 60s auto-trigger fired). `quiet`
   * is the background re-check of a state already on screen: it keeps that
   * state up while BE is asked instead of flashing "checking".
   */
  triggerReport: (serverId: string, opts?: { quiet?: boolean }) => Promise<void>;
  reset: () => void;
}

let takingLongerTimer: ReturnType<typeof setTimeout> | null = null;
let autoTriggerTimer: ReturnType<typeof setTimeout> | null = null;
let absoluteWatchdog: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
/** The workspace whose socket is down, between a disconnect and its reconnect. */
let disconnectedServerId: string | null = null;

/**
 * True only when the browser KNOWS it has no network. Capability-guarded: React
 * Native has no `navigator.onLine` (undefined ⇒ not known to be offline).
 */
function browserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

const TERMINAL_STATES: ReadonlySet<AutoHealUiState> = new Set([
  'flapping', 'workspace_missing', 'credit_suspended', 'plan_required', 'machine_offline',
]);

function clearTimers() {
  if (takingLongerTimer) { clearTimeout(takingLongerTimer); takingLongerTimer = null; }
  if (autoTriggerTimer) { clearTimeout(autoTriggerTimer); autoTriggerTimer = null; }
  if (absoluteWatchdog) { clearTimeout(absoluteWatchdog); absoluteWatchdog = null; }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

export const useAutoHealStore = create<AutoHealStoreState>((set, get) => ({
  state: 'idle',
  attemptId: null,
  action: null,
  graceEndedAt: null,

  handleDisconnect: (serverId: string) => {
    clearTimers();
    disconnectedServerId = serverId;
    // Refused over this device's IP address: the workspace is up and said so.
    // Nothing to heal, and the blocked screen already explains it.
    if (useNetworkBlockStore.getState().block) {
      set({ state: 'idle', attemptId: null, action: null });
      return;
    }
    const cur = get().state;
    // Terminal states: re-arming the 60s auto-fire would only re-ask a BE
    // that has already said no (and, for a credit refusal, keep hammering it
    // every minute until the owner pays).
    if (TERMINAL_STATES.has(cur)) return;

    if (browserOffline()) {
      set({ state: 'offline', attemptId: null, action: null });
      return;
    }

    takingLongerTimer = setTimeout(() => {
      if (get().state === 'idle') {
        set({ state: 'taking_longer' });
      }
    }, TAKING_LONGER_AFTER_MS);

    autoTriggerTimer = setTimeout(() => {
      const s = get().state;
      if (s === 'idle' || s === 'taking_longer') {
        void get().triggerReport(serverId);
      }
    }, AUTO_TRIGGER_AFTER_MS);
  },

  handleReconnect: () => {
    clearTimers();
    disconnectedServerId = null;
    set({ state: 'idle', attemptId: null, action: null, graceEndedAt: null });
  },

  handleNetworkChange: () => {
    const serverId = disconnectedServerId;
    // Connected: the socket is fine whatever the flag says — nothing to show.
    if (!serverId) return;
    if (browserOffline()) {
      // Whatever we were showing (or asking BE) was about a workspace we can
      // no longer see; the only true thing to say now is "you're offline".
      clearTimers();
      set({ state: 'offline', attemptId: null, action: null });
      return;
    }
    if (get().state !== 'offline') return;
    // Back online. The socket fast-tracks its own reconnect on this event;
    // if it still can't get through, the normal 15s/60s timeline takes over.
    set({ state: 'idle' });
    get().handleDisconnect(serverId);
  },

  triggerReport: async (serverId: string, opts?: { quiet?: boolean }) => {
    clearTimers();
    if (browserOffline()) {
      // BE cannot be reached from here — asking would only fail.
      set({ state: 'offline', attemptId: null, action: null });
      return;
    }
    if (!opts?.quiet) set({ state: 'checking', attemptId: null, action: null });
    try {
      const api = (window as any).server?.cloud;
      if (!api?.reportUnreachable) {
        set({ state: 'heal_failed' });
        return;
      }
      const res = await api.reportUnreachable(serverId);

      // BE says workspace is actually up. If the socket is back too, all is
      // well; if it is not, the fault is this viewer's path to the workspace.
      if (res.action === 'no_op') {
        if (useConnectionStore.getState().connected) {
          set({ state: 'idle', attemptId: null, action: null });
        } else {
          set({ state: 'connection_unstable', attemptId: null, action: null });
          armRecheck(serverId);
        }
        return;
      }

      // The report got no HTTP answer: this browser cannot reach RunHQ.
      if (res.action === 'unreachable') {
        if (browserOffline()) {
          set({ state: 'offline', attemptId: null, action: null });
        } else {
          set({ state: 'cloud_unreachable', attemptId: null, action: null });
          armRecheck(serverId);
        }
        return;
      }

      // BE committed to an action; start polling for terminal state.
      if (res.action === 'wake' || res.action === 'restart' || res.action === 'join_existing') {
        if (!res.attemptId) {
          // Defensive: action said something happened but we have no id to poll.
          set({ state: 'heal_failed' });
          return;
        }
        // Translate join_existing into the committed action from the caller's
        // perspective — we don't know if the original was wake or restart, so
        // show the generic restart-style UI ("Restarting workspace…").
        const uiAction: 'wake' | 'restart' = res.action === 'wake' ? 'wake' : 'restart';
        set({ state: 'healing', attemptId: res.attemptId, action: uiAction });
        armPolling(serverId, res.attemptId);
        return;
      }

      if (res.action === 'flapping') {
        set({ state: 'flapping', attemptId: null, action: null });
        return;
      }
      if (res.action === 'machine_offline') {
        set({ state: 'machine_offline', attemptId: null, action: null });
        return;
      }
      if (res.action === 'missing') {
        set({ state: 'workspace_missing', attemptId: null, action: null });
        return;
      }
      if (res.action === 'plan_required') {
        set({ state: 'plan_required', attemptId: null, action: null });
        return;
      }
      if (res.action === 'credit_suspended') {
        // Not a failure to heal — a refusal to. Carry the reason (and since
        // when) so the banner can send the owner to billing.
        set({ state: 'credit_suspended', attemptId: null, action: null, graceEndedAt: res.graceEndedAt ?? null });
        return;
      }
      // forbidden / provider_unavailable / unauthenticated / error
      set({ state: 'heal_failed', attemptId: null, action: null });
    } catch {
      set({ state: 'heal_failed', attemptId: null, action: null });
    }
  },

  reset: () => {
    clearTimers();
    disconnectedServerId = null;
    set({ state: 'idle', attemptId: null, action: null, graceEndedAt: null });
  },
}));

/**
 * While a "your network" verdict is on screen and the socket is still down,
 * ask BE again every 60s — quietly, so the banner does not flicker — so a
 * workspace that dies meanwhile is still woken/restarted.
 */
function armRecheck(serverId: string) {
  const shown = useAutoHealStore.getState().state;
  autoTriggerTimer = setTimeout(() => {
    if (useAutoHealStore.getState().state === shown) {
      void useAutoHealStore.getState().triggerReport(serverId, { quiet: true });
    }
  }, AUTO_TRIGGER_AFTER_MS);
}

function armPolling(serverId: string, attemptId: string) {
  if (pollTimer) clearInterval(pollTimer);
  if (absoluteWatchdog) clearTimeout(absoluteWatchdog);

  pollTimer = setInterval(async () => {
    const api = (window as any).server?.cloud;
    if (!api?.getHealAttemptStatus) return;
    try {
      const res = await api.getHealAttemptStatus(serverId, attemptId);
      if (res.status === 'succeeded') {
        // Workspace should be healthy shortly; clear state and let the WS
        // reconnect naturally. If it doesn't, the disconnect handler re-arms.
        clearTimers();
        useAutoHealStore.setState({ state: 'idle', attemptId: null, action: null });
      } else if (res.status === 'failed') {
        clearTimers();
        useAutoHealStore.setState({ state: 'heal_failed', attemptId: null, action: null });
      }
      // status === 'in_progress' → keep polling
    } catch {
      // Transient network error on the poll itself; keep trying. The absolute
      // watchdog will catch persistent failure.
    }
  }, POLL_INTERVAL_MS);

  absoluteWatchdog = setTimeout(() => {
    if (useAutoHealStore.getState().state === 'healing') {
      clearTimers();
      useAutoHealStore.setState({ state: 'heal_failed', attemptId: null, action: null });
    }
  }, HEALING_ABSOLUTE_TIMEOUT_MS);
}

// ---------------------------------------------------------------------------
// Subscription to connectionStore — translate connection events into
// auto-heal state transitions.
// ---------------------------------------------------------------------------

let installed = false;

export function installAutoHealSubscription(): void {
  if (installed) return;
  installed = true;

  // Capability-guarded like the socket's own 'online' listener: React Native
  // aliases `window` to `globalThis` without addEventListener.
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onNetworkChange = () => useAutoHealStore.getState().handleNetworkChange();
    window.addEventListener('online', onNetworkChange);
    window.addEventListener('offline', onNetworkChange);
  }

  let lastConnected = useConnectionStore.getState().connected;
  let lastServerId = useConnectionStore.getState().serverId;

  // A network block stops the outage timeline (see handleDisconnect); when it
  // lifts with the socket still down, the timeline starts over from there.
  let wasBlocked = !!useNetworkBlockStore.getState().block;
  useNetworkBlockStore.subscribe(({ block }) => {
    const blocked = !!block;
    if (blocked === wasBlocked) return;
    wasBlocked = blocked;
    if (blocked) {
      if (disconnectedServerId) useAutoHealStore.getState().handleDisconnect(disconnectedServerId);
      return;
    }
    const { connected, serverId } = useConnectionStore.getState();
    if (!connected && serverId) useAutoHealStore.getState().handleDisconnect(serverId);
  });

  useConnectionStore.subscribe((cur) => {
    const nowConnected = cur.connected;
    const serverId = cur.serverId;

    if (serverId !== lastServerId) {
      useAutoHealStore.getState().reset();
      lastServerId = serverId;
      lastConnected = nowConnected;
      return;
    }

    if (!lastConnected && nowConnected) {
      useAutoHealStore.getState().handleReconnect();
    } else if (lastConnected && !nowConnected) {
      if (serverId) useAutoHealStore.getState().handleDisconnect(serverId);
    }
    lastConnected = nowConnected;
  });
}
