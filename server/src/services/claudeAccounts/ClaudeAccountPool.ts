/**
 * ClaudeAccountPool — several Claude plan accounts, one live at a time, the
 * live one swapped for another as its usage limits run out.
 *
 * ## The live slot
 *
 * The workspace has one Claude sign-in: the CLI's credential file in its HOME
 * (`~/.claude/.credentials.json`). Every coder chat, coder terminal and coder
 * agent reads it, and Claude Code re-reads it whenever its mtime moves — so
 * replacing that file (by rename, the CLI's own way) moves every running
 * session to the new account at its next request, with no restart. Confined
 * coders get the change through their mirrored copies (coderHome.ts).
 *
 * ## The vault
 *
 * Every account the pool knows is a directory in the vault holding a complete
 * Claude config dir (ClaudeAccountVault). The CLI signs in there, refreshes
 * the token there and signs out there, run with `CLAUDE_CONFIG_DIR` pointing
 * at it. RunHQ never refreshes a token itself: refresh tokens rotate, and a
 * second writer of one credential is how a sign-in gets lost.
 *
 * The vault copy of the LIVE account is a mirror of the live slot, refreshed
 * whenever the live file changes, and never used while that account is live
 * (no CLI ever runs in its vault dir then). It exists so that a sign-in made
 * over the live slot from elsewhere — the chat's sign-in panel, a terminal
 * `claude auth login` — never destroys the account it replaced: that account
 * is still in the vault, and the new one is adopted into it.
 *
 * ## Who is live
 *
 * Read, never assumed: whenever the live credential file changes, its token
 * is shown to Anthropic's profile endpoint and the answer (account + org)
 * names the account. A refresh changes the file and not the answer; a new
 * sign-in changes both.
 *
 * ## Switching
 *
 * Under the CLI's own credential-refresh lock on the live dir (cliLocks.ts),
 * so no live CLI is half-way through rotating the token being moved:
 *
 *   1. the live file is copied to the outgoing account's vault dir — its
 *      newest tokens, including any refresh the CLI did since the last mirror;
 *   2. the incoming account's vault file is copied over the live file;
 *   3. `oauthAccount` in the live global config is set to the incoming
 *      account (under the CLI's config lock), so the CLI names the account it
 *      is actually on.
 *
 * Every step leaves both credentials whole on disk, so a crash between steps
 * loses nothing: the next reconcile reads who is live and carries on.
 *
 * ## Measuring
 *
 * Each account's usage is read from Anthropic with its own access token — the
 * live account's every minute, the others' every five minutes. A token about
 * to expire is renewed by the CLI first (`claude auth status`, which refreshes
 * under the CLI's lock, in that account's own config dir). Keeping the idle
 * accounts measured also keeps their sign-ins alive: each renewal extends the
 * refresh token they would otherwise let lapse.
 *
 * ## Switching by itself
 *
 * With auto-switch on, when the live account reaches the threshold on any
 * limit (or Anthropic refuses its sign-in), the other accounts are re-measured
 * on the spot and the live slot moves to the one with the most headroom that
 * is itself under the threshold. When none is, it stays and says so.
 *
 * The LIVE account's usage comes first from its own coders: every Claude
 * reply's headers carry the account's rate-limit state, which the CLI reports
 * as a `rate_limit_event` (`noteLiveUsage`) — real-time, and free. The usage
 * endpoint is the fallback for it, read less often while coders report: it
 * throttles a busy account (measured: a workspace with 14 Claude processes
 * got nothing but 429s on its live account while an idle one read fine).
 *
 * A coder's own word counts too: when the CLI refuses a turn for a limit
 * (`noteLiveRefused`), the live account is treated as at its limit until that
 * limit resets — whatever the usage figures say, which can lag — and the
 * switch rule runs at once rather than at the next reading.
 *
 * A sign-in Anthropic ends counts the same way. When a coder's refresh token
 * is rejected the CLI blanks the live credential (`isDeadPlanCredential`) and
 * refuses the turn; the live account is then still the live one — the slot
 * names no other — but needs a sign-in, so the rule moves off it, and the
 * turns refused for it are sent again on the new account (`switched`).
 *
 * The live slot's refresh token is never used outside it. Until the pool has
 * identified the live account (a boot with an expired token Anthropic will
 * not read, say), its vault mirror looks like any idle account — and renewing
 * it there would rotate the token every coder still holds, whose next refresh
 * is then refused for good. So a vault copy sharing the live slot's refresh
 * token is never renewed or revoked, and that shared token is what identifies
 * the live account when Anthropic cannot.
 *
 * Whenever the live account has room — after a switch, or a reading that
 * finds its limit reset — the pool says so (`headroom`). The live account is
 * read again the moment its limit resets (`readDueAt`), not at its next
 * scheduled reading minutes later, so "resets now" is when the held turns go
 * out. The server answers
 * by sending the turns coders were refused (ClaudeCodeSessionManager holds
 * them), so a job that hit a limit carries on by itself.
 *
 * ## RunHQ pool
 *
 * With RunHQ pool live (`gateway`, services/claudeAccounts/claudeGatewayKeys.ts) coders do not read the live
 * slot at all. The pool keeps measuring and keeping its accounts signed in, so
 * going back is instant, but it does not move the slot for a limit no coder is
 * on, and the CLI's "logged in" then says nothing about a Console key.
 *
 * All mutations — reconcile, switch, add, remove — run one at a time
 * (`serial`), and so does every CLI run in a vault dir: the pool is the only
 * thing that touches the vault, so serialising itself is the vault's lock.
 */
import { EventEmitter } from 'node:events';
import type {
  ClaudeAccountAddPhase,
  ClaudeAccountHealth,
  ClaudeAccountsSettings,
  ClaudeAccountsSnapshot,
  ClaudeAccountSwitchReason,
  ClaudeAccountSwitchRecord,
  ClaudeAccountView,
  ClaudeUsageLimitHit,
  ClaudeUsageWindow,
  RunhqInferenceView,
} from '@runhq/server-protocol';
import { peakUsagePercent } from '@runhq/server-protocol';
import type { ClaudeAuthStatus, ClaudeLoginPhase, ClaudeSignOutResult } from '../claudeSessions/ClaudeLoginService.js';
import type { AnthropicAccountApi, ClaudeAccountIdentity } from './anthropicAccountApi.js';
import type { ClaudeAccountRecord, ClaudeAccountVault } from './ClaudeAccountVault.js';
import { credentialLocks, globalConfigLock, withCliLocks } from './cliLocks.js';
import {
  credentialSignature,
  isDeadPlanCredential,
  parsePlanCredential,
  readCredentialBytes,
  readOauthAccount,
  clearOauthAccount,
  removeCredential,
  writeCredentialBytes,
  writeOauthAccount,
  type ClaudeConfigLocation,
  type ClaudePlanCredential,
} from './claudeConfig.js';

