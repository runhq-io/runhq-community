/**
 * Filesystem path constants for the server.
 *
 * Centralizing these here means a project-folder layout change (or, more
 * commonly, an env-var override in tests) edits exactly one file rather than
 * leaking literals across the route + service layers.
 */

/** The cloud workspace's project base directory: its persistent volume (fly.server.toml). */
export const CLOUD_PROJECT_BASE_DIR = '/app/data/home';

let configuredBaseDir: string | null = null;

/** Set once by startServer from config.projectBaseDir (the edition's default unless PROJECT_BASE_DIR says otherwise). */
export function setProjectBaseDir(dir: string | null): void {
  configuredBaseDir = dir;
}

/**
 * Base directory under which new per-project folders are created when a
 * project is created with a folderName, and the default startingFolder of one
 * created without (API callers that predate folderName). `PROJECT_BASE_DIR`
 * overrides it; otherwise the server's config (the edition decides the default:
 * the cloud workspace's volume, or Community's `<DATA_DIR>/projects`).
 *
 * Read lazily (via a function rather than a top-level constant) so tests can
 * set/unset the env var per-test without resetting Node's module cache.
 */
export function getProjectBaseDir(): string {
  return process.env.PROJECT_BASE_DIR ?? configuredBaseDir ?? CLOUD_PROJECT_BASE_DIR;
}
