import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldCheck, AlertTriangle, Loader2 } from 'lucide-react';
import { authedFetch } from '@runhq/ui';
import { API_URL } from '@/lib/env';
import { IpAllowlistCard } from './network/IpAllowlistCard';
import { SettingsSection } from './settings/SettingsSection';
import { StatusChip, Switch } from './users/crmControls';
import { Notice } from '../pages/settingsShell';

interface Props {
  serverId: string | null;
}

interface ServerMfaStatus {
  requireMfa: boolean;
  requireMfaEnforcedAt: string | null;
  totalMembers: number;
  membersWithMfa: number;
  membersWithout?: Array<{ userId: string; email: string | null; name: string | null }>;
}

export function ServerSecuritySection({ serverId }: Props) {
  const { t } = useTranslation('settings');
  const [status, setStatus] = useState<ServerMfaStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    if (!serverId) return;
    setLoading(true); setError('');
    try {
      const res = await authedFetch(`${API_URL}/api/servers/${serverId}/mfa-status`);
      if (!res.ok) throw new Error((await res.json()).error || 'Failed to load MFA status');
      setStatus(await res.json());
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, [serverId]);

  async function toggle(next: boolean) {
    if (!serverId) return;
    setSaving(true); setError('');
    try {
      const res = await authedFetch(`${API_URL}/api/servers/${serverId}/security`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requireMfa: next }),
      });
      if (!res.ok) throw new Error((await res.json()).error || 'Failed');
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return <Notice loading />;
  }
  if (!status) {
    return <Notice role="alert">{error || 'Failed to load'}</Notice>;
  }

  const canManage = status.membersWithout !== undefined;

  // The settings page names the section (title + purpose); these are its cards.
  return (
    <div className="space-y-5">
      <SettingsSection
        title={t('twoFactorSectionTitle')}
        badge={<StatusChip tone={status.requireMfa ? 'good' : 'neutral'}>{status.requireMfa ? t('on') : t('off')}</StatusChip>}
      >
        {error && <p className="text-xs text-rose-300" role="alert">{error}</p>}
        {canManage ? (
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <span className="text-sm text-slate-200">{t('serverRequireMfaToggle')}</span>
              <p className="mt-0.5 text-xs text-slate-400">{t('serverRequireMfaDesc')}</p>
            </div>
            <span className="flex items-center gap-2 pt-0.5">
              {saving && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
              <Switch on={status.requireMfa} disabled={saving} label={t('serverRequireMfaToggle')} onToggle={() => toggle(!status.requireMfa)} />
            </span>
          </div>
        ) : (
          <p className="text-sm text-slate-300">{status.requireMfa ? t('serverRequireMfaOn') : t('serverRequireMfaOff')}</p>
        )}

        {status.requireMfa && status.requireMfaEnforcedAt && (
          <p className="text-xs text-slate-400">
            {t('serverMfaEnforcedSince', { date: new Date(status.requireMfaEnforcedAt).toLocaleDateString() })}
          </p>
        )}

        <div className="border-t border-slate-700/70 pt-4">
          <p className="text-sm text-slate-200">{t('serverMfaAdoption')}</p>
          <p className="mt-0.5 text-xs text-slate-400">
            {t('serverMfaAdoptionCount', { withMfa: status.membersWithMfa, total: status.totalMembers })}
          </p>
          {canManage && status.membersWithout && status.membersWithout.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-blue-300 hover:text-blue-200">
                {t('serverMfaMembersWithout', { count: status.membersWithout.length })}
              </summary>
              <ul className="mt-2 space-y-1 text-sm text-slate-300">
                {status.membersWithout.map((m) => (
                  <li key={m.userId}>{m.name || m.email || m.userId}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      </SettingsSection>

      {serverId && <IpAllowlistCard serverId={serverId} />}
    </div>
  );
}
