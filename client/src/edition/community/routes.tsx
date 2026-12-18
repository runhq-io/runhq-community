/**
 * The Community edition's route manifest: the workspace and the local
 * account, nothing of RunHQ cloud's.
 *
 * Every page here is imported by this file alone, so a page it leaves out —
 * billing, welcome, create-server, cloud invites, OAuth, MFA, the preview
 * gateway, the tests harness — is not in a Community bundle at all, not
 * merely unrouted. `CLOUD_ONLY_ROUTES` names them, and the manifest test
 * holds the two lists apart.
 */
import type React from 'react';
import { useNavigate } from 'react-router-dom';
import { ServerPage, Settings } from '@/pages/lazyPages';
import { LocalInviteAcceptPage, LocalLoginPage, OwnerSetupPage } from './LocalAuthPages';
import { LocalProtectedRoute } from './LocalProtectedRoute';
import { SingleServerRedirect } from './SingleServerRedirect';
import { NotFound } from './NotFound';

export interface EditionRoute {
  path: string;
  /** Needs someone signed in to this server. */
  signedIn: boolean;
  Page: React.ComponentType;
}

function AccountSettingsRoute() {
  const navigate = useNavigate();
  return <Settings onBack={() => navigate('/')} />;
}

export const COMMUNITY_ROUTES: readonly EditionRoute[] = [
  { path: '/', signedIn: true, Page: SingleServerRedirect },
  { path: '/server/:serverId/*', signedIn: true, Page: ServerPage },
  { path: '/settings', signedIn: true, Page: AccountSettingsRoute },
  { path: '/setup', signedIn: false, Page: OwnerSetupPage },
  { path: '/login', signedIn: false, Page: LocalLoginPage },
  { path: '/invite/accept', signedIn: false, Page: LocalInviteAcceptPage },
  { path: '*', signedIn: false, Page: NotFound },
];

/**
 * The cloud app's routes (App.tsx) with no Community counterpart. Their pages
 * are RunHQ cloud's: accounts on the console, the server fleet, billing.
 */
export const CLOUD_ONLY_ROUTES: readonly string[] = [
  '/signup',
  '/mfa-verify',
  '/oauth/callback',
  '/servers',
  '/home',
  '/home/servers',
  '/home/pulls',
  '/home/billing',
  '/job/:token',
  '/task/:shortId',
  '/welcome',
  '/preview-gateway',
  '/download',
  '/github/installed',
  '/github/connected',
  '/join/:code',
  '/transfer/accept',
  '/billing/success',
  '/billing/cancel',
  '/tests',
  '/admin/*',
  '/notifications',
];

/** A manifest entry as a route element: signed-in pages behind the local sign-in. */
export function routeElement({ signedIn, Page }: EditionRoute): React.ReactNode {
  return signedIn ? <LocalProtectedRoute><Page /></LocalProtectedRoute> : <Page />;
}
