import React from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PreviewRetryStatus, PreviewGaveUpReason } from '../hooks/usePreviewRetry';

interface PreviewStartingOverlayProps {
  status: PreviewRetryStatus;
  giveUpReason: PreviewGaveUpReason | null;
  elapsedSec: number;
  onRetry: () => void;
}

export const PreviewStartingOverlay: React.FC<PreviewStartingOverlayProps> = ({
  status,
  giveUpReason,
  elapsedSec,
  onRetry,
}) => {
  const { t } = useTranslation('chat');

  if (status === 'idle') return null;

  // Sessions exited → the dev process is gone, restarting is the path
  // forward. Timeout → it may still be a slow cold build, offer to keep
  // waiting rather than dead-ending like the old fixed budget did.
  const isStopped = giveUpReason === 'sessions-exited';

  return (
    <div className="absolute inset-0 z-10 bg-slate-900 flex items-center justify-center pointer-events-auto">
      <div className="flex flex-col items-center gap-3 text-center px-6">
        {status === 'starting' ? (
          <>
            <Loader2 className="w-8 h-8 text-slate-300 animate-spin" />
            <div className="text-sm font-medium text-slate-200">{t('previewStartingTitle')}</div>
            <div className="text-xs text-slate-400">
              {t('previewStartingRetrying', { seconds: elapsedSec })}
            </div>
          </>
        ) : (
          <>
            <div className="text-sm font-medium text-slate-200">
              {isStopped ? t('previewStoppedTitle') : t('previewTimeoutTitle')}
            </div>
            <div className="text-xs text-slate-400">
              {isStopped ? t('previewStoppedDetail') : t('previewTimeoutDetail')}
            </div>
            <button
              type="button"
              onClick={onRetry}
              className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-blue-300 hover:bg-blue-200 text-slate-950 text-xs font-medium transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {isStopped ? t('previewTryAgain') : t('previewKeepWaiting')}
            </button>
          </>
        )}
      </div>
    </div>
  );
};

export default PreviewStartingOverlay;
