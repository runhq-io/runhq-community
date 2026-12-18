import { platform } from '../platform';

/**
 * The RunHQ cloud API's origin, for the requests that go to it rather than to
 * the workspace.
 *
 * In dev it is '' — relative URLs — so requests go through Vite's dev-server
 * proxy (vite.config.ts) and reach the API on its loopback port: a direct
 * cross-origin fetch from a public preview URL hits the preview-auth gateway,
 * which redirects without CORS headers. Matches stores/authStore.ts.
 *
 * A function rather than a constant: the platform abstraction is the portable
 * replacement for `import.meta.env`, and it is configured at app entry, before
 * any request is made (client/src/main.tsx imports './platform-web' first).
 */
export function cloudApiUrl(): string {
  const env = platform().env;
  return env.isDev ? '' : env.apiUrl;
}
