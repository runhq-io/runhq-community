// @vitest-environment jsdom
//
// Only English ships in the entry chunk; any other locale is loaded before the
// first render (main.tsx awaits i18nReady) or before a language switch.
import { describe, it, expect, beforeEach, vi } from 'vitest';

async function freshI18n() {
  vi.resetModules();
  return import('./index');
}

beforeEach(() => {
  localStorage.clear();
});

describe('web i18n', () => {
  it('renders English at once, without waiting for any download', async () => {
    localStorage.setItem('runhq:language', 'en');
    const { default: i18n } = await freshI18n();
    // Synchronous: the catalog is bundled, so the unit tests and an English
    // visitor need no await.
    expect(i18n.language).toBe('en');
    expect(i18n.t('auth:signIn')).toBe('Sign in');
  });

  it('loads the saved non-English catalog before i18nReady settles', async () => {
    localStorage.setItem('runhq:language', 'ko');
    const { default: i18n, i18nReady } = await freshI18n();
    await i18nReady;
    expect(i18n.language).toBe('ko');
    expect(i18n.t('auth:signIn')).toBe('로그인');
    // English is still there underneath, as the fallback.
    expect(i18n.hasResourceBundle('en', 'auth')).toBe(true);
  });

  it('a switch to another language loads its catalog before it applies', async () => {
    localStorage.setItem('runhq:language', 'en');
    const { default: i18n } = await freshI18n();
    expect(i18n.hasResourceBundle('ko', 'auth')).toBe(false);
    await i18n.changeLanguage('ko');
    expect(i18n.t('auth:signIn')).toBe('로그인');
  });

  it('a regional code resolves to its language’s catalog, an unknown one to English', async () => {
    localStorage.setItem('runhq:language', 'ko-KR');
    const { default: i18n, i18nReady } = await freshI18n();
    await i18nReady;
    expect(i18n.t('auth:signIn')).toBe('로그인');
    await i18n.changeLanguage('fr');
    expect(i18n.t('auth:signIn')).toBe('Sign in');
  });

  it('adds an edition’s own namespace: English at once, another locale on demand and on a switch', async () => {
    localStorage.setItem('runhq:language', 'ko');
    const { default: i18n, i18nReady, registerEditionCatalogs } = await freshI18n();
    await i18nReady;
    const loadKo = vi.fn(async () => ({ hello: '안녕' }));
    await registerEditionCatalogs({ edition: { en: { hello: 'Hello' }, ko: loadKo } });
    expect(i18n.t('edition:hello')).toBe('안녕');
    expect(loadKo).toHaveBeenCalledTimes(1);
    await i18n.changeLanguage('en');
    expect(i18n.t('edition:hello')).toBe('Hello');
  });

  it('adds an edition’s keys to a shared namespace, keeping the shared ones, in a language read before boot too', async () => {
    localStorage.setItem('runhq:language', 'ko');
    const { default: i18n, i18nReady, registerEditionCatalogs } = await freshI18n();
    await i18nReady;
    expect(i18n.t('auth:signIn')).toBe('로그인');
    await registerEditionCatalogs({ auth: { en: { cloudOnly: 'Cloud' }, ko: async () => ({ cloudOnly: '클라우드' }) } });
    expect(i18n.t('auth:cloudOnly')).toBe('클라우드');
    expect(i18n.t('auth:signIn')).toBe('로그인');
    await i18n.changeLanguage('en');
    expect(i18n.t('auth:cloudOnly')).toBe('Cloud');
    expect(i18n.t('auth:signIn')).toBe('Sign in');
  });

  it('has no billing copy in the shared catalogs (the cloud edition brings it)', async () => {
    const { en } = await import('@runhq/ui/i18n/locales/en');
    expect(Object.keys(en.settings)).not.toContain('autoRefill');
    expect(Object.keys(en.settings)).not.toContain('stripeNotConfigured');
    expect(Object.keys(en.computers)).not.toContain('addComputer');
  });

  it('has no cloud copy in the shared catalogs (an edition brings it)', async () => {
    const { en } = await import('@runhq/ui/i18n/locales/en');
    expect(Object.keys(en)).not.toContain('cloud');
  });
});
