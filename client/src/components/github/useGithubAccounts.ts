import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchConnectUrl, fetchGithubConnection, fetchInstallUrl, fetchInstallations, fetchMyInstallations,
  fetchUserInstallations, disconnectGithub, githubServerKey,
  type GithubInstallation,
} from '../../api/githubApi';
import { loadLastInstallationId, saveLastInstallationId } from '../../lib/githubAccountMemory';
import { clearInstallOutcome, readInstallOutcome } from '../../lib/githubInstallOutcome';

export interface UseGithubAccountsOptions {
  /**
   * The caller can only act with the user's OWN GitHub token (e.g. creating a
   * repository — an installation token cannot create one in a personal account
   * at all). In the legacy install-based flow (`perUser === false`) it has
   * nothing to offer, so no accounts are loaded and no install flow is started.
   */
  perUserOnly?: boolean;
}

export interface GithubAccountsState {
  /**
   * Per-user GitHub. `null` = still detecting;
   * `true` = the workspace uses per-user OAuth (each member connects their own
   * GitHub and browses only what they can access); `false` = the legacy
   * install-based flow.
   */
  perUser: boolean | null;
  /** Per-user mode: this user has authorized their GitHub. */
  connected: boolean;
  /** Couldn't determine the mode (transient error) — retry via `detectConnection`. */
  detectError: boolean;
  /** Accounts available to this user; `null` until loaded. */
  accounts: GithubInstallation[] | null;
  /** Selected installation id, if any. */
  installId: number | null;
  selectedAccount: GithubInstallation | null;
  /** An install/connect popup is open and being polled. */
  installing: boolean;
  /** The popup ran its course without a new account appearing. */
  installIncomplete: boolean;
  /** GitHub said the install is waiting on an org owner's approval. */
  installPending: boolean;
  /** A grant-permission popup is open and being polled (see `openGrant`). */
  granting: boolean;
  /** The grant popup ran its course without the permission appearing. */
  grantIncomplete: boolean;
  disconnecting: boolean;
  detectConnection: () => Promise<void>;
  selectAccount: (id: number | null, opts?: { remember?: boolean }) => void;
  openConnect: () => Promise<void>;
  openInstall: () => Promise<void>;
  /**
   * Open an installation's settings on GitHub in a popup — where the user
   * approves a permission the App requested (e.g. Administration, needed to
   * create repositories) — and poll until that installation reports
   * `predicate`, refreshing the account list live so the caller's UI simply
   * becomes actionable. Per-user only (that's where permissions are listed).
   */
  openGrant: (installationId: number, predicate: (account: GithubInstallation) => boolean) => void;
  openDisconnect: () => Promise<void>;
}

/**
 * GitHub account resolution shared by everything that needs "which GitHub
 * account is the user acting in": mode detection (per-user vs legacy), the
 * merged account list, remembering the last-used account per server (so it
 * never resets to "Select an account…" on revisit, auto-selecting when only one
 * exists), and the connect / install popup-and-poll dance. What happens with
 * the selected account (listing its repos, creating one in it) is the caller's.
 */
