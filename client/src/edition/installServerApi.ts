/**
 * The `window.server` bridge, created at boot (main.tsx) and handed to the
 * edition to add what only it has (edition/types.ts `extendServerApi`).
 */
import { initServerApi, type ServerApi } from '@runhq/ui';
import type { EditionEntry } from './types';

export function installServerApi(edition: Pick<EditionEntry, 'extendServerApi'>, init: () => ServerApi = initServerApi): ServerApi {
  // Two statements: an optional call skips evaluating its arguments when the
  // edition has no hook (Community), and the bridge must exist regardless.
  const api = init();
  edition.extendServerApi?.(api);
  return api;
}
