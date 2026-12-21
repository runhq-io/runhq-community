/**
 * useAccountLogin — the headless state machine behind every coder sign-in
 * panel: the web Formatted view's (Claude and Codex), the chat dock's agent
 * picker, and the native mobile chat's.
 *
 * What the panels have in common is exactly the part worth writing once:
 *
 *   - the status is the CLI's own answer, asked on mount and re-asked while
 *     a flow is progressing server-side (Claude verifying a pasted code;
 *     Codex waiting for its device code to be approved on OpenAI's page);
 *   - "signed in" / "signed out" is read from the status that comes back,
 *     never from the fact that a request returned;
 *   - signing out is a question first, because the credential is one file for
 *     the whole workspace — every chat, terminal and agent in it;
 *   - which situation the panel is in (`signInReason`): never signed in,
 *     refused, switching accounts, or a confined job with no chat at all.
 *
 * What differs per coder — the calls, the account types, which phases mean
 * "keep asking" — is an adapter (`claudeLoginAdapter`, `codexLoginAdapter`).
 * What differs per platform is only the rendering.
 *
 * The SCOPE says whose routes answer: a coder chat's channel
 * (`/api/agents/<channel>/<coder>/…`, refused for a confined job), or the
 * server (`/api/coders/<coder>/…`, for the server's coder agents, which run
 * on the same workspace login).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { serverBridge } from '../api/bridge';
import type { CoderLoginResult } from '../api/serverApi';
import { signInReason, loginMethodFor, type ClaudeAuthStatus, type ClaudeLoginMethod, type ClaudeLoginPhase, type ClaudeSignInReason } from './login';
import { useConnectionStore } from '../stores/connectionStore';
import { useServerStatusStore } from '../stores/serverStatusStore';
import { maySignInCoders, OWNER_SIGN_IN_ONLY_CODE } from '../platform/purchases';
import { codexLoginMethodFor, type CodexAuthStatus, type CodexLoginMethod, type CodexLoginPhase } from './codexLogin';

/** Why the panel is up: the coder could not authenticate, or the user asked (`/login`, `/logout`). */
export type AccountPanelIntent = 'auth' | 'switch' | 'signout';

/** Whose sign-in routes answer: a coder chat's channel, or the server (its coder agents). */
export type CoderLoginScope = { channelId: string } | 'server';

function scopeKey(scope: CoderLoginScope): string {
  return scope === 'server' ? 'server' : `channel:${scope.channelId}`;
}

/** One coder's sign-in calls, bound to a scope. */
export interface CoderLoginAdapter<Status, Phase, Method> {
  status(): Promise<CoderLoginResult<Status, Phase>>;
  /** `secret` is what the account type needs up front — Codex's API key. */
  start(method: Method, secret?: string): Promise<CoderLoginResult<Status, Phase>>;
  /** Paste back what the sign-in page showed — Claude's flow only. */
  submitCode?(code: string): Promise<CoderLoginResult<Status, Phase>>;
  cancel(): Promise<CoderLoginResult<Status, Phase>>;
  logout(): Promise<CoderLoginResult<Status, Phase>>;
  /** Phases in which the flow moves on its own, server-side — the panel keeps asking. */
  isWaiting(phase: Phase): boolean;
  /** Which account type re-creates the one the workspace is on. */
  defaultMethod(status: Status | null): Method;
}

const NOT_WIRED: CoderLoginResult<never, never> = { success: false, error: 'Not connected' };

/**
 * Claude's calls for a scope. The bridge is read at call time: the host app
 * installs it after boot, and tests swap it between cases.
 */
export function claudeLoginAdapter(scope: CoderLoginScope): CoderLoginAdapter<ClaudeAuthStatus, ClaudeLoginPhase, ClaudeLoginMethod> {
  const channel = scope === 'server' ? null : scope.channelId;
  const server = () => serverBridge()?.coderAccounts?.claude;
  const chat = () => serverBridge()?.claudeCode;
  return {
    status: async () => (channel ? await chat()?.loginStatus(channel) : await server()?.status()) ?? NOT_WIRED,
    start: async (method) => (channel ? await chat()?.loginStart(channel, method) : await server()?.start(method)) ?? NOT_WIRED,
    submitCode: async (code) => (channel ? await chat()?.loginCode(channel, code) : await server()?.submitCode(code)) ?? NOT_WIRED,
    cancel: async () => (channel ? await chat()?.loginCancel(channel) : await server()?.cancel()) ?? NOT_WIRED,
    logout: async () => (channel ? await chat()?.logout(channel) : await server()?.logout()) ?? NOT_WIRED,
    isWaiting: (phase) => phase.phase === 'starting' || phase.phase === 'verifying',
    defaultMethod: loginMethodFor,
  };
}

