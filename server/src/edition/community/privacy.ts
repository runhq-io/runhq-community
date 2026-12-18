/**
 * The privacy classes of the doors only Community mounts (http/privacyRegistry.ts explains the classes): sign-in and
 * accounts (accounts/routes.ts), the notification inbox (tasks/notificationRoutes.ts), the server's GitHub token
 * (github/githubCredentialRoutes.ts) and the web app it serves itself (accounts/webClient.ts). privacy.test.ts checks
 * this list against Community's real route table.
 */
import type { EditionDoorClasses, PrivacyClass } from '../../http/privacyRegistry.js';

const SIGN_IN = 'signing in and setting up, before anyone is known; names no job content (accounts/routes.ts)';
const ACCOUNTS = 'the server’s accounts and their sessions (accounts/routes.ts); names no job content';
const WEB_APP = 'the web app’s own files (accounts/webClient.ts): the same for every caller, names no job content';

export const COMMUNITY_HTTP_PRIVACY: Readonly<Record<string, PrivacyClass>> = {
  'GET /auth/state': { public: SIGN_IN },
  'POST /auth/token': { public: SIGN_IN },
  'POST /auth/setup': { public: SIGN_IN },
  'POST /auth/login': { public: SIGN_IN },
  'POST /auth/logout': { public: SIGN_IN },
  'POST /auth/invite/accept': { public: SIGN_IN },
  'POST /auth/password': { unrelated: ACCOUNTS },
  'GET /auth/sessions': { unrelated: ACCOUNTS },
  'DELETE /auth/sessions/:id': { unrelated: ACCOUNTS },
  'GET /auth/users': { unrelated: ACCOUNTS },
  'POST /auth/users': { unrelated: ACCOUNTS },
  'PATCH /auth/users/:id': { unrelated: ACCOUNTS },
  'DELETE /auth/users/:id': { unrelated: ACCOUNTS },
  // A sign-in ticket for one preview port (accounts/previewSignIn.ts). It names nothing; whether its holder may see the
  // port is the preview proxy's to judge on every request (a private job's port stays its member's).
  'POST /auth/preview-ticket': { unrelated: 'a single-use preview sign-in ticket for the caller’s own session; names no job content' },
  // The caller's own inbox; every id a request names is still checked.
  'GET /api/notifications': { privacy: 'denyByDefault' },
  'PATCH /api/notifications/:id{[0-9a-fA-F-]{36}}': { privacy: 'denyByDefault' },
  'POST /api/notifications/archive': { privacy: 'denyByDefault' },
  'POST /api/notifications/mark-all-read': { privacy: 'denyByDefault' },
  'POST /api/notifications/mark-read': { privacy: 'denyByDefault' },
  'GET /api/settings/github': { unrelated: 'the server’s GitHub access (administrators); names no job content' },
  'PUT /api/settings/github/token': { unrelated: 'sets the server’s GitHub token (administrators); names no job content' },
  'DELETE /api/settings/github/token': { unrelated: 'removes the server’s GitHub token (administrators); names no job content' },
  'GET /*': { public: WEB_APP },
  'HEAD /*': { public: WEB_APP },
};

export const COMMUNITY_DOORS: EditionDoorClasses = { privacy: COMMUNITY_HTTP_PRIVACY };
