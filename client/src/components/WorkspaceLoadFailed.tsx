/**
 * Shown when a workspace connected but its data could not be loaded.
 *
 * This state used to have no screen at all. A failed hydration left the shell
 * rendering the same bare, textless spinner as one that was still loading — so
 * a total failure was indistinguishable from progress and offered no way out.
 * A user whose workspace was online the whole time sat on that spinner and
 * restarted the machine repeatedly, which could not help: the failure was in
 * the client, and every restart re-ran it.
 *
 * The copy deliberately says the workspace is running and nothing is lost,
 * because the natural reading of a stuck loading screen is that the machine
 * died and the files with it.
 */
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { PRIMARY_BUTTON } from './users/crmControls';

interface WorkspaceLoadFailedProps {
  /** Workspace name, so the screen still identifies what failed. */
  serverName?: string | null;
  /** The underlying failure, shown as detail for support/debugging. */
  error?: string | null;
  retrying?: boolean;
  onRetry: () => void;
}

export function WorkspaceLoadFailed({
  serverName,
  error,
  retrying = false,
  onRetry,
}: WorkspaceLoadFailedProps) {
  const { t } = useTranslation('serverConfig');

  return (
    <div className="h-full flex flex-col items-center justify-center px-6">
      <div className="text-center max-w-md">
        <div className="mx-auto mb-5 flex h-12 w-12 items-center justify-center rounded-xl bg-amber-300/15 text-amber-300">
          <AlertTriangle className="h-6 w-6" aria-hidden="true" />
        </div>
        {serverName && <p className="mb-1 text-sm text-slate-400">{serverName}</p>}
        <h2 className="text-lg font-semibold tracking-tight text-slate-100">{t('workspaceDataLoadFailed')}</h2>
        <p className="mt-1.5 text-sm text-slate-400">{t('workspaceDataLoadFailedHint')}</p>
        <button onClick={onRetry} disabled={retrying} className={`mt-6 ${PRIMARY_BUTTON}`}>
          {retrying && <Loader2 className="w-4 h-4 animate-spin" />}
          {t('workspaceDataLoadRetry')}
        </button>
        {error && (
          <p className="mt-5 font-mono text-xs text-slate-500 break-words">{error}</p>
        )}
      </div>
    </div>
  );
}