/** Codex's calls for a scope. */
export function codexLoginAdapter(scope: CoderLoginScope): CoderLoginAdapter<CodexAuthStatus, CodexLoginPhase, CodexLoginMethod> {
  const channel = scope === 'server' ? null : scope.channelId;
  const server = () => serverBridge()?.coderAccounts?.codex;
  const chat = () => serverBridge()?.claudeCode?.codexLogin;
  return {
    status: async () => (channel ? await chat()?.status(channel) : await server()?.status()) ?? NOT_WIRED,
    // A key goes only with the account type that takes one: the ChatGPT flow
    // is called with no secret argument at all.
    start: async (method, secret) => {
      const args = secret === undefined ? [] as const : [secret] as const;
      return (channel ? await chat()?.start(channel, method, ...args) : await server()?.start(method, ...args)) ?? NOT_WIRED;
    },
    cancel: async () => (channel ? await chat()?.cancel(channel) : await server()?.cancel()) ?? NOT_WIRED,
    logout: async () => (channel ? await chat()?.logout(channel) : await server()?.logout()) ?? NOT_WIRED,
    isWaiting: (phase) => phase.phase === 'starting' || phase.phase === 'awaiting-approval',
    defaultMethod: codexLoginMethodFor,
  };
}

/** A flow that has ended — what it ended in, not a flow this panel can still follow. */
function isOutcome(phase: { phase: string }): boolean {
  return phase.phase === 'done' || phase.phase === 'failed';
}

/** A flow under way: started, waiting on the user, or finishing server-side. */
function isInFlight(phase: { phase: string }): boolean {
  return phase.phase !== 'idle' && !isOutcome(phase);
}

/** How often a panel re-asks while the CLI finishes a flow on its own schedule. */
export const ACCOUNT_LOGIN_POLL_MS = 2_000;

export interface AccountLogin<Status, Phase, Method> {
  /** The first status answer has arrived (or failed). */
  checked: boolean;
  /** A confined job's channel: there is no chat, and no sign-in for it. */
  unavailable: boolean;
  status: Status | null;
  login: Phase;
  /** A start, code or key is on its way. */
  busy: boolean;
  /** Why the last request did not do what was asked — never a duplicate of the flow's own `failed` error. */
  error: string | null;
  /** What the panel is doing now: seeded from the intent, moved by "Sign out instead". */
  mode: AccountPanelIntent;
  setMode(mode: AccountPanelIntent): void;
  signOutPhase: 'idle' | 'busy' | 'done';
  /** The account type chosen, defaulting to the one the workspace is on. */
  method: Method;
  chooseMethod(method: Method): void;
  start(secret?: string): Promise<void>;
  /** Resolves true when the code went through (the input can be cleared). */
  submitCode(code: string): Promise<boolean>;
  cancel(): Promise<void>;
  /**
   * Drop the code that is waiting and get a fresh one. A start while a code
   * waits hands back that same code, and a code issued before the account
   * allowed device sign-in stays refused after it does — OpenAI's page then
   * says to run the sign-in "again", which only a new code satisfies.
   */
  newCode(): Promise<void>;
  signOut(): Promise<void>;
  /** Ask again who is signed in. */
  refresh(): Promise<void>;
  reason: ClaudeSignInReason;
  /** Asking "sign the workspace out?" — signed in, and the user asked to sign out. */
  confirming: boolean;
  /** The user asked to sign out of a workspace that had no account. */
  nothingToSignOutOf: boolean;
  signedOut: boolean;
  /**
   * Only the workspace's owner may sign its coders in or out here
   * (`serverAi.coderSignInOwnerOnly`, RunHQ Free), and this viewer is not the
   * owner — or the server refused a change with 403 `owner_sign_in_only`.
   * The panel shows that instead of its sign-in controls.
   */
  ownerOnly: boolean;
}

