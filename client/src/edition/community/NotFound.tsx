import { useTranslation } from 'react-i18next';

export function NotFound() {
  const { t } = useTranslation();
  return (
    <div className="h-full flex flex-col items-center justify-center bg-slate-900 gap-3">
      <div className="text-6xl font-bold text-slate-600">404</div>
      <div className="text-slate-400">{t('pageNotFound')}</div>
      <a href="/" className="text-sm text-blue-400 hover:text-blue-300 transition-colors">{t('goHome')}</a>
    </div>
  );
}
