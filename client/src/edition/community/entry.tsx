/**
 * The Community edition: one server — the
 * origin that served this app — and its local accounts. Nothing here talks to
 * RunHQ cloud.
 */
import { bootstrapAuth, configureAuthBackend, configureCookieSession } from '@runhq/ui';
import {
  exchangeOwnerToken,
  localAuthBackend,
  localCsrfHeaders,
  takeOwnerTokenFromUrl,
} from '@runhq/ui/edition/localAuth';
import { loadSingleServer } from '@runhq/ui/edition/singleServer';
import type { EditionEntry } from '../types';
import CommunityApp from './CommunityApp';

/** The one-time owner token the server printed, taken off the address bar before routing. */
let ownerToken: string | null = null;

export const edition: EditionEntry = {
  beforeRouting() {
    // Accounts are the server's own; the workspace session is its cookie.
    configureAuthBackend(localAuthBackend);
    configureCookieSession({ headers: localCsrfHeaders });
    ownerToken = takeOwnerTokenFromUrl();
  },
  startSession() {
    void (async () => {
      // The server's id and name (`/info`) before anything routes to it.
      await loadSingleServer().catch(() => {});
      await bootstrapAuth();
      if (ownerToken) {
        const token = ownerToken;
        ownerToken = null;
        // A refused token is said on the setup page (useLocalAuthStore.ownerTokenError).
        await exchangeOwnerToken(token).catch(() => {});
      }
    })();
  },
  App: CommunityApp,
};
