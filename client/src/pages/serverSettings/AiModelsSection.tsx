/**
 * Server settings › AI models — the owner's own model providers, and which of
 * their models answers each of the server's AI roles (names, summaries,
 * replies, routing, the status screen, analysis).
 *
 * A key is typed here and never shown again: a provider says only whether it
 * has one. What the server found when it tested a model, and what a mapped
 * model cannot do for its role, are the server's own words.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  MODEL_PROVIDER_KINDS,
  MODEL_PROVIDER_KIND_LABELS,
  SERVER_AI_ROLES,
  emptyProviderForm,
  issuesForProvider,
  mappingWith,
  parseTargetKey,
  providerFormOf,
  providerFormProblem,
  roleTargetOptions,
  targetKey,
  useModelProviders,
  type ModelProviderForm,
  type ModelProvidersHook,
} from '@runhq/ui';
import type { ModelProviderKind, ModelProviderView, ModelRoleMapping, ServerAiRole } from '@runhq/server-protocol';
import { SECTIONS, SettingsSection } from '../../components/settings/SettingsSection';
import { FormActions, FormRow, LinkButton, Said, Select, TEXTAREA, inputClass } from '../../components/settings/settingsForm';
import { ConfirmBar, EditorButton, QuietButton, StatusChip } from '../../components/users/crmControls';
import { WorkspaceResourceNotice } from '../../components/settings/WorkspaceResourceNotice';

const BASE_URL_PLACEHOLDER: Record<ModelProviderKind, string> = {
  'anthropic-key': 'https://api.anthropic.com',
  'openai-compatible': 'http://localhost:11434/v1',
  gemini: 'https://generativelanguage.googleapis.com',
};

const ProviderFormCard: React.FC<{
  provider: ModelProviderView | null;
  hook: ModelProvidersHook;
  onDone: () => void;
}> = ({ provider, hook, onDone }) => {
  const { t } = useTranslation('serverConfig');
  const [form, setForm] = useState<ModelProviderForm>(() => (provider ? providerFormOf(provider) : emptyProviderForm()));
  const set = (patch: Partial<ModelProviderForm>) => setForm((f) => ({ ...f, ...patch }));
  const problem = providerFormProblem(form);
  const busyKey = provider ? `edit:${provider.id}` : 'add';
  const busy = hook.busy === busyKey;
  const idp = provider ? `provider-${provider.id}` : 'provider-new';

  const save = async () => {
    const ok = provider ? await hook.update(provider, form) : await hook.add(form);
    if (ok) onDone();
  };

  return (
    <div className="space-y-4 rounded-lg border border-slate-700/70 bg-slate-900/40 p-4" data-testid="provider-form">
      <FormRow label={t('aiModelsKind')} htmlFor={`${idp}-kind`}>
        <Select
          id={`${idp}-kind`}
          value={form.kind}
          disabled={!!provider}
          onChange={(e) => set({ kind: e.target.value as ModelProviderKind })}
          className="w-full sm:max-w-xs"
        >
          {MODEL_PROVIDER_KINDS.map((k) => <option key={k} value={k}>{MODEL_PROVIDER_KIND_LABELS[k]}</option>)}
        </Select>
      </FormRow>
      <FormRow label={t('aiModelsName')} htmlFor={`${idp}-name`}>
        <input id={`${idp}-name`} value={form.name} onChange={(e) => set({ name: e.target.value })} className={`${inputClass()} sm:max-w-xs`} />
      </FormRow>
      <FormRow label={t('aiModelsBaseUrl')} htmlFor={`${idp}-url`}>
        <input
          id={`${idp}-url`}
          value={form.baseUrl}
          onChange={(e) => set({ baseUrl: e.target.value })}
          placeholder={BASE_URL_PLACEHOLDER[form.kind]}
          className={inputClass({ mono: true })}
        />
      </FormRow>
      <FormRow label={t('aiModelsApiKey')} htmlFor={`${idp}-key`}>
        <input
          id={`${idp}-key`}
          type="password"
          autoComplete="new-password"
          value={form.apiKey}
          onChange={(e) => set({ apiKey: e.target.value })}
          placeholder={provider?.hasApiKey ? t('secretSavedPlaceholder') : ''}
          className={`${inputClass({ mono: true })} min-w-0 flex-1 basis-0`}
        />
        {provider?.hasApiKey && (
          <LinkButton danger disabled={hook.busy !== null} onClick={() => void hook.clearKey(provider.id)}>
            {t('aiModelsClearKey')}
          </LinkButton>
        )}
      </FormRow>
      <FormRow label={t('aiModelsModels')} htmlFor={`${idp}-models`} hint={t('aiModelsModelsHint')}>
        <textarea
          id={`${idp}-models`}
          rows={3}
          value={form.models}
          onChange={(e) => set({ models: e.target.value })}
          className={`${TEXTAREA} w-full font-mono text-xs`}
        />
      </FormRow>
      <FormActions>
        <EditorButton primary busy={busy} disabled={problem !== null || hook.busy !== null} onClick={() => void save()}>
          {provider ? t('save') : t('aiModelsAddAndTest')}
        </EditorButton>
        <EditorButton disabled={busy} onClick={() => { hook.clearActionError(); onDone(); }}>{t('cancel')}</EditorButton>
        <Said error={hook.failedAction === busyKey || (provider && hook.failedAction === `clearKey:${provider.id}`) ? hook.actionError : null} />
      </FormActions>
    </div>
  );
};

const ProviderRow: React.FC<{
  provider: ModelProviderView;
  hook: ModelProvidersHook;
  editing: boolean;
  onEdit: () => void;
  onDoneEditing: () => void;
}> = ({ provider, hook, editing, onEdit, onDoneEditing }) => {
  const { t } = useTranslation('serverConfig');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const issues = issuesForProvider(hook.listing?.status, provider.id);
  const test = provider.lastTest;

  if (editing) return <li className="px-5 py-4"><ProviderFormCard provider={provider} hook={hook} onDone={onDoneEditing} /></li>;

  return (
    <li className="space-y-2 px-5 py-4" data-testid={`provider-${provider.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-slate-100">{provider.name}</span>
        <StatusChip tone="neutral">{MODEL_PROVIDER_KIND_LABELS[provider.kind]}</StatusChip>
        {test && (
          test.ok
            ? <StatusChip tone="good" testId="provider-test">{t('aiModelsTestOk', { ms: test.latencyMs })}</StatusChip>
            : <StatusChip tone="bad" testId="provider-test">{t('aiModelsTestFailed')}</StatusChip>
        )}
        <span className="ml-auto flex items-center gap-1">
          <EditorButton busy={hook.busy === `test:${provider.id}`} disabled={hook.busy !== null} onClick={() => void hook.test(provider.id)}>
            {t('aiModelsTest')}
          </EditorButton>
          <QuietButton onClick={onEdit} disabled={hook.busy !== null}>{t('edit')}</QuietButton>
          <QuietButton danger onClick={() => setConfirmDelete(true)} disabled={hook.busy !== null}>{t('delete')}</QuietButton>
        </span>
      </div>
      <dl className="grid gap-x-6 gap-y-1 text-xs sm:grid-cols-[7rem_minmax(0,1fr)]">
        <dt className="text-slate-400">{t('aiModelsBaseUrl')}</dt>
        <dd className="min-w-0 break-all font-mono text-slate-200">{provider.baseUrl ?? t('aiModelsPublicApi')}</dd>
        <dt className="text-slate-400">{t('aiModelsModels')}</dt>
        <dd className="min-w-0 break-all font-mono text-slate-200">{provider.models.map((m) => m.id).join(', ')}</dd>
        <dt className="text-slate-400">{t('aiModelsApiKey')}</dt>
        <dd className="text-slate-200" data-testid="provider-key">{provider.hasApiKey ? t('secretSet') : t('secretNotSet')}</dd>
      </dl>
      {test && !test.ok && test.message && <p className="text-xs text-rose-300 break-words">{test.message}</p>}
      {hook.failedAction === `test:${provider.id}` && <Said error={hook.actionError} />}
      {issues.map((issue) => (
        <p key={`${issue.role}:${issue.model}:${issue.issue}`} className="text-xs text-amber-300 break-words" data-testid="provider-issue">
          {issue.message}
        </p>
      ))}
      {confirmDelete && (
        <ConfirmBar
          label={t('aiModelsDeleteConfirm', { name: provider.name })}
          action={t('delete')}
          danger
          busy={hook.busy === `remove:${provider.id}`}
          error={hook.failedAction === `remove:${provider.id}` ? hook.actionError : null}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => void hook.remove(provider.id).then((ok) => { if (ok) setConfirmDelete(false); })}
        >
          {t('aiModelsDeleteConfirm', { name: provider.name })}
        </ConfirmBar>
      )}
    </li>
  );
};

const RolesCard: React.FC<{ hook: ModelProvidersHook }> = ({ hook }) => {
  const { t } = useTranslation('serverConfig');
  const listing = hook.listing!;
  const [draft, setDraft] = useState<ModelRoleMapping>(listing.mapping);
  // What the server holds is what the card starts from again after every save or edit elsewhere.
  useEffect(() => setDraft(listing.mapping), [listing.mapping]);
  const options = useMemo(() => roleTargetOptions(listing.providers), [listing.providers]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(listing.mapping);
  const rows: (ServerAiRole | 'default')[] = ['default', ...SERVER_AI_ROLES];

  return (
    <SettingsSection
      title={t('aiModelsRoles')}
      action={
        <EditorButton primary busy={hook.busy === 'roles'} disabled={!dirty || hook.busy !== null} onClick={() => void hook.setRoles(draft)}>
          {t('save')}
        </EditorButton>
      }
      testId="ai-roles"
    >
      {rows.map((role) => {
        const current = role === 'default' ? draft.default : draft.roles[role] ?? null;
        const id = `ai-role-${role}`;
        return (
          <FormRow key={role} label={t(`aiRole_${role}`)} htmlFor={id}>
            <Select
              id={id}
              value={current ? targetKey(current) : ''}
              onChange={(e) => setDraft((d) => mappingWith(d, role, parseTargetKey(e.target.value)))}
              className="w-full sm:max-w-md"
            >
              <option value="">{role === 'default' ? t('aiModelsBuiltIn') : t('aiModelsSameAsDefault')}</option>
              {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </Select>
          </FormRow>
        );
      })}
      {hook.failedAction === 'roles' && <Said error={hook.actionError} />}
    </SettingsSection>
  );
};

export const AiModelsSection: React.FC = () => {
  const { t } = useTranslation('serverConfig');
  const hook = useModelProviders();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);

  if (hook.status.kind !== 'ready' || !hook.listing) {
    return <WorkspaceResourceNotice status={hook.status} onRetry={() => void hook.reload()} />;
  }
  const { providers } = hook.listing;

  return (
    <div className={SECTIONS}>
      <SettingsSection
        title={t('aiModelsProviders')}
        action={!adding && (
          <EditorButton primary disabled={hook.busy !== null} onClick={() => { hook.clearActionError(); setEditing(null); setAdding(true); }}>
            {t('aiModelsAddProvider')}
          </EditorButton>
        )}
        testId="ai-providers"
      >
        {adding && <ProviderFormCard provider={null} hook={hook} onDone={() => setAdding(false)} />}
        {providers.length === 0 && !adding ? (
          <p className="text-sm text-slate-400">{t('aiModelsNone')}</p>
        ) : (
          <ul className="-mx-5 divide-y divide-slate-700/70">
            {providers.map((p) => (
              <ProviderRow
                key={p.id}
                provider={p}
                hook={hook}
                editing={editing === p.id}
                onEdit={() => { hook.clearActionError(); setAdding(false); setEditing(p.id); }}
                onDoneEditing={() => setEditing(null)}
              />
            ))}
          </ul>
        )}
      </SettingsSection>
      <RolesCard hook={hook} />
    </div>
  );
};

export default AiModelsSection;