/** What the pool needs of a Claude CLI bound to one config dir. */
export interface ClaudeCli {
  /** `claude auth status` — renews an expired token as a side effect. */
  status(): Promise<ClaudeAuthStatus>;
  /** `claude auth logout` — revokes the sign-in with Anthropic and removes it. */
  signOut(): Promise<ClaudeSignOutResult>;
}

/** What the pool needs of `claude auth login` bound to one config dir (ClaudeLoginService). */
export interface ClaudeLoginFlow {
  start(method: 'claudeai'): Promise<ClaudeLoginPhase>;
  submitCode(code: string): ClaudeLoginPhase;
  cancel(): ClaudeLoginPhase;
  on(event: 'change', listener: (phase: ClaudeLoginPhase) => void): unknown;
  removeAllListeners(event?: string): unknown;
}

export interface ClaudeAccountPoolTimings {
  /** How often the live file is checked and due work is done. */
  tickMs: number;
  activePollMs: number;
  inactivePollMs: number;
  /** An account Anthropic refused is re-checked this rarely (it needs a person). */
  refusedPollMs: number;
  /** First retry after a failed read; doubles per failure up to `maxBackoffMs`. */
  backoffMs: number;
  maxBackoffMs: number;
  /** A token this close to expiry is renewed (by the CLI) before use. */
  expiryMarginMs: number;
  /** After an automatic switch could not happen, wait this long before trying again. */
  autoSwitchRetryMs: number;
  /** "Refresh now" is honoured at most this often. */
  manualRefreshMinMs: number;
}

export const DEFAULT_POOL_TIMINGS: ClaudeAccountPoolTimings = {
  tickMs: 5_000,
  activePollMs: 60_000,
  inactivePollMs: 5 * 60_000,
  refusedPollMs: 30 * 60_000,
  backoffMs: 60_000,
  maxBackoffMs: 15 * 60_000,
  expiryMarginMs: 2 * 60_000,
  autoSwitchRetryMs: 60_000,
  manualRefreshMinMs: 10_000,
};

export interface ClaudeAccountPoolDeps {
  vault: ClaudeAccountVault;
  /** The workspace's own sign-in. */
  live: ClaudeConfigLocation;
  api: AnthropicAccountApi;
  /** The CLI for a config dir. */
  cliFor(location: ClaudeConfigLocation): ClaudeCli;
  /** A `claude auth login` for a config dir — a fresh one per sign-in. */
  loginFor(location: ClaudeConfigLocation): ClaudeLoginFlow;
  settings: {
    get(): ClaudeAccountsSettings;
    update(input: Partial<ClaudeAccountsSettings>): ClaudeAccountsSettings;
  };
  /** RunHQ pool, on a workspace that has a cloud to source it from. */
  gateway?: {
    isLive(): boolean;
    view(): RunhqInferenceView | null;
    /** Put coders back on the RunHQ pool, already added here. */
    use(): void;
    stopUsing(): void;
  };
  log?: (level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
  now?: () => number;
  timings?: Partial<ClaudeAccountPoolTimings>;
}

/** A request the pool will not carry out, with the HTTP status that says why. */
export class ClaudeAccountPoolError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
    this.name = 'ClaudeAccountPoolError';
  }
}

interface AccountRuntime {
  health: ClaudeAccountHealth;
  healthDetail: string | null;
  windows: ClaudeUsageWindow[];
  usageReadAt: number | null;
  nextPollAt: number;
  failures: number;
  polling: Promise<void> | null;
}

interface AddInProgress {
  staging: { root: string; location: ClaudeConfigLocation };
  login: ClaudeLoginFlow;
}

function sameIdentity(a: Pick<ClaudeAccountIdentity, 'accountUuid' | 'organizationUuid'>, b: Pick<ClaudeAccountIdentity, 'accountUuid' | 'organizationUuid'>): boolean {
  return a.accountUuid === b.accountUuid && a.organizationUuid === b.organizationUuid;
}

function identityChanged(record: ClaudeAccountRecord, identity: ClaudeAccountIdentity, subscriptionType: string | null): boolean {
  return (
    record.email !== identity.email ||
    record.displayName !== identity.displayName ||
    record.organizationName !== identity.organizationName ||
    record.organizationType !== identity.organizationType ||
    record.rateLimitTier !== identity.rateLimitTier ||
    (subscriptionType !== null && record.subscriptionType !== subscriptionType)
  );
}

