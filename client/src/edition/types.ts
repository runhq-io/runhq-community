/**
 * What an edition's entry module gives main.tsx. `@edition/entry` resolves,
 * at build time, to `cloud/entry.tsx` or `community/entry.tsx`
 * (vite.config.ts), so only one edition's boot, routes and sign-in are in a
 * bundle.
 */
import type React from 'react';
import type { ServerApi } from '@runhq/ui';
import type { EditionCatalogs } from '../i18n';

export interface EditionEntry {
  /** Before the router first reads the address bar: take what the URL carries and tidy it. */
  beforeRouting(): void;
  /**
   * Right after the `window.server` bridge exists, before anything connects:
   * add what only this edition has to it (the cloud's billing, computers and
   * edge access — packages/ui/src/ee/cloudEdition.ts).
   */
  extendServerApi?(api: ServerApi): void;
  /** Once the platform is configured, before the first render: start the session. */
  startSession(): void;
  /** The app: its shell and its route manifest. */
  App: React.ComponentType;
  /** Translation namespaces only this edition has (the cloud's addresses and plans), added to the shared catalogs. */
  catalogs?: EditionCatalogs;
}
