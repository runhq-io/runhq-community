/**
 * The app's theme — Dark, Daylight or Sand (@runhq/ui/tokens → themes) — is
 * one class on <html>, which re-points every colour the app draws with
 * (client/tailwind.config.js).
 *
 * It is a choice per device: saved in localStorage, applied by index.html
 * before the first paint (so a light theme never flashes dark), and kept in
 * step across this browser's open tabs through the `storage` event.
 */
import { useSyncExternalStore } from 'react';
import { DEFAULT_THEME, THEME_IDS, THEME_STORAGE_KEY, isThemeId, type ThemeId } from '@runhq/ui/tokens';

export type { ThemeId } from '@runhq/ui/tokens';
export { THEME_IDS } from '@runhq/ui/tokens';

/** The key index.html's boot script reads too — change both together. */
export { THEME_STORAGE_KEY };

export function readTheme(): ThemeId {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeId(saved) ? saved : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/** Put `theme`'s class on <html>, and only it. */
export function applyTheme(theme: ThemeId): void {
  const classes = document.documentElement.classList;
  for (const id of THEME_IDS) classes.toggle(`theme-${id}`, id === theme);
}

const listeners = new Set<() => void>();
let current: ThemeId = typeof window === 'undefined' ? DEFAULT_THEME : readTheme();

function emit(): void {
  for (const listener of listeners) listener();
}

export function setTheme(theme: ThemeId): void {
  current = theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage refused (private mode): the choice holds for this page only.
  }
  applyTheme(theme);
  emit();
}

/** Another tab changed it: follow. */
function onStorage(e: StorageEvent): void {
  if (e.key !== THEME_STORAGE_KEY) return;
  current = readTheme();
  applyTheme(current);
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
}

/** The theme in use, and the way to change it. */
export function useTheme(): [ThemeId, (theme: ThemeId) => void] {
  const theme = useSyncExternalStore(subscribe, () => current, () => DEFAULT_THEME);
  return [theme, setTheme];
}
