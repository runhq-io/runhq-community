import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, LocateFixed, Plus, X } from 'lucide-react';
import { SettingsSection } from '../settings/SettingsSection';
import { PRIMARY_BUTTON, SECONDARY_BUTTON, Switch } from '../users/crmControls';
import {
  MAX_IP_ALLOWLIST_LABEL_LENGTH,
  ipMatchesAny,
  normalizeIp,
  parseCidr,
} from '@runhq/server-protocol';
import {
  addIpAllowlistEntry,
  fetchMyIp,
  getIpAllowlist,
  removeIpAllowlistEntry,
  revokeIpBypassGrant,
  setIpAllowlistEnabled,
  useConnectionStore,
  type AllowlistSettings,
  type NetworkPolicyEvent,
} from '@runhq/ui';

/**
 * Workspace settings → Security → IP allowlist.
 *
 * Admins: an on/off switch, the approved addresses, an add row whose
 * "Use my current IP" fills in the address RunHQ sees, active emergency
 * bypasses, and recent activity. Members: one line — on/off and whether their
 * own address is covered.
 *
 * Also shows the address the WORKSPACE MACHINE sees when it differs from
 * RunHQ's (an IPv6 path to the machine where the API saw IPv4): an allowlist
 * that covers only one of them cuts its own admin off from the machine.
 */
