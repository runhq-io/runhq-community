/**
 * Choosing the app's theme (lib/theme.ts), in two sizes:
 *
 *   ThemeSwitch  a three-way segmented control — the account menu's quick switch;
 *   ThemeCards   three previews of the app in each theme — Settings › Appearance.
 *
 * Every swatch and preview is drawn inside its own `theme-<id>` class, so it
 * shows that theme's real colours whichever theme is on around it.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { THEME_IDS, useTheme, type ThemeId } from '@/lib/theme';

const NAME_KEY: Record<ThemeId, string> = { dark: 'themeDark', daylight: 'themeDaylight', sand: 'themeSand' };
const GIST_KEY: Record<ThemeId, string> = { dark: 'themeDarkGist', daylight: 'themeDaylightGist', sand: 'themeSandGist' };

/** A theme's page with its accent on it. */
const Swatch: React.FC<{ theme: ThemeId; className?: string }> = ({ theme, className }) => (
  <span aria-hidden className={`theme-${theme} flex items-center justify-center rounded-full border border-slate-600 bg-slate-900 ${className ?? ''}`}>
    <span className="h-1/2 w-1/2 rounded-full bg-blue-300" />
  </span>
);

export const ThemeSwitch: React.FC = () => {
  const { t } = useTranslation();
  const [theme, setTheme] = useTheme();
  // A segmented control: the three choices side by side in one well, the
  // chosen one raised out of it.
  return (
    <div role="radiogroup" aria-label={t('theme')} className="flex gap-0.5 rounded-lg border border-slate-700 bg-slate-900/60 p-0.5">
      {THEME_IDS.map((id) => {
        const on = theme === id;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => setTheme(id)}
            className={`flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-1.5 text-xs transition-colors ${
              on ? 'bg-slate-700 font-medium text-slate-100 shadow-sm' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Swatch theme={id} className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{t(NAME_KEY[id])}</span>
          </button>
        );
      })}
    </div>
  );
};

export const ThemeCards: React.FC = () => {
  const { t } = useTranslation();
  const [theme, setTheme] = useTheme();
  return (
    <div role="radiogroup" aria-label={t('theme')} className="grid gap-3 sm:grid-cols-3">
      {THEME_IDS.map((id) => {
        const on = theme === id;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => setTheme(id)}
            className={`overflow-hidden rounded-xl border text-left transition-colors ${
              on ? 'border-blue-300 ring-1 ring-blue-300' : 'border-slate-700 hover:border-slate-500'
            }`}
          >
            {/* A miniature of the app in this theme: a bar, a card with a heading, the accent. */}
            <span aria-hidden className={`theme-${id} block bg-slate-900 p-2.5`}>
              <span className="mb-2 block h-2 w-full rounded-sm bg-slate-950" />
              <span className="block rounded-md border border-slate-700 bg-slate-800 p-2">
                <span className="mb-1.5 block h-1.5 w-2/3 rounded-full bg-slate-200" />
                <span className="mb-2.5 block h-1.5 w-1/2 rounded-full bg-slate-500" />
                <span className="flex gap-1.5">
                  <span className="h-3 w-10 rounded bg-blue-300" />
                  <span className="h-3 w-8 rounded border border-slate-600" />
                </span>
              </span>
            </span>
            <span className="flex items-center justify-between gap-2 border-t border-slate-700/70 px-3 py-2">
              <span className="min-w-0">
                <span className="block text-sm font-medium text-slate-100">{t(NAME_KEY[id])}</span>
                <span className="block truncate text-xs text-slate-400">{t(GIST_KEY[id])}</span>
              </span>
              {on && <Check className="h-4 w-4 shrink-0 text-blue-300" aria-hidden />}
            </span>
          </button>
        );
      })}
    </div>
  );
};