/** The `oauthAccount` the CLI keeps, built from what the vault knows when the CLI's own record is not at hand. */
function oauthAccountFor(record: ClaudeAccountRecord): Record<string, unknown> {
  return {
    accountUuid: record.accountUuid,
    emailAddress: record.email,
    organizationUuid: record.organizationUuid,
    ...(record.displayName && { displayName: record.displayName }),
    ...(record.organizationName && { organizationName: record.organizationName }),
  };
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A limit a coder was refused on, kept against the account until it resets. */
interface Refusal {
  label: string;
  /** Epoch ms the limit resets — or, when the CLI did not say, when to stop assuming it holds. */
  until: number;
}

/** How long a refusal that named no reset time is taken to hold. */
const REFUSAL_UNKNOWN_RESET_MS = 15 * 60_000;
/**
 * A coder's usage report arriving this soon after a switch may describe the
 * account switched away from (its request was in flight), so it is not taken.
 */
const SWITCH_SETTLE_MS = 15_000;
const WINDOW_ORDER: Record<ClaudeUsageWindow['kind'], number> = { session: 0, weekly: 1, weekly_scoped: 2 };

/**
 * Events:
 *   'change'   ()                whenever anything the snapshot shows moved
 *   'headroom' (accountId)       the live account has room — refused turns may be sent again
 *   'switched' (accountId, reason) the pool moved the live slot to this account
 */
export class ClaudeAccountPool extends EventEmitter {
  private readonly timings: ClaudeAccountPoolTimings;
  private readonly now: () => number;
  private records: ClaudeAccountRecord[] = [];
  private readonly runtime = new Map<string, AccountRuntime>();
  /** undefined until the first reconcile; null when the live slot is no pooled account. */
  private activeId: string | null | undefined = undefined;
  private liveSignature: string | null | undefined = undefined;
  private liveRetryAt = 0;
  private liveUnmanaged: 'none' | 'console' | null = null;
  private lastSwitch: ClaudeAccountSwitchRecord | null = null;
  private addPhase: ClaudeAccountAddPhase = { phase: 'idle' };
  private adding: AddInProgress | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private round: Promise<void> | null = null;
  private nextRound: Promise<void> | null = null;
  private autoSwitchRetryAt = 0;
  private exhaustedNoticeGiven = false;
  private lastManualRefreshAt = 0;
  private readonly refusals = new Map<string, Refusal>();
  /** When a coder last reported each account's usage (`noteLiveUsage`). */
  private readonly coderReportAt = new Map<string, number>();
  private lastSwitchAt = 0;

  constructor(private readonly deps: ClaudeAccountPoolDeps) {
    super();
    this.timings = { ...DEFAULT_POOL_TIMINGS, ...deps.timings };
    this.now = deps.now ?? Date.now;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /** Open the vault and begin the loop; resolves when the first round (who is live, first readings) is done. */
  start(): Promise<void> {
    this.deps.vault.init();
    this.records = this.deps.vault.list();
    for (const r of this.records) this.rt(r.id);
    this.timer = setInterval(() => void this.tick(), this.timings.tickMs);
    this.timer.unref?.();
    return this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.adding) this.abandonAdd();
  }

  /**
   * One round of the loop: who is live, due measurements, the switch rule.
   * Asked for while a round runs, it runs one more round after it — shared by
   * everyone who asked meanwhile — so a caller always gets a round that began
   * after its request (a settings change, "Refresh now").
   */
  tick(): Promise<void> {
    if (!this.round) {
      this.round = this.runRound().finally(() => {
        this.round = null;
      });
      return this.round;
    }
    this.nextRound ??= this.round.then(() => {
      this.nextRound = null;
      return this.tick();
    });
    return this.nextRound;
  }

  private async runRound(): Promise<void> {
    try {
      await this.serial(() => this.reconcileLive());
      await this.pollDue();
      await this.maybeAutoSwitch();
    } catch (err) {
      this.log('error', `Claude account pool round failed: ${errorMessage(err)}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  snapshot(): ClaudeAccountsSnapshot {
    const accounts: ClaudeAccountView[] = this.records.map((r) => {
      const rt = this.rt(r.id);
      const active = r.id === this.activeId;
      const hasCredential = active || parsePlanCredential(this.deps.vault.readCredentials(r.id)) !== null;
      return {
        id: r.id,
        email: r.email,
        displayName: r.displayName,
        organizationName: r.organizationName,
        subscriptionType: r.subscriptionType,
        rateLimitTier: r.rateLimitTier,
        active,
        health: hasCredential ? rt.health : 'signed_out',
        healthDetail: hasCredential ? rt.healthDetail : 'Not signed in',
        windows: rt.windows,
        usageReadAt: rt.usageReadAt === null ? null : new Date(rt.usageReadAt).toISOString(),
        addedAt: r.addedAt,
      };
    });
    return {
      accounts,
      settings: this.deps.settings.get(),
      lastSwitch: this.lastSwitch,
      add: this.addPhase,
      liveUnmanaged: this.liveUnmanaged,
      runhq: this.deps.gateway?.view() ?? null,
    };
  }

  /** Measure every account now (throttled). */
  async refreshNow(): Promise<ClaudeAccountsSnapshot> {
    const now = this.now();
    if (now - this.lastManualRefreshAt >= this.timings.manualRefreshMinMs) {
      this.lastManualRefreshAt = now;
      for (const r of this.records) {
        const rt = this.rt(r.id);
        if (rt.health !== 'needs_sign_in') rt.nextPollAt = now;
      }
      await this.tick();
    }
    return this.snapshot();
  }

  updateSettings(input: Partial<ClaudeAccountsSettings>): ClaudeAccountsSnapshot {
    this.deps.settings.update(input);
    this.autoSwitchRetryAt = 0;
    this.exhaustedNoticeGiven = false;
    this.changed();
    void this.tick();
    return this.snapshot();
  }

  /**
   * A coder on the live account reported the account's usage (its last API
   * response's rate-limit headers, via the CLI's `rate_limit_event`). Taken as
   * the live account's reading for the windows it names; the endpoint's other
   * windows (per-model weeklies) are kept as they were.
   */
  noteLiveUsage(windows: ClaudeUsageWindow[]): void {
    const activeId = this.activeId;
    if (!activeId || windows.length === 0) return;
    const now = this.now();
    if (now - this.lastSwitchAt < SWITCH_SETTLE_MS) return;
    const rt = this.rt(activeId);
    const named = new Set(windows.map((w) => w.label));
    const next = [...windows, ...rt.windows.filter((w) => !named.has(w.label))].sort((a, b) => WINDOW_ORDER[a.kind] - WINDOW_ORDER[b.kind]);
    const moved = rt.health !== 'ok' || JSON.stringify(next) !== JSON.stringify(rt.windows);
    rt.windows = next;
    rt.usageReadAt = now;
    rt.health = 'ok';
    rt.healthDetail = null;
    rt.failures = 0;
    // The endpoint is only the fallback while coders report.
    rt.nextPollAt = this.readDueAt(activeId, Math.max(rt.nextPollAt, now + this.timings.inactivePollMs));
    this.coderReportAt.set(activeId, now);
    if (!moved) return;
    this.changed();
    if (peakUsagePercent(next) >= this.deps.settings.get().thresholdPercent) void this.tick();
    else if (!this.refusedNow(activeId)) this.emit('headroom', activeId);
  }

  /**
   * A coder on the live account was refused a turn for a limit (the CLI's own
   * tagged refusal). The live account counts as at its limit until `hit`
   * resets; the switch rule runs now.
   */
  noteLiveRefused(hit: ClaudeUsageLimitHit | null): Promise<void> {
    const activeId = this.activeId;
    if (activeId && hit) {
      const resetsAt = hit.resetsAt ? Date.parse(hit.resetsAt) : NaN;
      this.refusals.set(activeId, {
        label: hit.label,
        until: Number.isFinite(resetsAt) && resetsAt > this.now() ? resetsAt : this.now() + REFUSAL_UNKNOWN_RESET_MS,
      });
      this.rt(activeId).nextPollAt = this.now();
      this.autoSwitchRetryAt = 0;
      this.changed();
    }
    return this.tick();
  }

  /**
   * A coder on the live sign-in was refused for want of a working sign-in
   * (the CLI's `authentication_failed`). Look at the live slot again now —
   * who holds it and whether Anthropic still takes it — rather than at its
   * next change, and let the switch rule act on the answer.
   */
  noteLiveSignInRefused(): Promise<void> {
    this.liveSignature = undefined;
    this.liveRetryAt = 0;
    this.autoSwitchRetryAt = 0;
    return this.tick();
  }

  // ---------------------------------------------------------------------------
  // Switching
  // ---------------------------------------------------------------------------

  /** Make `accountId` the live account. */
  async activate(accountId: string): Promise<ClaudeAccountsSnapshot> {
    await this.serial(async () => {
      await this.reconcileLive();
      await this.switchTo(accountId, 'manual', null);
      // Choosing an account is choosing to run on it: off the RunHQ pool, if it was on.
      this.deps.gateway?.stopUsing();
    });
    return this.snapshot();
  }

  // ---------------------------------------------------------------------------
  // Adding and removing
  // ---------------------------------------------------------------------------

  /**
   * Begin signing in another account: `claude auth login --claudeai` in a
   * fresh staging config dir. Resolves once the CLI has printed its link.
   */
  async startAdd(): Promise<ClaudeAccountAddPhase> {
    if (this.adding) return this.addPhase;
    const staging = this.deps.vault.createStaging();
    const login = this.deps.loginFor(staging.location);
    const adding: AddInProgress = { staging, login };
    this.adding = adding;
    login.on('change', (phase) => this.onAddPhase(adding, phase));
    this.setAddPhase({ phase: 'starting' });
    await login.start('claudeai');
    return this.addPhase;
  }

  submitAddCode(code: string): ClaudeAccountAddPhase {
    if (!this.adding) return this.addPhase;
    this.adding.login.submitCode(code);
    return this.addPhase;
  }

  cancelAdd(): ClaudeAccountAddPhase {
    if (this.adding) this.abandonAdd();
    return this.setAddPhase({ phase: 'idle' });
  }

  /**
   * Forget an account: revoke its sign-in with Anthropic (`claude auth logout`
   * in its config dir) and delete it from the vault. The live account is
   * first switched away from — to the one with the most headroom.
   */
  async remove(accountId: string): Promise<ClaudeAccountsSnapshot> {
    await this.serial(async () => {
      await this.reconcileLive();
      const record = this.records.find((r) => r.id === accountId);
      if (!record) throw new ClaudeAccountPoolError('No such account', 404);
      if (accountId === this.activeId && this.deps.gateway?.isLive()) {
        // On the RunHQ pool no coder runs on the live slot: nothing has to take over.
        await this.vacateLive(record);
      } else if (accountId === this.activeId) {
        const next = this.pickTarget(accountId, Number.POSITIVE_INFINITY);
        if (next) {
          await this.switchTo(next.id, 'manual', null);
        } else if (this.deps.gateway?.view()?.added) {
          // No other Claude account, but the RunHQ pool is added here: it takes over.
          await this.handOverToGateway(record, this.deps.gateway);
        } else {
          throw new ClaudeAccountPoolError('This is the live account and no other signed-in account can take over. Add another account first.', 409);
        }
      }
      const stored = parsePlanCredential(this.deps.vault.readCredentials(accountId));
      if (stored && this.sharesLiveSignIn(stored)) {
        // Revoking it would sign the workspace itself out.
        this.log('warn', `Removed Claude account ${record.email} without revoking its sign-in: the workspace is signed in with it`);
      } else if (stored) {
        try {
          const result = await this.deps.cliFor(this.deps.vault.location(accountId)).signOut();
          if (!result.signedOut) this.log('warn', `Removed Claude account ${record.email} without revoking its sign-in: ${result.error ?? 'unknown'}`);
        } catch (err) {
          this.log('warn', `Removed Claude account ${record.email} without revoking its sign-in: ${errorMessage(err)}`);
        }
      }
      this.deps.vault.remove(accountId);
      this.records = this.records.filter((r) => r.id !== accountId);
      this.runtime.delete(accountId);
      this.log('info', `Claude account removed: ${record.email}`, { accountId });
      this.changed();
    });
    return this.snapshot();
  }

  // ---------------------------------------------------------------------------
  // Internals — the live slot
  // ---------------------------------------------------------------------------

  /**
   * Move coders onto the RunHQ pool, then empty the live slot of the account
   * being removed. If the slot cannot be emptied the workspace goes back to the
   * account, as it was: nothing is removed. Runs inside `serial`, after a reconcile.
   */
  private async handOverToGateway(record: ClaudeAccountRecord, gateway: NonNullable<ClaudeAccountPoolDeps['gateway']>): Promise<void> {
    gateway.use();
    try {
      await this.vacateLive(record);
    } catch (err) {
      gateway.stopUsing();
      throw err;
    }
    this.log('info', `Moved Claude Code to the RunHQ pool to remove ${record.email}`);
  }

  /**
   * Empty the live slot of the account being removed, while coders run on the RunHQ
   * pool. Under the CLI's own lock: its newest tokens go to its vault copy first, so
   * the sign-out that follows revokes the sign-in actually in use, then the slot is
   * left signed out. Runs inside `serial`, after a reconcile.
   */
  private async vacateLive(record: ClaudeAccountRecord): Promise<void> {
    const live = this.deps.live;
    if (credentialSignature(live) !== this.liveSignature) {
      throw new ClaudeAccountPoolError('Could not confirm which account the workspace is on right now. Try again in a minute.', 503);
    }
    const vacated = await withCliLocks(credentialLocks(live.configDir), () => {
      if (credentialSignature(live) !== this.liveSignature) return false;
      const bytes = readCredentialBytes(live);
      if (bytes && parsePlanCredential(bytes)) this.deps.vault.writeCredentials(record.id, bytes);
      removeCredential(live);
      this.liveSignature = credentialSignature(live);
      return true;
    });
    if (!vacated) throw new ClaudeAccountPoolError('The workspace sign-in changed while removing. Try again.', 409);
    if (readOauthAccount(live)?.accountUuid === record.accountUuid) {
      try {
        await withCliLocks([globalConfigLock(live.globalConfigPath)], () => clearOauthAccount(live));
      } catch (err) {
        // The credential is what decides the account; this record only names it.
        this.log('warn', `Removed ${record.email} from the live slot, but could not clear the CLI's account record: ${errorMessage(err)}`);
      }
    }
    this.setLive(null, 'none');
  }

  /**
   * Find out who the live slot holds if its file changed since last asked,
   * adopting an account the pool has not seen, and mirror its credential into
   * the vault. Runs inside `serial`.
   */
  private async reconcileLive(): Promise<void> {
    const live = this.deps.live;
    const signature = credentialSignature(live);
    if (signature === this.liveSignature) return;
    if (this.now() < this.liveRetryAt) return;

    let bytes = readCredentialBytes(live);
    let credential = parsePlanCredential(bytes);
    if (!credential && isDeadPlanCredential(bytes)) {
      this.liveDied();
      this.liveSignature = signature;
      return;
    }
    if (!credential) {
      const status = await this.deps.cliFor(live).status().catch(() => null);
      // With the gateway's keys in its settings the CLI calls itself logged in; that is no Console key.
      this.setLive(null, status?.loggedIn && !this.deps.gateway?.isLive() ? 'console' : 'none');
      this.liveSignature = signature;
      return;
    }
    if (credential.expiresAt !== null && credential.expiresAt - this.now() < this.timings.expiryMarginMs) {
      await this.deps.cliFor(live).status().catch(() => null);
      bytes = readCredentialBytes(live);
      credential = parsePlanCredential(bytes);
      if (!credential) return; // signed out meanwhile — the next round reads that
    }
    const profile = await this.deps.api.profile(credential.accessToken);
    if (profile.kind !== 'ok') {
      this.liveRetryAt = this.now() + this.timings.backoffMs;
      // Anthropic will not say whose it is, but the vault can: the live
      // account's vault copy mirrors this very file, refresh token and all.
      const twin = this.vaultTwinOfLive(credential);
      if (twin) {
        this.liveSignature = signature;
        if (this.activeId !== undefined && this.activeId !== twin.id) this.recordSwitch(this.activeId, twin.id, 'sign_in', null);
        this.setLive(twin.id, null);
      }
      const owner = twin?.id ?? this.activeId;
      if (profile.kind === 'unauthorized' && owner) {
        this.markRefused(owner, 'Anthropic refused the live sign-in');
        this.changed();
      }
      this.log('warn', `Could not identify the live Claude sign-in${twin ? ` (it is ${twin.email}'s)` : ''}: ${profile.kind === 'error' ? profile.message : profile.kind}`);
      return;
    }
    const identity = profile.value;
    let record = this.records.find((r) => sameIdentity(r, identity));
    if (!record) {
      record = this.deps.vault.create(identity, credential.subscriptionType);
      this.records = this.deps.vault.list();
      this.log('info', `Claude account added to the pool from the workspace sign-in: ${identity.email}`, { accountId: record.id });
    } else if (identityChanged(record, identity, credential.subscriptionType)) {
      record = this.deps.vault.update(record.id, identity, credential.subscriptionType);
      this.records = this.records.map((r) => (r.id === record!.id ? record! : r));
    }
    // The live account's vault copy mirrors the live slot (see the header).
    this.deps.vault.writeCredentials(record.id, bytes!);
    const oauthAccount = readOauthAccount(live);
    if (oauthAccount?.accountUuid === identity.accountUuid) writeOauthAccount(this.deps.vault.location(record.id), oauthAccount);

    const previous = this.activeId;
    this.liveSignature = signature;
    this.liveRetryAt = 0;
    // Anthropic just took this sign-in: whatever refused it before (a dead
    // credential signed in again, a 401 that passed) no longer holds.
    const rt = this.rt(record.id);
    if (rt.health === 'needs_sign_in') {
      rt.health = 'unknown';
      rt.healthDetail = null;
      rt.nextPollAt = this.now();
      this.changed();
    }
    if (previous !== record.id) {
      // `undefined` = the first look since start: who was live then is not a change.
      if (previous !== undefined) this.recordSwitch(previous, record.id, 'sign_in', null);
      this.setLive(record.id, null);
      this.rt(record.id).nextPollAt = this.now();
    }
  }

  /**
   * The live sign-in was ended by Anthropic: a coder's CLI had its refresh
   * token rejected and blanked the credential (`isDeadPlanCredential`). The
   * account is still the live one — the slot holds nothing else — and it now
   * needs a sign-in, which is what the switch rule moves away from.
   *
   * Its vault copy is left alone: it is either the same dead sign-in (its next
   * renewal there says so) or, if it was renewed apart from the live slot, the
   * one copy of this account that still works.
   */
  private liveDied(): void {
    const owner = this.activeId ?? this.accountNamedByLiveConfig();
    if (!owner) {
      this.setLive(null, 'none');
      return;
    }
    this.setLive(owner, null);
    if (this.rt(owner).health !== 'needs_sign_in') {
      this.log('warn', `Anthropic ended the live Claude sign-in (${this.records.find((r) => r.id === owner)?.email ?? owner})`);
    }
    this.markRefused(owner, 'Anthropic ended its sign-in. Sign in to it again.');
    this.autoSwitchRetryAt = 0;
    this.changed();
  }

  /** The pooled account the CLI's global config names as signed in (`oauthAccount`), if any. */
  private accountNamedByLiveConfig(): string | null {
    const named = readOauthAccount(this.deps.live);
    if (!named) return null;
    return this.records.find((r) => r.accountUuid === named.accountUuid && r.organizationUuid === named.organizationUuid)?.id ?? null;
  }

  /**
   * The account whose vault copy holds the live slot's refresh token. Refresh
   * tokens are single-use and per sign-in, so only the live account's mirror
   * can hold the same one.
   */
  private vaultTwinOfLive(live: ClaudePlanCredential): ClaudeAccountRecord | null {
    if (!live.refreshToken) return null;
    return this.records.find((r) => parsePlanCredential(this.deps.vault.readCredentials(r.id))?.refreshToken === live.refreshToken) ?? null;
  }

  /**
   * Does this vault credential share its refresh token with the live slot?
   * Then it is the live sign-in's mirror, whoever the pool thinks is live —
   * and renewing or revoking it would end the live sign-in: the renewal
   * rotates the token out from under every coder, whose next refresh is then
   * refused for good.
   */
  private sharesLiveSignIn(credential: ClaudePlanCredential): boolean {
    if (!credential.refreshToken) return false;
    return parsePlanCredential(readCredentialBytes(this.deps.live))?.refreshToken === credential.refreshToken;
  }

  private setLive(accountId: string | null, unmanaged: 'none' | 'console' | null): void {
    if (this.activeId === accountId && this.liveUnmanaged === unmanaged) return;
    this.activeId = accountId;
    this.liveUnmanaged = unmanaged;
    this.changed();
  }

  /**
   * Move the live slot to `targetId`. Runs inside `serial`, after a reconcile.
   */
  private async switchTo(targetId: string, reason: ClaudeAccountSwitchReason, trigger: ClaudeAccountSwitchRecord['trigger']): Promise<void> {
    const target = this.records.find((r) => r.id === targetId);
    if (!target) throw new ClaudeAccountPoolError('No such account', 404);
    if (targetId === this.activeId) return;
    if (this.liveUnmanaged === 'console') {
      throw new ClaudeAccountPoolError('The workspace is signed in with an Anthropic Console account. Sign out of it before switching to a Claude plan.', 409);
    }
    if (!parsePlanCredential(this.deps.vault.readCredentials(targetId))) {
      throw new ClaudeAccountPoolError(`${target.email} is not signed in. Sign in to it again first.`, 409);
    }
    const live = this.deps.live;
    // The reconcile before this could not say who holds the live slot (Anthropic
    // unreachable, say). Moving a credential we cannot attribute could file it
    // under the wrong account, so not now.
    if (credentialSignature(live) !== this.liveSignature) {
      throw new ClaudeAccountPoolError('Could not confirm which account the workspace is on right now. Try again in a minute.', 503);
    }
    const from = this.activeId ?? null;
    const fromRecord = from ? this.records.find((r) => r.id === from) ?? null : null;

    const swapped = await withCliLocks(credentialLocks(live.configDir), () => {
      // The live file moved since we last read who holds it: someone signed in
      // over it. Leave it be; the next round adopts that sign-in.
      if (credentialSignature(live) !== this.liveSignature) return false;
      const liveBytes = readCredentialBytes(live);
      if (from && liveBytes && parsePlanCredential(liveBytes)) this.deps.vault.writeCredentials(from, liveBytes);
      const incoming = this.deps.vault.readCredentials(targetId);
      if (!incoming || !parsePlanCredential(incoming)) return false;
      writeCredentialBytes(live, incoming);
      this.liveSignature = credentialSignature(live);
      return true;
    });
    if (!swapped) throw new ClaudeAccountPoolError('The workspace sign-in changed while switching. Try again.', 409);

    // The outgoing account keeps the CLI's full record of it for the way back;
    // the live config names the incoming one.
    const liveOauth = readOauthAccount(live);
    if (fromRecord && liveOauth?.accountUuid === fromRecord.accountUuid) {
      try {
        writeOauthAccount(this.deps.vault.location(fromRecord.id), liveOauth);
      } catch (err) {
        this.log('warn', `Could not keep ${fromRecord.email}'s account record: ${errorMessage(err)}`);
      }
    }
    const vaultOauth = readOauthAccount(this.deps.vault.location(targetId));
    const incomingOauth = vaultOauth?.accountUuid === target.accountUuid && vaultOauth.organizationUuid === target.organizationUuid ? vaultOauth : oauthAccountFor(target);
    try {
      await withCliLocks([globalConfigLock(live.globalConfigPath)], () => writeOauthAccount(live, incomingOauth));
    } catch (err) {
      // The credential is what decides the account; this record only names it.
      this.log('warn', `Switched Claude accounts, but could not update the CLI's account record: ${errorMessage(err)}`);
    }

    this.activeId = targetId;
    this.liveUnmanaged = null;
    this.lastSwitchAt = this.now();
    this.recordSwitch(from, targetId, reason, trigger);
    this.rt(targetId).nextPollAt = this.now();
    if (from) this.rt(from).nextPollAt = this.now();
    this.changed();
    this.emit('switched', targetId, reason);
    // A new account: whatever coders were refused on the old one may run now.
    // (If this one refuses too, the refusal is noted and held again.)
    if (!this.refusedNow(targetId)) this.emit('headroom', targetId);
  }

  /** A coder reported this account's usage recently enough that the endpoint need not be read often. */
  private coderReporting(accountId: string): boolean {
    return this.now() - (this.coderReportAt.get(accountId) ?? Number.NEGATIVE_INFINITY) < this.timings.inactivePollMs;
  }

  /**
   * When an account's next reading is due: `scheduled`, or — for the live
   * account held at a limit — sooner, the moment that limit resets (a coder's
   * refusal, or a window at the threshold). The turns held for it go out as
   * the limit lifts, not at a reading minutes later: the live account's
   * endpoint is read only every few minutes while its coders report, and no
   * coder reports while every turn is held. A window at the threshold whose
   * reset has already passed is a stale reading; it is read again shortly.
   */
  private readDueAt(accountId: string, scheduled: number): number {
    if (accountId !== this.activeId) return scheduled;
    const now = this.now();
    let due = scheduled;
    const refusal = this.refusedNow(accountId);
    if (refusal) due = Math.min(due, refusal.until);
    const threshold = this.deps.settings.get().thresholdPercent;
    for (const w of this.rt(accountId).windows) {
      if (w.percent < threshold || !w.resetsAt) continue;
      const resetsAt = Date.parse(w.resetsAt);
      if (!Number.isFinite(resetsAt)) continue;
      due = Math.min(due, resetsAt > now ? resetsAt : now + this.timings.activePollMs);
    }
    return due;
  }

  /** The limit a coder was refused on for this account, while it still holds. */
  private refusedNow(accountId: string): Refusal | null {
    const refusal = this.refusals.get(accountId);
    if (!refusal) return null;
    if (refusal.until <= this.now()) {
      this.refusals.delete(accountId);
      return null;
    }
    return refusal;
  }

  private recordSwitch(from: string | null, to: string, reason: ClaudeAccountSwitchReason, trigger: ClaudeAccountSwitchRecord['trigger']): void {
    this.lastSwitch = { at: new Date(this.now()).toISOString(), fromAccountId: from, toAccountId: to, reason, trigger };
    const name = (id: string | null) => (id ? this.records.find((r) => r.id === id)?.email ?? id : 'no account');
    const why = reason === 'auto'
      ? trigger?.percent != null ? ` (${trigger.label} at ${Math.round(trigger.percent)}%)` : ` (${trigger?.label ?? 'automatic'})`
      : reason === 'sign_in' ? ' (signed in outside the account pool)' : '';
    this.log('info', `Claude account switched: ${name(from)} → ${name(to)}${why}`, { from, to, reason });
  }

  // ---------------------------------------------------------------------------
  // Internals — measuring
  // ---------------------------------------------------------------------------

  private async pollDue(): Promise<void> {
    const now = this.now();
    // The live account first: it is the one the switch rule reads.
    const due = this.records
      .filter((r) => this.rt(r.id).nextPollAt <= now)
      .sort((a, b) => Number(b.id === this.activeId) - Number(a.id === this.activeId));
    for (const r of due) await this.poll(r.id);
  }

  /** Read one account's usage now. Concurrent calls for one account share a read. */
  private poll(accountId: string): Promise<void> {
    const rt = this.rt(accountId);
    rt.polling ??= this.readUsage(accountId).finally(() => {
      rt.polling = null;
    });
    return rt.polling;
  }

  private async readUsage(accountId: string): Promise<void> {
    const rt = this.rt(accountId);
    const record = this.records.find((r) => r.id === accountId);
    if (!record) return;
    const token = await this.usableToken(accountId);
    if (token.kind === 'none') {
      rt.nextPollAt = this.now() + this.timings.inactivePollMs;
      this.changed();
      return;
    }
    if (token.kind === 'live_mirror') {
      // Read again once the live slot is identified (or has moved on).
      rt.nextPollAt = this.now() + this.timings.backoffMs;
      return;
    }
    if (token.kind === 'expired') {
      this.markRefused(accountId, 'Its sign-in could not be renewed. Sign in to it again.');
      this.changed();
      return;
    }
    const result = await this.deps.api.usage(token.accessToken);
    const isActive = accountId === this.activeId;
    switch (result.kind) {
      case 'ok':
        rt.windows = result.value;
        rt.usageReadAt = this.now();
        rt.health = 'ok';
        rt.healthDetail = null;
        rt.failures = 0;
        rt.nextPollAt = this.readDueAt(accountId, this.now() + (isActive && !this.coderReporting(accountId) ? this.timings.activePollMs : this.timings.inactivePollMs));
        if (isActive && accountId === this.activeId && !this.refusedNow(accountId) && peakUsagePercent(result.value) < this.deps.settings.get().thresholdPercent) {
          this.emit('headroom', accountId);
        }
        break;
      case 'unauthorized':
        this.markRefused(accountId, 'Anthropic refused its sign-in. Sign in to it again.');
        break;
      case 'rate_limited':
        // Anthropic throttles its usage endpoint per account — hardest on the
        // live one, which every coder in the workspace uses. Say so rather than
        // "measuring" forever; the live account's reading arrives with its
        // coders' next reply anyway (`noteLiveUsage`).
        rt.failures++;
        // Never before Anthropic's Retry-After; never past the live limit's reset for want of a backoff.
        rt.nextPollAt = Math.max(this.now() + (result.retryAfterMs ?? 0), this.readDueAt(accountId, this.now() + this.backoff(rt.failures)));
        if (rt.windows.length === 0) {
          rt.healthDetail = isActive
            ? 'Anthropic is limiting usage reads for this account. Its usage shows with the next Claude reply.'
            : 'Anthropic is limiting usage reads for this account. Trying again shortly.';
        }
        break;
      case 'error':
        rt.failures++;
        if (rt.health !== 'ok') rt.health = 'unknown';
        rt.healthDetail = result.message;
        rt.nextPollAt = this.readDueAt(accountId, this.now() + this.backoff(rt.failures));
        break;
    }
    this.changed();
  }

  /**
   * A token to read usage with. The live account's comes from the live slot,
   * renewed by the workspace's CLI if due; an idle account's from its vault
   * dir, renewed by a CLI run there — inside `serial`, so it never overlaps a
   * switch that moves that very file.
   */
  private async usableToken(accountId: string): Promise<{ kind: 'ok'; accessToken: string } | { kind: 'expired' } | { kind: 'none' } | { kind: 'live_mirror' }> {
    const fresh = (expiresAt: number | null) => expiresAt === null || expiresAt - this.now() > this.timings.expiryMarginMs;
    if (accountId === this.activeId) {
      let credential = parsePlanCredential(readCredentialBytes(this.deps.live));
      if (!credential) return { kind: 'none' };
      if (!fresh(credential.expiresAt)) {
        await this.deps.cliFor(this.deps.live).status().catch(() => null);
        credential = parsePlanCredential(readCredentialBytes(this.deps.live));
        if (!credential) return { kind: 'none' };
      }
      return credential.expiresAt === null || credential.expiresAt > this.now() ? { kind: 'ok', accessToken: credential.accessToken } : { kind: 'expired' };
    }
    return this.serial(async () => {
      // Became live while waiting its turn: the vault copy is now a mirror; read the live slot instead.
      if (accountId === this.activeId) return this.usableTokenLive();
      let credential = parsePlanCredential(this.deps.vault.readCredentials(accountId));
      if (!credential) return { kind: 'none' as const };
      // The live sign-in's mirror, not yet known as such (the live slot could
      // not be identified): only the live slot's own CLIs may renew it.
      if (!fresh(credential.expiresAt) && this.sharesLiveSignIn(credential)) return { kind: 'live_mirror' as const };
      if (!fresh(credential.expiresAt)) {
        await this.deps.cliFor(this.deps.vault.location(accountId)).status().catch(() => null);
        credential = parsePlanCredential(this.deps.vault.readCredentials(accountId));
        if (!credential) return { kind: 'none' as const };
      }
      return credential.expiresAt === null || credential.expiresAt > this.now()
        ? { kind: 'ok' as const, accessToken: credential.accessToken }
        : { kind: 'expired' as const };
    });
  }

  private usableTokenLive(): { kind: 'ok'; accessToken: string } | { kind: 'expired' } | { kind: 'none' } {
    const credential = parsePlanCredential(readCredentialBytes(this.deps.live));
    if (!credential) return { kind: 'none' };
    return credential.expiresAt === null || credential.expiresAt > this.now() ? { kind: 'ok', accessToken: credential.accessToken } : { kind: 'expired' };
  }

  private markRefused(accountId: string, detail: string): void {
    const rt = this.rt(accountId);
    rt.health = 'needs_sign_in';
    rt.healthDetail = detail;
    // The live one may yet be renewed by a running CLI; an idle one needs a person.
    rt.nextPollAt = this.now() + (accountId === this.activeId ? this.timings.activePollMs : this.timings.refusedPollMs);
  }

  private backoff(failures: number): number {
    return Math.min(this.timings.maxBackoffMs, this.timings.backoffMs * 2 ** Math.max(0, failures - 1));
  }

  // ---------------------------------------------------------------------------
  // Internals — the switch rule
  // ---------------------------------------------------------------------------

  private async maybeAutoSwitch(): Promise<void> {
    const settings = this.deps.settings.get();
    const activeId = this.activeId;
    if (!settings.autoSwitch || !activeId || this.deps.gateway?.isLive()) return;
    const active = this.rt(activeId);
    let trigger: ClaudeAccountSwitchRecord['trigger'] = null;
    const refusal = this.refusedNow(activeId);
    if (active.health === 'needs_sign_in') {
      trigger = { label: 'Sign-in refused', percent: null };
    } else if (refusal) {
      trigger = { label: `${refusal.label} limit reached`, percent: null };
    } else if (active.health === 'ok') {
      const tripped = [...active.windows].sort((a, b) => b.percent - a.percent).find((w) => w.percent >= settings.thresholdPercent);
      if (tripped) trigger = { label: tripped.label, percent: tripped.percent };
    }
    if (!trigger) {
      this.exhaustedNoticeGiven = false;
      return;
    }
    if (this.now() < this.autoSwitchRetryAt) return;

    // An idle account's figures can be minutes old — and it may be in use
    // elsewhere. Measure the candidates again before choosing.
    const candidates = this.records.filter((r) => r.id !== activeId && this.rt(r.id).health !== 'needs_sign_in');
    for (const c of candidates) await this.poll(c.id);
    const target = this.pickTarget(activeId, settings.thresholdPercent);
    if (!target) {
      this.autoSwitchRetryAt = this.now() + this.timings.autoSwitchRetryMs;
      if (!this.exhaustedNoticeGiven) {
        this.exhaustedNoticeGiven = true;
        this.log('warn', `Live Claude account is at its limit (${trigger.label}${trigger.percent != null ? ` ${Math.round(trigger.percent)}%` : ''}) and no other account has headroom`);
      }
      return;
    }
    try {
      await this.serial(async () => {
        await this.reconcileLive();
        // Someone else moved the live slot meanwhile: their choice stands.
        if (this.activeId !== activeId) return;
        await this.switchTo(target.id, 'auto', trigger);
      });
      this.exhaustedNoticeGiven = false;
    } catch (err) {
      this.autoSwitchRetryAt = this.now() + this.timings.autoSwitchRetryMs;
      this.log('error', `Automatic Claude account switch failed: ${errorMessage(err)}`);
    }
  }

  /**
   * The account to move to: measured, healthy, under `ceiling` on every
   * limit, and with the most headroom (lowest peak usage; the earlier
   * addition breaks a tie, so the choice is stable).
   */
  private pickTarget(excludeId: string, ceiling: number): ClaudeAccountRecord | null {
    let best: { record: ClaudeAccountRecord; peak: number } | null = null;
    for (const record of this.records) {
      if (record.id === excludeId) continue;
      const rt = this.rt(record.id);
      if (rt.health !== 'ok') continue;
      if (this.refusedNow(record.id)) continue;
      if (!parsePlanCredential(this.deps.vault.readCredentials(record.id))) continue;
      const peak = peakUsagePercent(rt.windows);
      if (peak >= ceiling) continue;
      if (!best || peak < best.peak) best = { record, peak };
    }
    return best?.record ?? null;
  }

  // ---------------------------------------------------------------------------
  // Internals — adding
  // ---------------------------------------------------------------------------

  private onAddPhase(adding: AddInProgress, phase: ClaudeLoginPhase): void {
    if (this.adding !== adding) return;
    switch (phase.phase) {
      case 'starting':
        this.setAddPhase({ phase: 'starting' });
        break;
      case 'awaiting-code':
        this.setAddPhase({ phase: 'awaiting-code', url: phase.url, error: phase.error });
        break;
      case 'verifying':
        this.setAddPhase({ phase: 'verifying', url: phase.url });
        break;
      case 'failed':
        this.abandonAdd();
        this.setAddPhase({ phase: 'failed', error: phase.error });
        break;
      case 'done':
        void this.completeAdd(adding);
        break;
      case 'idle':
        break;
    }
  }

  /** The CLI signed the staging dir in: identify the account and take it into the pool. */
  private async completeAdd(adding: AddInProgress): Promise<void> {
    try {
      const outcome = await this.serial(() => this.adopt(adding));
      if (this.adding !== adding) return;
      this.adding = null;
      this.deps.vault.discardStaging(adding.staging.root);
      this.setAddPhase({ phase: 'done', accountId: outcome.id, email: outcome.email });
    } catch (err) {
      if (this.adding !== adding) return;
      this.abandonAdd();
      this.setAddPhase({ phase: 'failed', error: errorMessage(err) });
    }
  }

  private async adopt(adding: AddInProgress): Promise<ClaudeAccountRecord> {
    const staged = adding.staging.location;
    const bytes = readCredentialBytes(staged);
    const credential = parsePlanCredential(bytes);
    if (!bytes || !credential) throw new Error('The sign-in finished without a Claude plan credential.');
    const profile = await this.deps.api.profile(credential.accessToken);
    if (profile.kind !== 'ok') {
      throw new Error(`Signed in, but Anthropic would not say which account it is (${profile.kind === 'error' ? profile.message : profile.kind}).`);
    }
    const identity = profile.value;
    await this.reconcileLive();
    let record = this.records.find((r) => sameIdentity(r, identity)) ?? null;
    if (record && record.id === this.activeId) {
      // A fresh sign-in to the live account replaces the live credential.
      const live = this.deps.live;
      await withCliLocks(credentialLocks(live.configDir), () => {
        writeCredentialBytes(live, bytes);
        this.liveSignature = credentialSignature(live);
      });
      this.deps.vault.replaceConfigDir(record.id, staged.configDir);
    } else if (record) {
      this.deps.vault.replaceConfigDir(record.id, staged.configDir);
    } else {
      record = this.deps.vault.create(identity, credential.subscriptionType, staged.configDir);
      this.log('info', `Claude account added: ${identity.email}`, { accountId: record.id });
    }
    record = this.deps.vault.update(record.id, identity, credential.subscriptionType);
    this.records = this.deps.vault.list();
    const rt = this.rt(record.id);
    rt.health = 'unknown';
    rt.healthDetail = null;
    rt.failures = 0;
    rt.nextPollAt = this.now();
    // A workspace with no Claude sign-in at all starts on the account just added.
    if (this.activeId === null && this.liveUnmanaged === 'none') await this.switchTo(record.id, 'manual', null);
    this.changed();
    return record;
  }

  private abandonAdd(): void {
    const adding = this.adding;
    if (!adding) return;
    this.adding = null;
    adding.login.removeAllListeners('change');
    adding.login.cancel();
    this.deps.vault.discardStaging(adding.staging.root);
  }

  private setAddPhase(phase: ClaudeAccountAddPhase): ClaudeAccountAddPhase {
    this.addPhase = phase;
    this.changed();
    return phase;
  }

  // ---------------------------------------------------------------------------
  // Plumbing
  // ---------------------------------------------------------------------------

  private rt(accountId: string): AccountRuntime {
    let rt = this.runtime.get(accountId);
    if (!rt) {
      rt = { health: 'unknown', healthDetail: null, windows: [], usageReadAt: null, nextPollAt: 0, failures: 0, polling: null };
      this.runtime.set(accountId, rt);
    }
    return rt;
  }

  /** Run `fn` after every earlier serial call has settled. */
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private changed(): void {
    this.emit('change');
  }

  private log(level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void {
    if (this.deps.log) this.deps.log(level, message, meta);
    else console[level === 'info' ? 'log' : level](`[ClaudeAccounts] ${message}`);
  }
}
