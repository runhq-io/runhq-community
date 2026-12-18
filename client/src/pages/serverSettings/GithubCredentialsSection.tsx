/**
 * Server settings › GitHub (Community) — the credential this server talks to
 * GitHub with: a personal access token the owner saved (verified against
 * GitHub on save, never shown again), else the GitHub CLI's login on the
 * server's machine.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useGithubCredentials } from '@runhq/ui';
import type { GitHubCredentialSource } from '@runhq/server-protocol';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { FormActions, FormRow, Said, inputClass } from '../../components/settings/settingsForm';
import { ConfirmBar, EditorButton, QuietButton, StatusChip, type ChipTone } from '../../components/users/crmControls';
import { InfoRow } from '../settingsShell';
import { WorkspaceResourceNotice } from '../../components/settings/WorkspaceResourceNotice';

const SOURCE_TONE: Record<GitHubCredentialSource, ChipTone> = {
  pat: 'good',
  'gh-cli': 'good',
  'runhq-app': 'good',
  none: 'bad',
};

export const GithubCredentialsSection: React.FC = () => {
  const { t } = useTranslation('serverConfig');
  const hook = useGithubCredentials();
  const [token, setToken] = useState('');
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [saved, setSaved] = useState(false);

  if (hook.status.kind !== 'ready' || !hook.credential) {
    return <WorkspaceResourceNotice status={hook.status} onRetry={() => void hook.reload()} />;
  }
  const c = hook.credential;

  const save = async () => {
    setSaved(false);
    if (await hook.saveToken(token, apiBaseUrl)) {
      setToken('');
      setApiBaseUrl('');
      setSaved(true);
    }
  };

  return (
    <div className={SECTIONS}>
      <SettingsSection title={t('githubCredential')} testId="github-credential">
        <InfoRow label={t('githubSource')}>
          <StatusChip tone={SOURCE_TONE[c.source]} testId="github-source">{t(`githubSource_${c.source}`)}</StatusChip>
        </InfoRow>
        {c.login && <InfoRow label={t('githubAccount')}><span className="font-mono">{c.login}</span></InfoRow>}
        <InfoRow label={t('githubApi')}><span className="break-all font-mono text-xs">{c.apiBaseUrl}</span></InfoRow>
        {c.savedAt !== null && <InfoRow label={t('githubSavedAt')}>{new Date(c.savedAt).toLocaleString()}</InfoRow>}
      </SettingsSection>

      <SettingsSection
        title={t('githubToken')}
        badge={<StatusChip tone={c.tokenSaved ? 'good' : 'neutral'} testId="github-token-state">{c.tokenSaved ? t('secretSet') : t('secretNotSet')}</StatusChip>}
        testId="github-token"
      >
        <FormRow label={t('githubToken')} htmlFor="github-token-input">
          <input
            id="github-token-input"
            type="password"
            autoComplete="new-password"
            value={token}
            onChange={(e) => { setToken(e.target.value); setSaved(false); }}
            placeholder={c.tokenSaved ? t('secretSavedPlaceholder') : 'github_pat_…'}
            className={inputClass({ mono: true })}
          />
        </FormRow>
        <FormRow label={t('githubApiBaseUrl')} htmlFor="github-api-input">
          <input
            id="github-api-input"
            value={apiBaseUrl}
            onChange={(e) => setApiBaseUrl(e.target.value)}
            placeholder={c.apiBaseUrl}
            className={inputClass({ mono: true })}
          />
        </FormRow>
        <FormActions>
          <EditorButton primary busy={hook.busy === 'save'} disabled={!token.trim() || hook.busy !== null} onClick={() => void save()}>
            {t('save')}
          </EditorButton>
          {c.tokenSaved && (
            <QuietButton danger disabled={hook.busy !== null} onClick={() => setConfirmClear(true)}>{t('githubClearToken')}</QuietButton>
          )}
          <Said
            testId="github-said"
            error={hook.failedAction === 'save' ? hook.actionError : null}
            ok={saved && c.login ? t('githubSavedAs', { login: c.login }) : null}
          />
        </FormActions>
        {confirmClear && (
          <ConfirmBar
            label={t('githubClearToken')}
            action={t('githubClearToken')}
            danger
            busy={hook.busy === 'clear'}
            error={hook.failedAction === 'clear' ? hook.actionError : null}
            onCancel={() => setConfirmClear(false)}
            onConfirm={() => void hook.clearToken().then((ok) => { if (ok) { setConfirmClear(false); setSaved(false); } })}
          >
            {t('githubClearTokenConfirm')}
          </ConfirmBar>
        )}
      </SettingsSection>
    </div>
  );
};

export default GithubCredentialsSection;
