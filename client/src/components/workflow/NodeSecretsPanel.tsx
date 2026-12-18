import { useProjectSecrets } from '../../hooks/useSecrets';
import { SecretVariablesEditor } from '../secrets/SecretVariablesEditor';

interface Props {
  /** The project whose Secret Variables this panel reads/writes. */
  projectId: string;
}

/**
 * Project-scoped Secret Variables editor surfaced inside the node inspector.
 *
 * Secret-consuming nodes (http/terminal/chat) reference secrets via
 * `{{secret.NAME}}` / env injection. Rather than attach credentials per node,
 * the user edits the PROJECT's secrets here — a single `.env` shared across
 * every node and agent in the project. Editing them from any node updates the
 * same project-wide set (intended).
 */
export function NodeSecretsPanel({ projectId }: Props) {
  const { secrets, save, warning } = useProjectSecrets(projectId);
  return (
    <SecretVariablesEditor
      scope="project"
      value={secrets}
      onSave={save}
      warning={warning ?? undefined}
    />
  );
}
