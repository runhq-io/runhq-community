/**
 * Who may still use a credential that authenticated, and from where — the
 * contract every auth mode, socket and gate judges against, whatever edition
 * supplies it (`ServerEdition.createNetworkAccess`):
 *
 *   - cloud: `WorkspaceNetworkPolicy` (ee/auth/networkPolicy.ts) — the
 *     workspace's IP allowlist and admin bypasses pushed by RunHQ's API, its
 *     members' sign-out-all cutoffs, and this server's departed members;
 *   - Community: `LocalAccessPolicy` (./localAccessPolicy.ts) — no address
 *     restriction; departed members, and the sessions local accounts end.
 *
 * Both share `MemberSignOuts` below, so "this person's sessions are over"
 * means the same thing in every edition: refused on the next request, and
 * every open socket closed by `NetworkSessionRegistry` (./networkSessions.ts).
 */
import { IP_NOT_ALLOWED, networkClaimAllows, type IpNotAllowedBody, type WorkspaceNetworkClaim } from '@runhq/server-protocol';
import type { AuthNetworkContext } from './clientIp.js';

/** What a credential refused by a sign-out is told, on every surface. */
export const SIGNED_OUT_ERROR = 'Signed out of all devices — sign in again';

/**
 * How long a departed member's cutoff is kept: longer than any session token
 * lives (24 hours), after which nothing issued before it can still be presented.
 */
export const DEPARTED_CUTOFF_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The network-relevant facts of a credential that authenticated: whose it is,
 * the allowlist snapshot it carries, and whether the BE minted it for itself.
 * Kept on long-lived connections so they can be re-judged when the policy
 * changes. `userId` null is a credential with no person behind it (a staff
 * preview token, a public preview port).
 */
export interface NetworkCredential {
  userId: string | null;
  net?: WorkspaceNetworkClaim;
  beInternal?: boolean;
  /**
   * When the person's session behind it was issued (epoch ms) — the session
   * token's own, inherited by credentials derived from it. Judged against
   * sign-out cutoffs (`AccessPolicy.signedOut`).
   */
  issuedAtMs?: number;
  /**
   * The server-side session behind it, where the auth mode keeps sessions
   * itself (Community's local accounts): ended there, the credential is
   * signed out here (`AccessPolicy.addSessionSource`).
   */
  sessionId?: string;
}

/**
 * An auth mode that keeps its sessions on this server (Community's local
 * accounts): which have ended (signed out, revoked, password changed), and a
 * signal when any do, so open sockets are re-judged at once.
 */
export interface SessionSource {
  ended(sessionId: string): boolean;
  onEnded(listener: () => void): void;
}

export interface AccessPolicy {
  /**
   * Whether the person behind `credential` was signed out after it was
   * issued. A credential with no person, or minted by the BE for itself, is
   * never signed out.
   */
  signedOut(credential: NetworkCredential): boolean;
  /**
   * Why `credential` may not be used from the address in `ctx` right now, or
   * null when it may. Only asked for external callers presenting a credential
   * not minted by the BE for itself (`credentialNetworkRefusal` settles those).
   */
  addressRefusal(credential: NetworkCredential, ctx: AuthNetworkContext, nowMs: number): IpNotAllowedBody | null;
  /** These members left: every session of theirs issued until `atMs` is signed out here. */
  revokeMembers(userIds: readonly string[], atMs?: number): void;
  /** Judge credentials carrying a `sessionId` by `source` too (see `SessionSource`). */
  addSessionSource(source: SessionSource): void;
  /** Resolves once the policy may be trusted for this boot (immediately where nothing remote feeds it). */
  whenSynced(): Promise<void>;
  /** Who may connect changed; returns the unsubscribe. */
  onChange(listener: () => void): () => void;
}

/**
 * Why a credential may not be used from `ctx` right now, or null when it may.
 * In-machine callers and BE-internal tokens are never restricted. With no
 * policy at all, a token's own `net` claim (the allowlist snapshot the BE
 * minted into it) still binds.
 */
export function credentialNetworkRefusal(
  policy: AccessPolicy | null,
  credential: NetworkCredential,
  ctx: AuthNetworkContext,
  nowMs: number,
): IpNotAllowedBody | null {
  if (ctx.internal || credential.beInternal) return null;
  if (policy) return policy.addressRefusal(credential, ctx, nowMs);
  if (credential.net && !networkClaimAllows(credential.net, ctx.clientIp, Math.floor(nowMs / 1000))) {
    return { error: IP_NOT_ALLOWED, ip: ctx.clientIp, workspaces: [] };
  }
  return null;
}

/** Same as `credentialNetworkRefusal`, as a predicate. */
export function credentialAllowedFrom(
  policy: AccessPolicy | null,
  credential: NetworkCredential,
  ctx: AuthNetworkContext,
  nowMs: number,
): boolean {
  return credentialNetworkRefusal(policy, credential, ctx, nowMs) === null;
}

export interface DepartedCutoff {
  userId: string;
  notBeforeMs: number;
}

/**
 * The sign-outs this server decides itself, for any `AccessPolicy`: members
 * who left the workspace (`DepartedMemberSessions`) and the session sources of
 * auth modes that keep their own sessions.
 */
export class MemberSignOuts {
  private departed = new Map<string, number>();
  private readonly sources: SessionSource[] = [];

  /** `changed` is told whenever a session source reports an ended session. */
  constructor(private readonly changed: () => void) {}

  /**
   * Signed out by a session source, or issued at or before the latest of its
   * holder's cutoffs (`extraCutoffMs`: one the caller holds, e.g. the BE's
   * sign-out-all). A credential whose issue time is unknown is judged signed
   * out once its holder has a cutoff — it cannot prove it came after, and a
   * cutoff is only held while such a credential could still be alive.
   */
  signedOut(credential: NetworkCredential, extraCutoffMs?: number): boolean {
    if (credential.userId === null || credential.beInternal) return false;
    const { sessionId } = credential;
    if (sessionId !== undefined && this.sources.some((source) => source.ended(sessionId))) return true;
    const cutoffs = [extraCutoffMs, this.departed.get(credential.userId)].filter((c): c is number => c !== undefined);
    if (cutoffs.length === 0) return false;
    return credential.issuedAtMs === undefined || credential.issuedAtMs <= Math.max(...cutoffs);
  }

  addSessionSource(source: SessionSource): void {
    this.sources.push(source);
    source.onEnded(this.changed);
  }

  /** Record departures at `atMs`, forgetting cutoffs past retention. False when there was nothing to record. */
  revoke(userIds: readonly string[], atMs: number): boolean {
    if (userIds.length === 0) return false;
    for (const userId of userIds) this.departed.set(userId, Math.max(this.departed.get(userId) ?? 0, atMs));
    for (const [userId, cutoff] of this.departed) {
      if (cutoff < atMs - DEPARTED_CUTOFF_RETENTION_MS) this.departed.delete(userId);
    }
    return true;
  }

  get hasDeparted(): boolean {
    return this.departed.size > 0;
  }

  departedCutoffs(): DepartedCutoff[] {
    return [...this.departed].map(([userId, notBeforeMs]) => ({ userId, notBeforeMs }));
  }

  restoreDeparted(cutoffs: readonly DepartedCutoff[]): void {
    this.departed = new Map(cutoffs.map((d) => [d.userId, d.notBeforeMs]));
  }
}
