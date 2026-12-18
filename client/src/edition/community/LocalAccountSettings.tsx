/**
 * Community's account settings, in place of the cloud's (client/build-config/
 * edition.ts maps `src/pages/Settings.tsx` here): the local account, its
 * password and sessions, the server's people for an owner or admin, the
 * theme, and what this install is. Same props as the cloud page (the
 * shared AccountSettingsPageProps; stubs.contract.test.ts holds the two to
 * it), so the standalone `/settings` route and the server home's sections
 * render it unchanged.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuthStore, useServerCapability } from '@runhq/ui';
import {
  changeLocalPassword,
  deleteLocalAccount,
  listLocalAccounts,
  listLocalSessions,
  mayManageLocalAccounts,
  revokeLocalSession,
  updateLocalAccount,
  useLocalAuthStore,
  type LocalAccount,
  type LocalRole,
  type LocalSession,
} from '@runhq/ui/edition/localAuth';
import { useSingleServerStore } from '@runhq/ui/edition/singleServer';
import type { AccountSettingsPageProps, AccountSettingsSection } from '@/pages/accountSettingsSections';
import { InfoRow, Notice, SettingsPage, SettingsRail, SettingsShell, type RailGroup } from '@/pages/settingsShell';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { FormActions, FormRow, INPUT, Said, Select } from '@/components/settings/settingsForm';
import { QuietButton, SECONDARY_BUTTON, StatusChip } from '@/components/users/crmControls';
import { ThemeCards } from '@/components/ThemePicker';
import { UpgradeButton } from '@/components/edition/UpgradeLink';
import { LocalInviteForm } from './LocalInviteModal';

/** This page's sections. */
export type LocalSettingsSection = 'account' | 'security' | 'users' | 'appearance' | 'about';

