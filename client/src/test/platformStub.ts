/**
 * A minimal `configurePlatform` for component tests that reach @runhq/ui API
 * helpers (which read `platform().env`). Idempotent: the platform can only be
 * configured once per module graph.
 */
export async function stubPlatform(env: { apiUrl?: string; consoleUrl?: string } = {}): Promise<void> {
  const { configurePlatform } = await import('@runhq/ui');
  const mem = new Map<string, string>();
  const storage = {
    get: async (k: string) => mem.get(k) ?? null,
    set: async (k: string, v: string) => { mem.set(k, v); },
    remove: async (k: string) => { mem.delete(k); },
  };
  try {
    configurePlatform({
      storage,
      secureStorage: { ...storage, isSecure: true },
      env: { apiUrl: env.apiUrl ?? '', consoleUrl: env.consoleUrl ?? '', isDev: true, oauthClientId: 'runhq-web' },
      navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
      timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
    } as any);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
}