export function useGithubAccounts(options: UseGithubAccountsOptions = {}): GithubAccountsState {
  const { perUserOnly = false } = options;
  const [accounts, setAccounts] = useState<GithubInstallation[] | null>(null);
  const [installId, setInstallId] = useState<number | null>(null);
  const [installing, setInstalling] = useState(false);
  // Set when an install popup ran its course without a new account appearing —
  // the silent alternative left users staring at a button wondering what happened.
  const [installIncomplete, setInstallIncomplete] = useState(false);
  // Set when GitHub told us the install is waiting on an org owner's approval.
  // Distinct from `installIncomplete`: no account will EVER appear for this one,
  // and calling it a failure sends the user off retrying a flow that worked.
  const [installPending, setInstallPending] = useState(false);
  const [granting, setGranting] = useState(false);
  const [grantIncomplete, setGrantIncomplete] = useState(false);
  const pollRef = useRef<number | null>(null);
  const [perUser, setPerUser] = useState<boolean | null>(null);
  const [connected, setConnected] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  // Set when we couldn't determine the mode (transient error). We do NOT assume
  // legacy on error — that would browse via installation-token semantics instead
  // of the user's own GitHub access — so we show a retry instead (finding 2).
  const [detectError, setDetectError] = useState(false);

  const selectAccount = useCallback((id: number | null, opts?: { remember?: boolean }) => {
    setInstallId(id);
    setInstallIncomplete(false);
    if (id == null) return;
    if (opts?.remember !== false) saveLastInstallationId(githubServerKey(), id);
  }, []);

  // Offer every account available to this user: those already in this workspace
  // PLUS those they connected elsewhere (so a second workspace needs no GitHub
  // round-trip). De-dup by installationId. Returns the merged list so callers
  // (e.g. the install poller) can inspect it, not just the rendered state.
  const loadAccounts = useCallback(async (): Promise<GithubInstallation[]> => {
    if (perUser) {
      // Only the installations THIS user can access on GitHub (their token).
      const mine = await fetchMyInstallations();
      setAccounts(mine);
      return mine;
    }
    const [here, mineElsewhere] = await Promise.all([fetchInstallations(), fetchUserInstallations()]);
    const byId = new Map<number, GithubInstallation>();
    for (const a of [...here, ...mineElsewhere]) byId.set(a.installationId, a);
    const merged = [...byId.values()];
    setAccounts(merged);
    return merged;
  }, [perUser]);

  // Detect per-user mode + connection status. When per-user OAuth is OFF the BE
  // returns a successful {enabled:false} (→ legacy flow); a THROWN error means we
  // genuinely couldn't tell, so we fail closed (retry) rather than defaulting to
  // legacy installation-token browsing (finding 2). `fetchGithubConnection`
  // never resolves null: with no workspace connection at all (githubCall's
  // short-circuit) it resolves {enabled:false}, i.e. the legacy flow.
  const detectConnection = useCallback(async () => {
    setDetectError(false);
    try {
      const s = await fetchGithubConnection();
      setPerUser(s.enabled);
      setConnected(s.connected);
    } catch {
      setDetectError(true);
    }
  }, []);

  useEffect(() => { void detectConnection(); }, [detectConnection]);

  // Load accounts once the mode is known — and, in per-user mode, once the user
  // has connected. Account memory: pre-select the remembered installation if it
  // still exists, else auto-select when there's exactly one.
  useEffect(() => {
    if (perUser === null) return;              // still detecting mode
    if (perUser && !connected) return;         // needs a connection first (Connect button shown)
    if (!perUser && perUserOnly) return;       // legacy flow: nothing this caller can do
    let cancelled = false;
    void loadAccounts().then((merged) => {
      if (cancelled) return;
      const remembered = loadLastInstallationId(githubServerKey());
      const preselect = merged.find((a) => a.installationId === remembered)
        ?? (merged.length === 1 ? merged[0] : undefined);
      if (preselect) selectAccount(preselect.installationId);
    });
    return () => { cancelled = true; };
  }, [perUser, connected, perUserOnly, loadAccounts, selectAccount]);

  const stopPolling = useCallback(() => {
    if (pollRef.current != null) { window.clearInterval(pollRef.current); pollRef.current = null; }
    setInstalling(false);
    setGranting(false);
  }, []);
  // Stop any in-flight poll on unmount.
  useEffect(() => () => { if (pollRef.current != null) window.clearInterval(pollRef.current); }, []);

  /**
   * The popup-and-poll dance every GitHub-side step shares. We can't use a
   * postMessage callback to learn when a popup finishes: it navigates through
   * github.com, whose COOP:same-origin severs window.opener. So we poll the
   * server every 1.5s. `tick` returns true once the step has landed. A popup
   * close only starts a short grace window (the user can close it before
   * GitHub's round-trip lands server-side); polling fully stops after the grace
   * window or a safety cap, and `onGiveUp` says so explicitly.
   */
  const startPopupPoll = useCallback((popup: Window | null, tick: () => Promise<boolean | 'stop'>, onGiveUp: () => void) => {
    stopPolling();
    const deadline = Date.now() + 5 * 60_000;
    const CLOSE_GRACE_MS = 6_000;
    let closeGraceDeadline: number | null = null;
    let inFlight = false;
    pollRef.current = window.setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const closed = !popup || popup.closed;
        if (closed && closeGraceDeadline == null) closeGraceDeadline = Date.now() + CLOSE_GRACE_MS;
        const result = await tick();
        if (result === 'stop') { stopPolling(); return; }
        if (result) { stopPolling(); return; }
        if ((closeGraceDeadline != null && Date.now() > closeGraceDeadline) || Date.now() > deadline) {
          stopPolling();
          onGiveUp();
        }
      } finally {
        inFlight = false;
      }
    }, 1500) as unknown as number;
  }, [stopPolling]);

  // Per-user connect: authorize the current user's GitHub in a popup, then poll
  // the connection status until it flips to connected — at which point the
  // accounts effect loads their installations.
  const openConnect = useCallback(async () => {
    const url = await fetchConnectUrl(window.location.pathname + window.location.search);
    if (!url) return;
    const popup = window.open(url, 'runhq-github-connect', 'popup,width=980,height=720');
    setInstallIncomplete(false);
    startPopupPoll(popup, async () => {
      const status = await fetchGithubConnection();
      if (status.connected) { setConnected(true); return true; }
      return false;
    }, () => setInstallIncomplete(true));
    // After startPopupPoll: it resets the busy flags of any previous poll.
    setInstalling(true);
  }, [startPopupPoll]);

  // Disconnect the user's GitHub identity, then reset to the pre-connect state so
  // the "Connect GitHub" prompt reappears (they can re-authorize a fresh token).
  const openDisconnect = useCallback(async () => {
    setDisconnecting(true);
    try {
      await disconnectGithub();
      setAccounts(null);
      setInstallId(null);
      setConnected(false);
    } catch {
      // Leave the UI as-is on failure; the user can retry.
    } finally {
      setDisconnecting(false);
    }
  }, []);

  // Install/configure runs in a GitHub popup; poll the server — the App's Setup
  // URL records the installation server-side as soon as GitHub calls it — until
  // a NEW account appears, then surface it live.
  const openInstall = useCallback(async () => {
    const url = await fetchInstallUrl();
    if (!url) return;
    const before = new Set((accounts ?? []).map((a) => a.installationId));
    const startedAt = Date.now();
    clearInstallOutcome(); // never read an earlier attempt's result as this one's
    const popup = window.open(url, 'runhq-github-install', 'popup,width=980,height=720');
    setInstallIncomplete(false);
    setInstallPending(false);
    startPopupPoll(popup, async () => {
      // The popup's landing page publishes what actually happened. An install
      // the user has no rights to make becomes a REQUEST to the org's owners:
      // it succeeded, but no account will ever show up here, so waiting for one
      // and then declaring failure is simply wrong. Take GitHub's word for it.
      const reported = readInstallOutcome(startedAt);
      if (reported === 'pending' || reported === 'error') {
        clearInstallOutcome();
        if (reported === 'pending') setInstallPending(true);
        else setInstallIncomplete(true);
        return 'stop';
      }
      const next = await loadAccounts();
      const fresh = next.find((a) => !before.has(a.installationId));
      if (!fresh) return false;
      // Jump straight into the account the user just connected.
      selectAccount(fresh.installationId);
      return true;
    }, () => setInstallIncomplete(true));
    setInstalling(true); // after startPopupPoll, which resets the busy flags
  }, [accounts, loadAccounts, selectAccount, startPopupPoll]);

  // Approving a permission the App requested happens on the installation's
  // settings page on GitHub. Poll the user's installations (per-user lists their
  // permissions live) until this one satisfies `predicate`.
  const openGrant = useCallback((installationId: number, predicate: (account: GithubInstallation) => boolean) => {
    const popup = window.open(
      `https://github.com/settings/installations/${installationId}`,
      'runhq-github-grant',
      'popup,width=980,height=720',
    );
    setGrantIncomplete(false);
    startPopupPoll(popup, async () => {
      const next = await loadAccounts();
      const target = next.find((a) => a.installationId === installationId);
      return !!target && predicate(target);
    }, () => setGrantIncomplete(true));
    setGranting(true); // after startPopupPoll, which resets the busy flags
  }, [loadAccounts, startPopupPoll]);

  const selectedAccount = accounts?.find((a) => a.installationId === installId) ?? null;

  return {
    perUser,
    connected,
    detectError,
    accounts,
    installId,
    selectedAccount,
    installing,
    installIncomplete,
    installPending,
    granting,
    grantIncomplete,
    disconnecting,
    detectConnection,
    selectAccount,
    openConnect,
    openInstall,
    openGrant,
    openDisconnect,
  };
}
