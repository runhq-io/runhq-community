/**
 * The agent sandbox's egress proxy: one AllowlistProxy for the whole server,
 * listening on a unix socket (bubblewrap runs reach it through a socket bound
 * into their private network namespace — netBridge.ts) and on a loopback TCP
 * port (Seatbelt runs, which have no network namespace; their profile allows
 * exactly this port).
 *
 * Each confined run gets its own proxy credential, minted here and handed to
 * the sandbox as `HTTPS_PROXY=http://<user>:<password>@…`. The credential is
 * self-verifying (an HMAC under a per-boot key), names the project and run,
 * and selects that project's allowlist (egressAllowlist.ts). A host off the
 * allowlist goes to the approval gate when the edition asks for it
 * (EgressPolicy.unknownHost = 'approve'); "allow always" adds it to the
 * project's approved hosts. Without a credential — or with a forged one —
 * the proxy answers 407, so another local process can't use it as an open
 * relay.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EgressPolicy } from '../../edition/agentSafety.js';
import { AllowlistProxy, type EgressClientPolicy, type ProxyCredentials } from '../prPreview/AllowlistProxy.js';
import type { NetworkConfinement } from './confinementSpec.js';
import type { ApprovalGate } from '../agentSafety/approvalGate.js';

export interface EgressProxyDeps {
  policy: EgressPolicy;
  /** Directory for the proxy socket (created 0700): `<dataDir>/egress`. */
  socketDir: string;
  /** The project's full allowlist (projectEgressAllowlist with its git remotes, model endpoints, approved hosts). */
  allowlistFor: (projectId: string) => readonly string[];
  /** The host's loopback ports the project's runs reach as their own (its model gateways on this machine). */
  loopbackPortsFor?: (projectId: string) => readonly number[];
  /** Persist a host the owner approved for good. */
  approveHostForProject?: (projectId: string, host: string) => void;
  /** Where a person answers "may this run reach <host>?". Required when policy.unknownHost is 'approve'. */
  approvals?: ApprovalGate;
}

interface RunIdentity {
  projectId: string;
  jobId: string | null;
}

const USER_PREFIX = 'runhq';

function encodeUser(id: RunIdentity): string {
  const job = id.jobId ?? '';
  return `${USER_PREFIX}.${Buffer.from(id.projectId).toString('base64url')}.${Buffer.from(job).toString('base64url')}`;
}

function decodeUser(user: string): RunIdentity | null {
  const parts = user.split('.');
  if (parts.length !== 3 || parts[0] !== USER_PREFIX) return null;
  const projectId = Buffer.from(parts[1], 'base64url').toString('utf8');
  const jobId = Buffer.from(parts[2], 'base64url').toString('utf8');
  if (!projectId) return null;
  return { projectId, jobId: jobId || null };
}

export class EgressProxy {
  private readonly key = randomBytes(32);
  private readonly proxy: AllowlistProxy;
  private started: { socketPath: string; tcpPort: number } | null = null;

  constructor(private readonly deps: EgressProxyDeps) {
    if (deps.policy.unknownHost === 'approve' && !deps.approvals) {
      throw new Error('EgressProxy: policy asks for approval of unknown hosts, but no approval gate was given');
    }
    this.proxy = new AllowlistProxy({ authorize: (c) => this.authorize(c) });
  }

  /** Start listening. Call once at boot, before any confined run is spawned. */
  async start(): Promise<{ socketPath: string; tcpPort: number }> {
    if (this.started) return this.started;
    fs.mkdirSync(this.deps.socketDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.deps.socketDir, 0o700);
    const socketPath = path.join(this.deps.socketDir, 'proxy.sock');
    await this.proxy.listenUnix(socketPath);
    const tcpPort = await this.proxy.listen('127.0.0.1', 0);
    this.started = { socketPath, tcpPort };
    return this.started;
  }

  async close(): Promise<void> {
    await this.proxy.close();
    this.started = null;
  }

  private mac(user: string): string {
    return createHmac('sha256', this.key).update(user).digest('base64url');
  }

  /** The network confinement for one confined run of `projectId` (and `jobId`). */
  networkFor(projectId: string, jobId: string | null): NetworkConfinement {
    if (!this.started) throw new Error('EgressProxy.networkFor before start()');
    const proxyUser = encodeUser({ projectId, jobId });
    return {
      mode: 'proxy',
      proxyUser,
      proxyPassword: this.mac(proxyUser),
      socketPath: this.started.socketPath,
      tcpPort: this.started.tcpPort,
      loopbackPorts: [...(this.deps.loopbackPortsFor?.(projectId) ?? [])],
    };
  }

  private authorize(credentials: ProxyCredentials | null): EgressClientPolicy | null {
    if (!credentials) return null;
    const expected = Buffer.from(this.mac(credentials.user));
    const given = Buffer.from(credentials.password);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    const identity = decodeUser(credentials.user);
    if (!identity) return null;
    const allow = this.deps.allowlistFor(identity.projectId);
    const loopbackPorts = this.deps.loopbackPortsFor?.(identity.projectId) ?? [];
    if (this.deps.policy.unknownHost !== 'approve' || !this.deps.approvals) return { allow, loopbackPorts };
    const approvals = this.deps.approvals;
    return {
      allow,
      loopbackPorts,
      onUnknownHost: async (host, port) => {
        const decision = await approvals.request({
          kind: 'egress-host',
          projectId: identity.projectId,
          jobId: identity.jobId,
          subject: `${host}:${port}`,
          summary: `Let this job reach ${host}? It is not on the project's network allowlist.`,
          offerAlways: true,
        });
        if (decision === 'allowAlways') this.deps.approveHostForProject?.(identity.projectId, host);
        return decision === 'allow' || decision === 'allowAlways';
      },
    };
  }
}
