import React from 'react';
import { useTranslation } from 'react-i18next';
import { Loader } from 'lucide-react';
import { SecretVariablesEditor } from '../../components/secrets/SecretVariablesEditor';
import { useProjectSecrets } from '../../hooks/useSecrets';
import { anchorProps } from '../../components/chat/assistant/anchors';

/**
 * Per-project Secret Variables settings.
 *
 * One card holding a {@link SecretVariablesEditor} backed by
 * {@link useProjectSecrets}, so project admins manage the project's `.env`
 * key/value pairs from here. The editor names the list and says how the
 * values are reached; the page header says where they are stored. The hook
 * handles loading, saving, and any 409 "no project folder configured" warning.
 */
export const SecretsSection: React.FC<{ projectId: string }> = ({ projectId }) => {
  const { t } = useTranslation('projects');
  const { secrets, loading, warning, save } = useProjectSecrets(projectId);

  return (
    <section className="rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-4">
      {loading
        ? (
          <p className="flex items-center gap-2 text-xs text-slate-400">
            <Loader className="h-4 w-4 animate-spin" /> {t('common:loading')}
          </p>
        )
        : (
          // The assistant's `secrets-new` anchor. The editor is shared with the
          // server settings and the node inspector, so the project-only anchor
          // wraps it here; the editor's first control is its "Add" button, which
          // is exactly what a new secret starts with.
          <div {...anchorProps('secrets-new')}>
            <SecretVariablesEditor scope="project" value={secrets} onSave={save} warning={warning ?? undefined} />
          </div>
        )}
    </section>
  );
};