export function useAccountLogin<Status extends { loggedIn: boolean }, Phase extends { phase: string }, Method>(
  makeAdapter: (scope: CoderLoginScope) => CoderLoginAdapter<Status, Phase, Method>,
  scope: CoderLoginScope,
  intent: AccountPanelIntent = 'auth',
): AccountLogin<Status, Phase, Method> {
  const key = scopeKey(scope);
  // Keyed on the scope's identity, not the object: callers pass a fresh
  // `{ channelId }` every render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const adapter = useMemo(() => makeAdapter(scope), [makeAdapter, key]);
  const [status, setStatus] = useState<Status | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [login, setLogin] = useState<Phase>({ phase: 'idle' } as Phase);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [chosen, setChosen] = useState<Method | null>(null);
  const [mode, setMode] = useState<AccountPanelIntent>(intent);
  const [signOutPhase, setSignOutPhase] = useState<'idle' | 'busy' | 'done'>('idle');
  const [refusedOwnerOnly, setRefusedOwnerOnly] = useState(false);
  const serverAi = useServerStatusStore((s) => s.serverAi);
  const isOwner = useConnectionStore((s) => s.isOwner);
  const ownerOnly = refusedOwnerOnly || !maySignInCoders(serverAi, isOwner);

  useEffect(() => {
    setMode(intent);
  }, [intent]);

  const refresh = useCallback(async () => {
    const res = await adapter.status();
    if (!res.success) {
      if (res.code === 'CLAUDE_CHAT_UNAVAILABLE') setUnavailable(true);
      else setError(res.error ?? 'Could not check the sign-in');
    } else {
      if (res.status) setStatus(res.status);
      const next = res.login;
      // The server keeps a flow's outcome (`done`, `failed`) until the next
      // flow starts — for as long as it runs. An outcome is this panel's only
      // if it watched that flow under way; read cold, it is an earlier
      // sign-in's, and showing it ("Signed in as …", Continue) answers a
      // `/login` asked to switch accounts with the account it wants to leave.
      if (next) setLogin((prev) => (isOutcome(next) && !isInFlight(prev) ? prev : next));
    }
    setChecked(true);
  }, [adapter]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const waiting = adapter.isWaiting(login);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void refresh(), ACCOUNT_LOGIN_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, refresh]);

  const method = chosen ?? adapter.defaultMethod(status);

  /** Take in what a flow request answered; an error the flow already shows is not repeated. */
  const absorb = useCallback((res: CoderLoginResult<Status, Phase>, fallback: string) => {
    if (res.login) setLogin(res.login);
    const done = res.login as { phase: string; status?: Status } | undefined;
    if (done?.phase === 'done' && done.status) setStatus(done.status);
    if (res.success) return;
    if (res.code === OWNER_SIGN_IN_ONLY_CODE) {
      setRefusedOwnerOnly(true);
      setError(null);
      return;
    }
    const shown = (res.login as { phase: string; error?: string } | undefined)?.phase === 'failed' ? (res.login as unknown as { error: string }).error : null;
    setError(res.error && res.error !== shown ? res.error : shown ? null : fallback);
  }, []);

  const start = useCallback(async (secret?: string) => {
    setBusy(true);
    setError(null);
    try {
      absorb(await adapter.start(method, secret), 'Could not start the sign-in');
    } finally {
      setBusy(false);
    }
  }, [adapter, method, absorb]);

  const submitCode = useCallback(async (code: string) => {
    const trimmed = code.trim();
    if (!trimmed || !adapter.submitCode) return false;
    setBusy(true);
    setError(null);
    try {
      const res = await adapter.submitCode(trimmed);
      absorb(res, 'Could not send the code');
      return res.success;
    } finally {
      setBusy(false);
    }
  }, [adapter, absorb]);

  const cancel = useCallback(async () => {
    const res = await adapter.cancel();
    if (res.login) setLogin(res.login);
  }, [adapter]);

  const newCode = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const dropped = await adapter.cancel();
      if (dropped.login) setLogin(dropped.login);
      absorb(await adapter.start(method), 'Could not start the sign-in');
    } finally {
      setBusy(false);
    }
  }, [adapter, method, absorb]);

  const signOut = useCallback(async () => {
    setSignOutPhase('busy');
    setError(null);
    const res = await adapter.logout();
    if (res.status) setStatus(res.status);
    if (res.login) setLogin(res.login);
    if (!res.success) {
      if (res.code === OWNER_SIGN_IN_ONLY_CODE) setRefusedOwnerOnly(true);
      else setError(res.error ?? 'Could not sign out');
      setSignOutPhase('idle');
      return;
    }
    setSignOutPhase('done');
  }, [adapter]);

  const signedOut = signOutPhase === 'done';
  return {
    checked,
    unavailable,
    status,
    login,
    busy,
    error,
    mode,
    setMode,
    signOutPhase,
    method,
    chooseMethod: setChosen,
    start,
    submitCode,
    cancel,
    newCode,
    signOut,
    refresh,
    reason: signInReason(status, unavailable, mode === 'switch'),
    confirming: mode === 'signout' && !signedOut && checked && !unavailable && !!status?.loggedIn,
    nothingToSignOutOf: mode === 'signout' && signOutPhase === 'idle' && checked && !unavailable && !status?.loggedIn,
    signedOut,
    ownerOnly,
  };
}

/** The Claude sign-in panel's state, for a scope. */
export function useClaudeLogin(scope: CoderLoginScope, intent?: AccountPanelIntent) {
  return useAccountLogin(claudeLoginAdapter, scope, intent);
}

/** The Codex sign-in panel's state, for a scope. */
export function useCodexLogin(scope: CoderLoginScope, intent?: AccountPanelIntent) {
  return useAccountLogin(codexLoginAdapter, scope, intent);
}