/** Where a cloud account-settings section (a server-home URL) lands here. */
export function localSectionFor(section: AccountSettingsSection | undefined): LocalSettingsSection {
  switch (section) {
    case 'security':
      return 'security';
    case 'appearance':
      return 'appearance';
    case 'about':
      return 'about';
    default:
      return 'account';
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function when(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

const AccountSection: React.FC = () => {
  const { t } = useTranslation('community');
  const user = useLocalAuthStore((s) => s.state?.user ?? null);
  const logout = useAuthStore((s) => s.logout);
  if (!user) return null;
  return (
    <SettingsSection>
      <InfoRow label={t('name')}>{user.name}</InfoRow>
      <InfoRow label={t('email')}>{user.email}</InfoRow>
      <InfoRow label={t('role')}>{t(`role_${user.role}`)}</InfoRow>
      <FormActions>
        <button type="button" className={SECONDARY_BUTTON} onClick={() => void logout()} data-testid="local-sign-out">
          {t('signOut')}
        </button>
      </FormActions>
    </SettingsSection>
  );
};

const PasswordCard: React.FC = () => {
  const { t } = useTranslation('community');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ error?: string; ok?: string }>({});
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setSaid({});
    changeLocalPassword({ currentPassword: current, newPassword: next })
      .then(() => {
        setCurrent('');
        setNext('');
        setSaid({ ok: t('passwordChanged') });
      })
      .catch((err: unknown) => setSaid({ error: errorText(err) }))
      .finally(() => setBusy(false));
  };
  return (
    <SettingsSection title={t('password')}>
      <form onSubmit={submit} className="space-y-4" data-testid="password-form">
        <FormRow label={t('currentPassword')} htmlFor="current-password">
          <input id="current-password" type="password" className={`${INPUT} w-full max-w-sm`} value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
        </FormRow>
        <FormRow label={t('newPassword')} htmlFor="new-password">
          <input id="new-password" type="password" className={`${INPUT} w-full max-w-sm`} value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" required />
        </FormRow>
        <FormActions>
          <button type="submit" className={SECONDARY_BUTTON} disabled={busy}>{t('changePassword')}</button>
          <Said error={said.error} ok={said.ok} />
        </FormActions>
      </form>
    </SettingsSection>
  );
};

const SessionsCard: React.FC = () => {
  const { t } = useTranslation('community');
  const [sessions, setSessions] = useState<LocalSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    listLocalSessions().then(setSessions, (err: unknown) => setError(errorText(err)));
  }, []);
  useEffect(load, [load]);
  const revoke = (id: string) => {
    revokeLocalSession(id).then(load, (err: unknown) => setError(errorText(err)));
  };
  return (
    <SettingsSection title={t('sessions')}>
      {error && <Said error={error} />}
      {!sessions && !error && <Notice loading />}
      {sessions && (
        <ul className="divide-y divide-slate-700/70" data-testid="sessions">
          {sessions.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
              <span className="min-w-0 flex-1 truncate text-slate-200" title={s.userAgent ?? undefined}>{s.userAgent || t('unknownDevice')}</span>
              {s.ip && <span className="font-mono text-xs text-slate-400">{s.ip}</span>}
              <span className="text-xs text-slate-400">{when(s.lastSeenAt ?? s.createdAt)}</span>
              {s.current ? (
                <StatusChip tone="good">{t('thisDevice')}</StatusChip>
              ) : (
                <QuietButton onClick={() => revoke(s.id)}>{t('signOutSession')}</QuietButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  );
};

const ASSIGNABLE_ROLES: readonly Exclude<LocalRole, 'owner'>[] = ['admin', 'member'];

const UsersSection: React.FC = () => {
  const { t } = useTranslation('community');
  const me = useLocalAuthStore((s) => s.state?.user ?? null);
  const [accounts, setAccounts] = useState<LocalAccount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    listLocalAccounts().then(setAccounts, (err: unknown) => setError(errorText(err)));
  }, []);
  useEffect(load, [load]);
  const act = (p: Promise<void>) => p.then(load, (err: unknown) => setError(errorText(err)));

  return (
    <>
      <SettingsSection title={t('people')}>
        {error && <Said error={error} />}
        {!accounts && !error && <Notice loading />}
        {accounts && (
          <ul className="divide-y divide-slate-700/70" data-testid="local-accounts">
            {accounts.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-slate-100">{a.name}</span>
                  <span className="block truncate text-xs text-slate-400">{a.email}</span>
                </span>
                {a.pending && <StatusChip tone="info">{t('invited')}</StatusChip>}
                {a.role === 'owner' || a.id === me?.id ? (
                  <span className="text-xs text-slate-400">{t(`role_${a.role}`)}</span>
                ) : (
                  <>
                    <Select
                      aria-label={t('role')}
                      value={a.role}
                      onChange={(e) => act(updateLocalAccount(a.id, { role: e.target.value as Exclude<LocalRole, 'owner'> }))}
                    >
                      {ASSIGNABLE_ROLES.map((r) => <option key={r} value={r}>{t(`role_${r}`)}</option>)}
                    </Select>
                    <QuietButton danger onClick={() => act(deleteLocalAccount(a.id))}>{t('remove')}</QuietButton>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </SettingsSection>
      <SettingsSection title={t('invite')}>
        <LocalInviteForm onInvited={load} />
      </SettingsSection>
      <SettingsSection title={t('teamsAndSso')}>
        <FormRow label={t('inviteTeam')}><UpgradeButton entry="invite_team" /></FormRow>
        <FormRow label={t('sso')}><UpgradeButton entry="sso" /></FormRow>
      </SettingsSection>
    </>
  );
};

const AboutSection: React.FC = () => {
  const { t } = useTranslation('community');
  const server = useSingleServerStore((s) => s.server);
  return (
    <SettingsSection>
      <InfoRow label={t('edition')}>{t('communityEdition')}</InfoRow>
      <InfoRow label={t('version')}><span className="font-mono">{server?.release ?? '—'}</span></InfoRow>
      <InfoRow label={t('server')}>{server?.name ?? '—'}</InfoRow>
      <FormActions><UpgradeButton entry="use_hosted" /></FormActions>
    </SettingsSection>
  );
};

export const Settings: React.FC<AccountSettingsPageProps> = ({ onBack, section: controlled }) => {
  const { t } = useTranslation('community');
  const me = useLocalAuthStore((s) => s.state?.user ?? null);
  const [chosen, setChosen] = useState<LocalSettingsSection>('account');
  const active = controlled ? localSectionFor(controlled) : chosen;
  // The server's people: an owner's or admin's, on a server whose edition keeps local accounts (/info capabilities).
  const localAccounts = useServerCapability('localAccounts');
  const manage = localAccounts && mayManageLocalAccounts(me);

  const titles: Record<LocalSettingsSection, string> = {
    account: t('account'),
    security: t('security'),
    users: t('users'),
    appearance: t('appearance'),
    about: t('about'),
  };
  const body: Record<LocalSettingsSection, React.ReactNode> = {
    account: <AccountSection />,
    security: <><PasswordCard /><SessionsCard /></>,
    users: manage ? <UsersSection /> : null,
    appearance: <SettingsSection><ThemeCards /></SettingsSection>,
    about: <AboutSection />,
  };
  const page = (
    <SettingsPage title={titles[active]} purpose="">
      {body[active]}
    </SettingsPage>
  );
  // A host that owns the section (the server home) gets the page alone.
  if (controlled) return page;

  const groups: RailGroup<LocalSettingsSection>[] = [
    {
      label: t('groupYou'),
      items: (['account', 'security', 'appearance'] as const).map((id) => ({ id, label: titles[id] })),
    },
    {
      label: t('groupServer'),
      items: ([...(manage ? ['users'] as const : []), 'about'] as const).map((id) => ({ id, label: titles[id] })),
    },
  ];
  return (
    // The parent tracks the visible height: the app's page area (below any
    // banner row), or the panel embedding this.
    <div className="h-full">
      <SettingsShell
        testId="local-settings"
        rail={
          <SettingsRail
            title={t('settings')}
            subtitle={me?.email}
            label={t('settings')}
            groups={groups}
            active={active}
            onSelect={setChosen}
            onBack={onBack}
          />
        }
      >
        {page}
      </SettingsShell>
    </div>
  );
};
