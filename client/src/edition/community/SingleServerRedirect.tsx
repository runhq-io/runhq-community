/**
 * Community's `/`: the one server's workspace (@runhq/ui edition/singleServer.ts).
 */
import { useTranslation } from 'react-i18next';
import { Navigate } from 'react-router-dom';
import { loadSingleServer, useSingleServerStore } from '@runhq/ui/edition/singleServer';
import { SECONDARY_BUTTON } from '@/components/users/crmControls';
import { PageLoading } from '@/pages/lazyPages';

export function SingleServerRedirect() {
  const { t } = useTranslation('community');
  const server = useSingleServerStore((s) => s.server);
  const error = useSingleServerStore((s) => s.error);

  if (server) return <Navigate to={`/server/${encodeURIComponent(server.id)}`} replace />;
  if (!error) return <PageLoading />;
  return (
    <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 bg-slate-900 px-4 text-center">
      <p className="text-sm text-slate-200">{t('serverUnreachable')}</p>
      <p className="font-mono text-xs text-slate-500">{error}</p>
      <button type="button" className={SECONDARY_BUTTON} onClick={() => void loadSingleServer().catch(() => {})}>
        {t('tryAgain')}
      </button>
    </div>
  );
}
