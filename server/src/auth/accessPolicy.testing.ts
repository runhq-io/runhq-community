/**
 * An `AccessPolicy` a test restricts by hand, for the surfaces that only care
 * about the contract — how a socket or route reacts when the policy refuses
 * its address or signs its holder out — not about which edition's policy
 * decided it. The cloud's real allowlist is tested in ee/auth/.
 */
import { EventEmitter } from 'node:events';
import { IP_NOT_ALLOWED, type IpNotAllowedBody } from '@runhq/server-protocol';
import { MemberSignOuts, type AccessPolicy, type NetworkCredential, type SessionSource } from './accessPolicy.js';
import type { AuthNetworkContext } from './clientIp.js';

export class ScriptedAccessPolicy implements AccessPolicy {
  private readonly events = new EventEmitter<{ change: [] }>();
  private readonly signOuts = new MemberSignOuts(() => this.events.emit('change'));
  /** The addresses still admitted; null admits every address. */
  private admitted: ReadonlySet<string | null> | null = null;

  /** Admit only `ips` from now on (an address never resolved is `null`), and re-judge open connections. */
  restrictTo(ips: ReadonlyArray<string | null>): void {
    this.admitted = new Set(ips);
    this.events.emit('change');
  }

  signedOut(credential: NetworkCredential): boolean {
    return this.signOuts.signedOut(credential);
  }

  addressRefusal(_credential: NetworkCredential, ctx: AuthNetworkContext): IpNotAllowedBody | null {
    if (!this.admitted || this.admitted.has(ctx.clientIp)) return null;
    return { error: IP_NOT_ALLOWED, ip: ctx.clientIp, workspaces: [{ id: 'ws_1', name: 'Acme' }] };
  }

  revokeMembers(userIds: readonly string[], atMs: number = Date.now()): void {
    if (this.signOuts.revoke(userIds, atMs)) this.events.emit('change');
  }

  addSessionSource(source: SessionSource): void {
    this.signOuts.addSessionSource(source);
  }

  whenSynced(): Promise<void> {
    return Promise.resolve();
  }

  onChange(listener: () => void): () => void {
    this.events.on('change', listener);
    return () => this.events.off('change', listener);
  }
}
