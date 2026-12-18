/**
 * The whole-card state of an owner-only workspace setting that is not ready:
 * reading, not on this server, not yours to change, or a failed read.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Lock } from 'lucide-react';
import type { WorkspaceResourceStatus } from '@runhq/ui';
import { Notice } from '../../pages/settingsShell';
import { EditorButton } from '../users/crmControls';

export const WorkspaceResourceNotice: React.FC<{ status: WorkspaceResourceStatus; onRetry: () => void }> = ({ status, onRetry }) => {
  const { t } = useTranslation('serverConfig');
  switch (status.kind) {
    case 'loading':
      return <Notice loading role="status">{t('loading')}</Notice>;
    case 'forbidden':
      return <Notice icon={<Lock className="h-5 w-5 text-slate-500" />} title={t('accessRestricted')}>{t('accessRestrictedSettings')}</Notice>;
    case 'unsupported':
      return <Notice title={t('settingNotOnServer')} />;
    case 'error':
      return (
        <Notice
          role="alert"
          icon={<AlertTriangle className="h-5 w-5 text-rose-300" />}
          title={status.message}
          action={<EditorButton onClick={onRetry}>{t('retry')}</EditorButton>}
        />
      );
    default:
      return null;
  }
};
