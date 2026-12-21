/**
 * Every path the app routes — the one table `App`'s `<Routes>` is drawn from
 * and that "is this a page of the app?" is answered against.
 *
 * The question matters wherever a path arrives from outside the router: a
 * chat message can write `/server/…/jobs/job_…` (a page) or
 * `/app/data/home/src/app.ts:12` (a file on the workspace — the link format
 * Codex is told to use), and both are same-origin paths. Only the route table
 * tells them apart, so it lives here rather than as string literals in JSX.
 */
import { matchRoutes } from 'react-router';

export const APP_ROUTES = {
  login: '/login',
  signup: '/signup',
  mfaVerify: '/mfa-verify',
  oauthCallback: '/oauth/callback',
  root: '/',
  servers: '/servers',
  home: '/home',
  homeServers: '/home/servers',
  homePulls: '/home/pulls',
  homeBilling: '/home/billing',
  job: '/job/:token',
  task: '/task/:shortId',
  server: '/server/:serverId/*',
  welcome: '/welcome',
  previewGateway: '/preview-gateway',
  download: '/download',
  githubInstalled: '/github/installed',
  githubConnected: '/github/connected',
  join: '/join/:code',
  inviteAccept: '/invite/accept',
  transferAccept: '/transfer/accept',
  billingSuccess: '/billing/success',
  billingCancel: '/billing/cancel',
  tests: '/tests',
  admin: '/admin/*',
  notifications: '/notifications',
  settings: '/settings',
} as const;

const ROUTE_TABLE = Object.values(APP_ROUTES).map((path) => ({ path }));

/** Whether `pathname` is a page of the app — matched by a route other than the 404 catch-all. */
export function isAppRoute(pathname: string): boolean {
  return (matchRoutes(ROUTE_TABLE, pathname)?.length ?? 0) > 0;
}
