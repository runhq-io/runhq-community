/**
 * Workspace IP allowlist — the admin API.
 *
 * Shapes mirror `AllowlistSettings` & co. in the RunHQ cloud API.
 */
import { platform } from '../platform';
import { authedFetch } from '../lib/authedFetch';

export interface AllowlistEntry {
  id: string;
  cidr: string;
  label: string | null;
  createdAt: string;
  createdBy: { id: string; email: string | null; name: string | null } | null;
}

export interface BypassGrant {
  id: string;
  user: { id: string; email: string | null; name: string | null };
  ip: string;
  method: string;
  createdAt: string;
  expiresAt: string;
}

export type NetworkPolicyAction =
  | 'allowlist.enabled'
  | 'allowlist.disabled'
  | 'allowlist.entry_added'
  | 'allowlist.entry_removed'
  | 'access.blocked'
  | 'bypass.offered'
  | 'bypass.failed'
  | 'bypass.granted'
  | 'bypass.revoked'
  | 'mfa.enrolled_via_email';

export interface NetworkPolicyEvent {
  id: string;
  action: NetworkPolicyAction;
  ip: string | null;
  actor: { id: string; email: string | null } | null;
  subject: { id: string; email: string | null } | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface AllowlistSettings {
  enabled: boolean;
  enabledAt: string | null;
  /** Empty for members: the ranges are for the admins who manage them. */
  entries: AllowlistEntry[];
  /** This request's address as RunHQ sees it. */
  yourIp: string | null;
  yourIpAllowed: boolean;
  canManage: boolean;
  activeBypasses: BypassGrant[];
  recentEvents: NetworkPolicyEvent[];
}

export type AllowlistErrorCode =
  | 'INVALID_ENTRY'
  | 'DUPLICATE_ENTRY'
  | 'TOO_MANY_ENTRIES'
  | 'EMPTY_ALLOWLIST'
  | 'WOULD_LOCK_YOU_OUT'
  | 'NOT_FOUND';

/** A refused allowlist change. `message` is written for the admin; `ip` comes with WOULD_LOCK_YOU_OUT. */
export class AllowlistError extends Error {
  constructor(
    message: string,
    readonly code: AllowlistErrorCode | null,
    readonly status: number,
    readonly ip?: string | null,
  ) {
    super(message);
    this.name = 'AllowlistError';
  }
}

function api(path: string): string {
  return `${platform().env.apiUrl}${path}`;
}

async function failure(res: Response, fallback: string): Promise<AllowlistError> {
  const body = await res.json().catch(() => ({})) as { error?: unknown; code?: unknown; ip?: unknown };
  return new AllowlistError(
    typeof body.error === 'string' && body.error ? body.error : fallback,
    typeof body.code === 'string' ? body.code as AllowlistErrorCode : null,
    res.status,
    typeof body.ip === 'string' ? body.ip : null,
  );
}

async function send(path: string, init: RequestInit, fallback: string): Promise<Response> {
  const res = await authedFetch(api(path), {
    ...init,
    headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  if (!res.ok) throw await failure(res, fallback);
  return res;
}

export async function getIpAllowlist(serverId: string): Promise<AllowlistSettings> {
  const res = await send(`/api/servers/${encodeURIComponent(serverId)}/ip-allowlist`, {}, 'Could not load the IP allowlist');
  return res.json();
}

export async function setIpAllowlistEnabled(serverId: string, enabled: boolean): Promise<void> {
  await send(
    `/api/servers/${encodeURIComponent(serverId)}/ip-allowlist`,
    { method: 'PATCH', body: JSON.stringify({ enabled }) },
    enabled ? 'Could not turn the allowlist on' : 'Could not turn the allowlist off',
  );
}

export async function addIpAllowlistEntry(serverId: string, cidr: string, label: string | null): Promise<AllowlistEntry> {
  const res = await send(
    `/api/servers/${encodeURIComponent(serverId)}/ip-allowlist/entries`,
    { method: 'POST', body: JSON.stringify(label ? { cidr, label } : { cidr }) },
    'Could not add the address',
  );
  return (await res.json()).entry;
}

export async function removeIpAllowlistEntry(serverId: string, entryId: string): Promise<void> {
  await send(
    `/api/servers/${encodeURIComponent(serverId)}/ip-allowlist/entries/${encodeURIComponent(entryId)}`,
    { method: 'DELETE' },
    'Could not remove the address',
  );
}

export async function revokeIpBypassGrant(grantId: string): Promise<void> {
  await send(`/api/ip-bypass-grants/${encodeURIComponent(grantId)}`, { method: 'DELETE' }, 'Could not revoke the bypass');
}

/** This device's address as RunHQ sees it — what "Use my current IP" fills in. Public, unauthenticated. */
export async function fetchMyIp(): Promise<string | null> {
  const res = await fetch(api('/api/network/whoami'), { cache: 'no-store' });
  if (!res.ok) throw new Error(`whoami failed: ${res.status}`);
  const body = await res.json() as { ip?: unknown };
  return typeof body.ip === 'string' && body.ip ? body.ip : null;
}
