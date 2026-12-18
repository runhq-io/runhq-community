/**
 * The console's own RunHQ SDK tag — RunHQ is an app with users like any
 * other, and records its own visits in its own RunHQ project.
 *
 * ONE `widget.js` tag, in index.html's <head> on every page, signed in or
 * not. The build writes it (vite.config.ts) from per-deploy config, because
 * which project and which environment are deploy facts:
 *
 *   VITE_RUNHQ_PROJECT  the project's slug (.env.production: `runhq`). Unset —
 *                       a deploy whose API has no such project (staging, a
 *                       local stack) — writes no tag; the signed-in board is
 *                       then started by lib/consoleWidget alone, as before.
 *   VITE_RUNHQ_ENV      the environment its page views count under. Unset, it
 *                       is `development` on the dev server and `auto` in a
 *                       build (loopback / private hosts → development).
 *
 * The tag mounts the board too (no `data-track-only`): the project is public,
 * so a signed-out visitor sees it read-only; lib/consoleWidget upgrades it to
 * the signed-in user with their token. `data-cookie-auth` is init()'s
 * `useCookieAuth`, so a RunHQ member is recognised with their roles.
 *
 * Imported by vite.config.ts at build time — keep it free of browser code.
 */

export interface RunhqSdkConfig {
  /** The project's slug, or null: no tag on this deploy. */
  project: string | null;
  /** What `data-environment` says — resolved, never empty. */
  environment: string;
  /** Where widget.js is served from: the API origin, '' for origin-relative (the dev proxy). */
  apiOrigin: string;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ENVIRONMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** The SDK config of this build, from its env. Throws on a value the tag could not carry. */
export function resolveRunhqSdkConfig(
  env: Readonly<Record<string, string | undefined>>,
  command: 'serve' | 'build',
): RunhqSdkConfig {
  const project = env.VITE_RUNHQ_PROJECT?.trim() || null;
  if (project !== null && !SLUG.test(project)) {
    throw new Error(`VITE_RUNHQ_PROJECT must be a RunHQ project slug, got ${JSON.stringify(project)}`);
  }
  const environment = env.VITE_RUNHQ_ENV?.trim() || (command === 'serve' ? 'development' : 'auto');
  if (!ENVIRONMENT.test(environment)) {
    throw new Error(`VITE_RUNHQ_ENV must be an environment name, got ${JSON.stringify(environment)}`);
  }
  // The dev server proxies /widget.js to the BE (vite.config.ts), as every API call.
  const apiOrigin = command === 'serve' ? '' : (env.VITE_API_URL ?? '').replace(/\/+$/, '');
  // A build is served by Cloudflare Pages, whose SPA fallback answers
  // `/widget.js` with index.html: an origin-relative tag would load nothing.
  if (project !== null && command === 'build' && !apiOrigin) {
    throw new Error('VITE_RUNHQ_PROJECT is set but VITE_API_URL is not: the SDK tag would have no widget.js to load');
  }
  return { project, environment, apiOrigin };
}

/** The <script> to put in <head>, or null when this deploy has no project. */
export function runhqSdkScriptTag(config: RunhqSdkConfig): {
  tag: 'script';
  attrs: Record<string, string | boolean>;
  injectTo: 'head';
} | null {
  if (!config.project) return null;
  return {
    tag: 'script',
    attrs: {
      src: `${config.apiOrigin}/widget.js`,
      // Deferred: runs once the document is parsed, before the app's module
      // script — so `window.RunHQWidget` is there when the app first asks.
      defer: true,
      'data-project': config.project,
      'data-environment': config.environment,
      'data-cookie-auth': 'true',
      // lib/consoleWidget finds the page's one SDK tag by this.
      'data-runhq-widget': true,
    },
    injectTo: 'head',
  };
}
