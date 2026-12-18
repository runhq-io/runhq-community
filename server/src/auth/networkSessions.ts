/**
 * Long-lived connections the network policy must be able to take back.
 *
 * A request is judged once; a WebSocket lives for hours. A socket that opened
 * while its address was allowed — or on a bypass that has since expired, or
 * before an admin removed the range it came from — must not outlive that
 * decision. Every authenticated socket (the app's `/ws`, dictation, proxied
 * preview sockets) registers here with the address its ingress observed and
 * the credential it authenticated with, and is re-judged:
 *
 *   - whenever the live policy changes (push, pull), and
 *   - every 60 seconds, so a bypass or a token's `net` bypass expires on time
 *     even when nothing else changes.
 *
 * A refused connection is handed its refusal and closed by its own `refuse`
 * (each socket kind tells the client in its own protocol).
 *
 * The same policy carries each member's sign-out-all cutoff: a connection
 * whose credential was issued before its holder signed out of all devices is
 * closed by its own `signedOut`, whatever its address.
 *
 * The policy is the edition's `AccessPolicy` (./accessPolicy.ts): the cloud's
 * IP allowlist, or Community's local sign-outs, which never refuse an address.
 */
import type { IpNotAllowedBody } from '@runhq/server-protocol';
import type { AuthNetworkContext } from './clientIp.js';
import { credentialNetworkRefusal, type AccessPolicy, type NetworkCredential } from './accessPolicy.js';

export const NETWORK_RECHECK_INTERVAL_MS = 60_000;

export interface GuardedConnection {
  /** The address the connection's ingress resolved. Fixed for its lifetime. */
  network: AuthNetworkContext;
  /** Read at each re-check: a socket may swap its token (`auth:refresh`). */
  credential: () => NetworkCredential;
  /** Tell the client why and close. Called at most once (with `signedOut`). */
  refuse: (body: IpNotAllowedBody) => void;
  /** Its holder signed out of all devices: close. Called at most once (with `refuse`). */
  signedOut: () => void;
}

export class NetworkSessionRegistry {
  private readonly connections = new Set<GuardedConnection>();
  private timer: NodeJS.Timeout | null = null;
  private readonly onChange = () => this.recheckAll();
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly policy: AccessPolicy,
    private readonly now: () => number = Date.now,
  ) {}

  /** Begin re-judging on policy changes and on the periodic sweep. */
  start(intervalMs: number = NETWORK_RECHECK_INTERVAL_MS): void {
    if (this.timer) return;
    this.unsubscribe = this.policy.onChange(this.onChange);
    this.timer = setInterval(this.onChange, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Track a connection; returns its unregister. */
  register(connection: GuardedConnection): () => void {
    this.connections.add(connection);
    return () => {
      this.connections.delete(connection);
    };
  }

  get size(): number {
    return this.connections.size;
  }

  /** Re-judge every connection now; returns how many were refused. */
  recheckAll(): number {
    let refused = 0;
    const nowMs = this.now();
    let signedOut = 0;
    for (const connection of [...this.connections]) {
      let verdict: { signedOut: true } | { body: IpNotAllowedBody } | null;
      try {
        const credential = connection.credential();
        if (this.policy.signedOut(credential)) {
          verdict = { signedOut: true };
        } else {
          const body = credentialNetworkRefusal(this.policy, credential, connection.network, nowMs);
          verdict = body ? { body } : null;
        }
      } catch (err) {
        console.warn('[NetworkPolicy] re-check failed for a connection:', err);
        continue;
      }
      if (!verdict) continue;
      this.connections.delete(connection);
      refused++;
      try {
        if ('signedOut' in verdict) {
          signedOut++;
          connection.signedOut();
        } else {
          connection.refuse(verdict.body);
        }
      } catch (err) {
        console.warn('[NetworkPolicy] closing a refused connection failed:', err);
      }
    }
    if (refused > 0) {
      console.log(`[NetworkPolicy] closed ${refused} connection(s) the policy no longer allows (${signedOut} signed out)`);
    }
    return refused;
  }
}
