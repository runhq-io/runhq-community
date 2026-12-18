import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProjectTabEntry } from '@runhq/server-protocol';
import { analyzePreviewSetup } from '../../api/projectSetupApi';
import { makeId } from './PrPreviewStartCommandsEditor';

export type StartupEntry = Extract<ProjectTabEntry, { type: 'browser' | 'terminal' }>;

export interface PreviewAutoDetect {
  busy: boolean;
  /** What the investigation said it added (its rationale). */
  note: string | null;
  /** Why nothing was added. */
  error: string | null;
  run: () => Promise<void>;
}

/**
 * The preview's magic wand: asks the server to read the project and suggest
 * how it runs, then hands the suggested terminal and browser tabs to `onAdd`
 * (commands first, then the page that shows them) for the caller to merge —
 * never replacing what is there, so the user reviews them before saving.
 */
export function usePreviewAutoDetect(
  projectId: string | undefined,
  onAdd: (entries: StartupEntry[]) => void,
): PreviewAutoDetect {
  const { t } = useTranslation('channels');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async () => {
    if (!projectId || busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const suggestion = await analyzePreviewSetup(projectId);
      const additions: StartupEntry[] = suggestion.terminalCommands.map((tc) => ({
        id: makeId(),
        type: 'terminal',
        command: tc.command,
        ...(tc.name ? { name: tc.name } : {}),
      }));
      if (suggestion.browserUrl) additions.push({ id: makeId(), type: 'browser', url: suggestion.browserUrl });
      if (additions.length === 0) {
        setError(suggestion.rationale || t('magicSetupNothing'));
        return;
      }
      onAdd(additions);
      setNote(suggestion.rationale || t('magicSetupAdded'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('magicSetupFailed'));
    } finally {
      setBusy(false);
    }
  }, [projectId, busy, onAdd, t]);

  return { busy, note, error, run };
}