export function IpAllowlistCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation('network');
  const [settings, setSettings] = useState<AllowlistSettings | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [addressError, setAddressError] = useState('');
  const workspaceIp = useWorkspaceSeenIp(serverId);

  const load = useCallback(async () => {
    try {
      setSettings(await getIpAllowlist(serverId));
      setLoadError('');
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [serverId]);

  useEffect(() => { void load(); }, [load]);

  /** One mutation at a time; any refusal (WOULD_LOCK_YOU_OUT, EMPTY_ALLOWLIST, …) shows inline. */
  async function mutate(key: string, fn: () => Promise<unknown>): Promise<boolean> {
    setBusy(key);
    setError('');
    try {
      await fn();
      await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function add(e: FormEvent) {
    e.preventDefault();
    const parsed = parseCidr(address);
    if (!parsed.ok) { setAddressError(parsed.error); return; }
    setAddressError('');
    const added = await mutate('add', () => addIpAllowlistEntry(serverId, parsed.canonical, label.trim() || null));
    if (added) { setAddress(''); setLabel(''); }
  }

  async function fillMyIp() {
    setBusy('whoami');
    setAddressError('');
    try {
      const ip = await fetchMyIp();
      if (ip) setAddress(ip);
      else setAddressError(t('whoamiFailed'));
    } catch {
      setAddressError(t('whoamiFailed'));
    } finally {
      setBusy(null);
    }
  }

  if (!settings) {
    return (
      <SettingsSection title={t('allowlistTitle')}>
        {loadError
          ? <p className="text-xs text-rose-300">{loadError}</p>
          : <Loader2 className="w-4 h-4 animate-spin text-slate-400" />}
      </SettingsSection>
    );
  }

  const entries = settings.entries.map((e) => e.cidr);
  const yourLine = settings.yourIp
    ? t(settings.yourIpAllowed ? 'statusAllowed' : 'statusNotListed', { ip: settings.yourIp })
    : t('statusUnknown');

  if (!settings.canManage) {
    return (
      <SettingsSection title={t('allowlistTitle')}>
        <p className="text-sm text-slate-300" data-testid="ip-allowlist-member-line">
          {!settings.enabled
            ? t('memberOff')
            : settings.yourIp
              ? t(settings.yourIpAllowed ? 'memberOn' : 'memberOnBlocked', { ip: settings.yourIp })
              : t('statusUnknown')}
        </p>
      </SettingsSection>
    );
  }

  // The machine's view of this device, when it is a different address.
  const machineIp = workspaceIp && normalizeIp(workspaceIp) !== normalizeIp(settings.yourIp ?? '') ? workspaceIp : null;
  const machineIpAllowed = machineIp ? ipMatchesAny(machineIp, entries) : true;

  /**
   * Turning the allowlist on is ONE action: whatever address(es) this admin is
   * connecting from — RunHQ's view and, when different, the workspace
   * machine's — are added first, so the switch never answers "add an address
   * first" and never cuts off the person flipping it. The server still checks
   * every step (lockout guard, validation).
   */
  async function turnOn(): Promise<void> {
    const own = [settings!.yourIpAllowed ? null : settings!.yourIp, machineIpAllowed ? null : machineIp]
      .filter((ip): ip is string => !!ip);
    for (const ip of own) await addIpAllowlistEntry(serverId, ip, t('thisDevice'));
    await setIpAllowlistEnabled(serverId, true);
  }

  return (
    <SettingsSection
      title={t('allowlistTitle')}
      action={
        <span className={busy === 'toggle' ? 'cursor-wait opacity-60' : undefined} aria-busy={busy === 'toggle'}>
          <Switch
            on={settings.enabled}
            label={t('allowlistToggle')}
            disabled={busy !== null}
            onToggle={() => void mutate('toggle', () => (settings.enabled ? setIpAllowlistEnabled(serverId, false) : turnOn()))}
          />
        </span>
      }
    >
      <div className="space-y-1 text-xs">
        <StatusLine ok={settings.yourIpAllowed} text={yourLine} />
        {machineIp && (
          <div className="flex items-center gap-2">
            <StatusLine
              ok={machineIpAllowed}
              text={t(machineIpAllowed ? 'workspaceSeesAllowed' : 'workspaceSeesNotListed', { ip: machineIp })}
            />
            {!machineIpAllowed && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void mutate('addMachineIp', () => addIpAllowlistEntry(serverId, machineIp, null))}
                className="inline-flex items-center gap-1 rounded-md border border-slate-600 px-2 py-0.5 text-xs font-medium text-slate-200 hover:bg-slate-700/60 disabled:opacity-60"
              >
                <Plus className="w-3 h-3" /> {t('add')}
              </button>
            )}
          </div>
        )}
      </div>

      {error && <p className="text-xs text-rose-300" role="alert">{error}</p>}

      <ul className="divide-y divide-slate-700/60 rounded-lg border border-slate-700/70">
        {settings.entries.length === 0 && (
          <li className="px-3.5 py-2.5 text-sm text-slate-400">{t('noEntries')}</li>
        )}
        {settings.entries.map((entry) => (
          <li key={entry.id} className="flex items-center gap-3 px-3.5 py-2.5">
            <span className="font-mono text-sm text-slate-100">{entry.cidr}</span>
            {entry.label && <span className="min-w-0 truncate text-xs text-slate-400">{entry.label}</span>}
            <button
              type="button"
              aria-label={t('remove', { cidr: entry.cidr })}
              disabled={busy !== null}
              onClick={() => void mutate(`remove:${entry.id}`, () => removeIpAllowlistEntry(serverId, entry.id))}
              className="ml-auto rounded-md p-1 text-slate-400 hover:bg-slate-700/60 hover:text-slate-100 disabled:opacity-40"
            >
              {busy === `remove:${entry.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />}
            </button>
          </li>
        ))}
      </ul>

      <form onSubmit={add} className="space-y-1.5" noValidate>
        <div className="flex flex-wrap gap-2">
          <input
            value={address}
            onChange={(e) => { setAddress(e.target.value); setAddressError(''); }}
            placeholder={t('addressPlaceholder')}
            aria-label={t('addressPlaceholder')}
            aria-invalid={addressError !== ''}
            spellCheck={false}
            autoCapitalize="off"
            className={`h-9 min-w-[10rem] flex-[2] rounded-lg border bg-slate-900 px-3 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none ${addressError ? 'border-rose-400' : 'border-slate-600 focus:border-blue-300'}`}
          />
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={t('labelPlaceholder')}
            aria-label={t('labelPlaceholder')}
            maxLength={MAX_IP_ALLOWLIST_LABEL_LENGTH}
            className="h-9 min-w-[8rem] flex-1 rounded-lg border border-slate-600 bg-slate-900 px-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
          />
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => void fillMyIp()}
            disabled={busy !== null}
            className={SECONDARY_BUTTON}
          >
            {busy === 'whoami' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LocateFixed className="h-3.5 w-3.5" />}
            {t('useMyIp')}
          </button>
          <button
            type="submit"
            disabled={busy !== null || !address.trim()}
            className={`${PRIMARY_BUTTON} ml-auto`}
          >
            {busy === 'add' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {t('add')}
          </button>
        </div>
        {addressError && <p className="text-xs text-rose-300" role="alert">{addressError}</p>}
      </form>

      {settings.activeBypasses.length > 0 && (
        <div>
          <h4 className="mb-1.5 text-xs font-medium text-slate-400">{t('bypassesTitle')}</h4>
          <ul className="space-y-1">
            {settings.activeBypasses.map((grant) => (
              <li key={grant.id} className="flex items-center gap-2 text-xs text-slate-300">
                <span className="min-w-0 truncate">{grant.user.email ?? grant.user.name ?? grant.user.id}</span>
                <span className="font-mono text-slate-400">{grant.ip}</span>
                <span className="text-slate-400">{t('bypassUntil', { time: formatTime(grant.expiresAt) })}</span>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void mutate(`revoke:${grant.id}`, () => revokeIpBypassGrant(grant.id))}
                  className="ml-auto rounded-md px-2 py-0.5 text-rose-300 hover:bg-rose-500/10 disabled:opacity-60"
                >
                  {t('revoke')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {settings.recentEvents.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-slate-400 hover:text-slate-200">{t('activityTitle')}</summary>
          <ul className="mt-2 space-y-1">
            {settings.recentEvents.map((event) => <EventLine key={event.id} event={event} />)}
          </ul>
        </details>
      )}
    </SettingsSection>
  );
}

function StatusLine({ ok, text }: { ok: boolean; text: string }) {
  return (
    <p className="flex items-center gap-2 text-slate-400">
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${ok ? 'bg-emerald-300' : 'bg-amber-300'}`} />
      <span>{text}</span>
    </p>
  );
}

function EventLine({ event }: { event: NetworkPolicyEvent }) {
  const { t } = useTranslation('network');
  const cidr = typeof event.detail.cidr === 'string' ? event.detail.cidr : '';
  const who = event.subject?.email ?? event.actor?.email ?? null;
  return (
    <li className="flex flex-wrap gap-x-2 text-slate-400">
      <span className="text-slate-400 tabular-nums">{formatTime(event.createdAt)}</span>
      <span className="text-slate-200">{t(`event.${event.action.replace('.', '_')}`, { cidr })}</span>
      {who && <span>{who}</span>}
      {event.ip && <span className="font-mono text-slate-400">{event.ip}</span>}
    </li>
  );
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/**
 * The client address as the connected workspace machine sees it — only when
 * this page is about the workspace we are connected to (the only machine we
 * can ask). Null otherwise, or when the machine cannot say.
 */
function useWorkspaceSeenIp(serverId: string): string | null {
  const connectedHere = useConnectionStore((s) => s.connected && s.serverId === serverId);
  const [ip, setIp] = useState<string | null>(null);
  useEffect(() => {
    if (!connectedHere) { setIp(null); return; }
    let cancelled = false;
    void window.server?.network?.whoami?.().then((seen: { ip: string | null } | null) => {
      if (!cancelled) setIp(seen?.ip ?? null);
    });
    return () => { cancelled = true; };
  }, [connectedHere, serverId]);
  return ip;
}
