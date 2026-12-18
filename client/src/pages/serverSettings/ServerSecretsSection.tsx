import React from 'react';
import { useTranslation } from 'react-i18next';
import { SecretVariablesEditor } from '../../components/secrets/SecretVariablesEditor';
import { useServerSecrets } from '../../hooks/useSecrets';
import { Loader2 } from 'lucide-react';

/**
 * Server-scoped Secret Variables settings.
 *
 * Shows a {@link SecretVariablesEditor} backed by {@link useServerSecrets} so
 * server admins can manage server-wide secrets directly from the server
 * settings page. These secrets are exposed to MCP servers as environment
 * variables. The hook handles loading and saving.
 */
export const ServerSecretsSection: React.FC = () => {
  const { t } = useTranslation('serverConfig');
  const { secrets, loading, warning, save } = useServerSecrets();

  return (
    // The settings page names the section; this is its one card (the editor,
    // shared with project settings, draws its own heading row).
    <section className="rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-4">
      {loading
        ? <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t('loading', 'Loading…')}</p>
        : <SecretVariablesEditor scope="server" value={secrets} onSave={save} warning={warning ?? undefined} />}
    </section>
  );
};
