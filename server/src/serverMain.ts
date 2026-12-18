/**
 * What every entry point of the server does around `startServer`: load the
 * .env files, log what would otherwise crash silently, start the server as the
 * entry point's edition composes it, and stop it on SIGINT / SIGTERM.
 *
 * The entry points are the composition roots: index.ts (RunHQ Cloud) and
 * main.community.ts (RunHQ Community). Each decides its edition; this module
 * knows only the ServerEdition interface.
 */
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadConfig, setConfig, type AuthMode, type Config, type LoadConfigOptions } from './config.js';
import { startServer } from './server.js';
import type { ServerEdition } from './edition/serverEdition.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Load .env — in development from each likely place (server/, the project root, the monorepo root). */
export function loadEnvFiles(): void {
  if (process.env.NODE_ENV !== 'production') {
    dotenv.config({ path: path.resolve(__dirname, '../.env') });      // server/.env
    dotenv.config({ path: path.resolve(__dirname, '../../.env') });   // project root .env
    dotenv.config({ path: path.resolve(__dirname, '../../../.env') }); // monorepo root .env
  } else {
    dotenv.config();
  }
}

export interface ServerMainOptions {
  /** The entry point's edition, built from the resolved config. */
  edition: (config: Config) => ServerEdition;
  /** The auth mode when `AUTH_MODE` is unset (config.ts `loadConfig`). */
  defaultAuthMode?: AuthMode;
  /** The preview domain when `PREVIEW_DOMAIN` is unset (config.ts `LoadConfigOptions.defaultPreviewDomain`). */
  defaultPreviewDomain?: LoadConfigOptions['defaultPreviewDomain'];
  /** Where projects' folders go when `PROJECT_BASE_DIR` is unset (config.ts `LoadConfigOptions.defaultProjectBaseDir`). */
  defaultProjectBaseDir?: LoadConfigOptions['defaultProjectBaseDir'];
  /** Said once the config is known, before the server starts. */
  announce?: (config: Config) => void;
}

/** Global error handlers, so nothing crashes silently. */
export function logUncaughtErrors(): void {
  process.on('uncaughtException', (err) => {
    console.error('[Server] UNCAUGHT EXCEPTION:', err);
    console.error(err.stack);
  });
  process.on('unhandledRejection', (reason, promise) => {
    console.error('[Server] UNHANDLED REJECTION at:', promise);
    console.error('[Server] Reason:', reason);
  });
}

/** Start the server from the environment's config and keep it running until a signal stops it. */
export async function runServerMain(options: ServerMainOptions): Promise<void> {
  // Loaded once, here, with the entry point's defaults; every later getConfig() reads this one.
  const config = loadConfig({ defaultAuthMode: options.defaultAuthMode, defaultPreviewDomain: options.defaultPreviewDomain, defaultProjectBaseDir: options.defaultProjectBaseDir });
  setConfig(config);
  options.announce?.(config);

  const server = await startServer({
    port: config.port,
    host: config.host,
    serverId: config.serverId,
    serverName: config.serverName ?? undefined,
    authMode: config.authMode,
    ...(config.local ? { local: config.local } : {}),
    staticToken: config.staticToken ?? undefined,
    serverToken: config.serverToken ?? undefined,
    cloudApiUrl: config.cloudApiUrl ?? undefined,
    serverSessionPublicKey: config.serverSessionPublicKey ?? undefined,
    apiUrl: config.apiUrl ?? undefined,
    anthropicApiKey: config.anthropicApiKey ?? undefined,
    databasePath: config.databasePath,
    dataDir: config.dataDir,
    ...(config.projectBaseDir ? { projectBaseDir: config.projectBaseDir } : {}),
    version: config.version,
    release: config.release,
    previewDomain: config.previewDomain ?? undefined,
    clientUrl: config.clientUrl ?? undefined,
    previewWidgetJsUrl: config.previewWidgetJsUrl ?? undefined,
  }, options.edition(config));

  // Handle shutdown signals — pass signal name so close() can log the reason
  const shutdown = async (signal: string) => {
    await server.close(signal);
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/**
 * Whether the module at `moduleUrl` is the script node / tsx / ts-node was
 * asked to run, `entryFile` being its basename without extension. PM2 sets
 * process.argv[1] to its own ProcessContainerFork.js, so a pm2-managed server
 * (ALLOW_HOT_DEPLOY, staging) is told by the caller instead.
 */
export function isEntryModule(moduleUrl: string, entryFile: string): boolean {
  const scriptArg = process.argv[1];
  if (!scriptArg) return false;

  // Normalize paths for comparison
  const normalizedScript = scriptArg.replace(/\\/g, '/').toLowerCase();
  const normalizedUrl = moduleUrl.replace(/\\/g, '/').toLowerCase();
  const name = entryFile.toLowerCase();

  // The script is this entry file, in the server's src/ or dist/
  if (normalizedScript.endsWith(`/${name}.ts`) || normalizedScript.endsWith(`/${name}.js`)) {
    if (normalizedScript.includes('/server/src/') || normalizedScript.includes('/server/dist/')) {
      return true;
    }
  }

  // Also check direct URL match (with file:// prefix handling)
  const urlPath = normalizedUrl.replace('file:///', '').replace('file://', '');
  return normalizedScript === urlPath || normalizedScript.endsWith(urlPath);
}
