/**
 * Project settings › Coder gateway — where this project's coder CLIs send
 * their model calls: Claude Code through an Anthropic-compatible gateway
 * (LiteLLM, Bedrock, Vertex), Codex through an OpenAI Responses-compatible
 * endpoint (Ollama's included). Unset, each runs on its own sign-in.
 *
 * Tokens and keys are typed here and never shown again: blank keeps the
 * saved one.
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCoderGateway, type CoderGatewayHook, type CoderGatewaySide } from '@runhq/ui';
import type { CoderGatewayView } from '@runhq/server-protocol';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { FormActions, FormRow, LinkButton, Said, inputClass } from '../../components/settings/settingsForm';
import { ConfirmBar, EditorButton, QuietButton, StatusChip } from '../../components/users/crmControls';
import { WorkspaceResourceNotice } from '../../components/settings/WorkspaceResourceNotice';

interface SideForm {
  baseUrl: string;
  secret: string;
  model: string;
}

function formOf(view: CoderGatewayView, side: CoderGatewaySide): SideForm {
  const v = view[side];
  return { baseUrl: v?.baseUrl ?? '', secret: '', model: v?.model ?? '' };
}

const SideCard: React.FC<{ side: CoderGatewaySide; view: CoderGatewayView; hook: CoderGatewayHook }> = ({ side, view, hook }) => {
  const { t } = useTranslation('projects');
  const current = view[side];
  const secretSet = side === 'claude' ? view.claude?.hasAuthToken === true : view.codex?.hasApiKey === true;
  const [form, setForm] = useState<SideForm>(() => formOf(view, side));
  const [confirmRemove, setConfirmRemove] = useState(false);
  useEffect(() => setForm(formOf(view, side)), [view, side]);
  const set = (patch: Partial<SideForm>) => setForm((f) => ({ ...f, ...patch }));
  const idp = `coder-gateway-${side}`;
  const baseUrl = form.baseUrl.trim();
  const secret = form.secret.trim();
  const model = form.model.trim();
  // Claude's gateway needs a token (typed now or saved); Codex's needs a model.
  const ready = !!baseUrl && (side === 'claude' ? !!secret || secretSet : !!model);

  const save = async () => {
    const ok = side === 'claude'
      ? await hook.save({ claude: { baseUrl, ...(secret ? { authToken: secret } : {}), model: model || null } })
      : await hook.save({ codex: { baseUrl, ...(secret ? { apiKey: secret } : {}), model } });
    if (ok) set({ secret: '' });
  };
  const clearCodexKey = () => {
    if (!view.codex) return;
    void hook.save({ codex: { baseUrl: view.codex.baseUrl, apiKey: null, model: view.codex.model } });
  };

  return (
    <SettingsSection
      title={side === 'claude' ? 'Claude Code' : 'Codex'}
      badge={<StatusChip tone={current ? 'info' : 'neutral'} testId={`${idp}-state`}>{current ? t('coderGatewayOn') : t('coderGatewayOwnSignIn')}</StatusChip>}
      testId={idp}
    >
      <FormRow label={t('coderGatewayBaseUrl')} htmlFor={`${idp}-url`}>
        <input
          id={`${idp}-url`}
          value={form.baseUrl}
          onChange={(e) => set({ baseUrl: e.target.value })}
          placeholder={side === 'claude' ? 'https://litellm.example.com' : 'http://localhost:11434/v1'}
          className={inputClass({ mono: true })}
        />
      </FormRow>
      <FormRow label={side === 'claude' ? t('coderGatewayAuthToken') : t('coderGatewayApiKey')} htmlFor={`${idp}-secret`}>
        <input
          id={`${idp}-secret`}
          type="password"
          autoComplete="new-password"
          value={form.secret}
          onChange={(e) => set({ secret: e.target.value })}
          placeholder={secretSet ? t('coderGatewaySecretSaved') : ''}
          className={`${inputClass({ mono: true })} min-w-0 flex-1 basis-0`}
        />
        <StatusChip tone={secretSet ? 'good' : 'neutral'} testId={`${idp}-secret-state`}>{secretSet ? t('coderGatewaySet') : t('coderGatewayNotSet')}</StatusChip>
        {side === 'codex' && secretSet && (
          <LinkButton danger disabled={hook.busy !== null} onClick={clearCodexKey}>{t('coderGatewayClearKey')}</LinkButton>
        )}
      </FormRow>
      <FormRow label={t('coderGatewayModel')} htmlFor={`${idp}-model`}>
        <input
          id={`${idp}-model`}
          value={form.model}
          onChange={(e) => set({ model: e.target.value })}
          placeholder={side === 'claude' ? t('coderGatewayModelOptional') : 'gpt-5-codex'}
          className={`${inputClass({ mono: true })} sm:max-w-xs`}
        />
      </FormRow>
      <FormActions>
        <EditorButton primary busy={hook.busy === `save:${side}`} disabled={!ready || hook.busy !== null} onClick={() => void save()}>
          {t('coderGatewaySave')}
        </EditorButton>
        {current && (
          <QuietButton danger disabled={hook.busy !== null} onClick={() => setConfirmRemove(true)}>{t('coderGatewayRemove')}</QuietButton>
        )}
        <Said error={hook.failedAction === `save:${side}` ? hook.actionError : null} />
      </FormActions>
      {confirmRemove && (
        <ConfirmBar
          label={t('coderGatewayRemove')}
          action={t('coderGatewayRemove')}
          danger
          busy={hook.busy === `remove:${side}`}
          error={hook.failedAction === `remove:${side}` ? hook.actionError : null}
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => void hook.remove(side).then((ok) => { if (ok) setConfirmRemove(false); })}
        >
          {t('coderGatewayRemoveConfirm')}
        </ConfirmBar>
      )}
    </SettingsSection>
  );
};

export const CoderGatewaySection: React.FC<{ projectId: string }> = ({ projectId }) => {
  const hook = useCoderGateway(projectId);
  if (hook.status.kind !== 'ready' || !hook.view) {
    return <WorkspaceResourceNotice status={hook.status} onRetry={() => void hook.reload()} />;
  }
  return (
    <div className={SECTIONS}>
      <SideCard side="claude" view={hook.view} hook={hook} />
      <SideCard side="codex" view={hook.view} hook={hook} />
    </div>
  );
};

export default CoderGatewaySection;
