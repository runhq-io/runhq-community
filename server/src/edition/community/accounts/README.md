# RunHQ Community sign-in (`AUTH_MODE=local`)

Community always signs in; there is no unauthenticated mode. `AUTH_MODE`
defaults to `local` in `main.community`, and any other mode is refused there.

## First run

With no owner account, each start writes a fresh 256-bit token to
`<DATA_DIR>/owner-token` (mode 0600; the server refuses a data dir that other
users can write) and prints a one-time link:

    http://127.0.0.1:3001/?token=…

The app takes the token off the address bar and trades it at
`POST /auth/token` for a one-hour setup session. That session can do one thing:
create the owner (`POST /auth/setup`). Creating the owner deletes the token
file, ends every setup session and opens a new session for the owner.

## Sessions

- A session is a random 256-bit token. Only its SHA-256 is stored
  (`local_sessions`). It lasts 30 days, and every sign-in issues a new one.
- Browsers hold it in an `HttpOnly; SameSite=Strict; Path=/` cookie
  (`runhq_session`). Over TLS (`TLS_CERT_FILE` or `RUNHQ_TRUST_PROXY_TLS`) the
  cookie is `__Host-runhq_session` with `Secure`.
- Writes made with the cookie (any method other than GET/HEAD/OPTIONS) must
  send `X-RunHQ-CSRF`. That header is an HMAC of the session id, or of the
  `runhq_visit` cookie before sign-in. The key is `<DATA_DIR>/local-auth.key`
  (0600). `GET /auth/state` hands out the header value.
- `/api`, `/ws` and the dictation socket all accept the cookie. Scripts can
  send the same token as `Authorization: Bearer`, which needs no CSRF header.
- Sessions end on sign-out, revocation (`DELETE /auth/sessions/:id`), password
  change (every other session ends), account removal, or expiry. Sockets open
  on an ended session close at once (`WorkspaceNetworkPolicy.addSessionSource`).
- Local sessions never leave the server, so nothing forwards them as a
  credential to another service.

## Accounts

- Passwords: argon2id (19 MiB, t=2, p=1), PHC strings, 10–1024 characters.
- Sign-in fails the same way, with the same cost, whether the email has an
  account or not.
- After 10 failed attempts in 15 minutes, an address or account is throttled.
  The count is kept in memory.
- The owner (exactly one) or an admin invites people with `POST /auth/users`.
  The server sends no email: the answer is the link to give the person
  (`/invite/accept?token=…`, valid for 7 days, single use).
- Who is an admin is a server role: the `Admin` role, with the administrator
  permission, managed through RoleService. The roles screen and the accounts
  screen therefore show the same assignment.

## What browsers may ask (requestGuard.ts)

Every HTTP request and WebSocket upgrade must pass these checks:

- `Host`: a loopback name, `RUNHQ_PUBLIC_HOSTNAME`, or a preview host
  (`<port>-<label>.<preview domain>`, exactly what the preview proxy serves).
  This blocks DNS rebinding.
- `Origin`, when sent: exactly this server's origin. Pages on other ports of
  the same computer are refused.
- Without `Origin`: nothing the browser marks as cross-origin
  (`Sec-Fetch-Site`), except top-level page loads of the app.

The path-based preview proxy (`/preview-proxy/<port>`) is refused on every app
host, because it would run a project's own pages on the app's origin.

## Previews

Each preview gets its own origin.

- **On this computer (no `RUNHQ_PUBLIC_HOSTNAME`)** previews work with no
  setup: port 5173 is `http://5173-local.localhost:3001` (the server's own
  port and scheme). Browsers resolve every `*.localhost` to loopback themselves
  (RFC 6761). Each `*.localhost` name is its own site, so a preview is
  cross-site to the app at `localhost` / `127.0.0.1`. The session cookie is
  host-only and `SameSite=Strict`, so it never reaches a preview, and the
  request guard refuses a preview page's requests to the app. A preview's own
  auth cookie is host-only too (browsers refuse `Domain=localhost`).
- **Under `RUNHQ_PUBLIC_HOSTNAME`** `*.localhost` would be the visitor's own
  computer, so there is no default: set `PREVIEW_DOMAIN=<domain>` with
  wildcard DNS `*.<domain>` pointing at this server. Without it there are no
  previews (the server says so at start).
- `PREVIEW_DOMAIN` always wins; `PREVIEW_DOMAIN=` (empty) turns previews off.

The server announces the origin shape (`loopbackPreviewOrigin` in `/info` and
the initial state); the app builds preview addresses from it
(`packages/ui` `buildPreviewUrl`).

### Signing a browser in to a preview

The app's session cookie never reaches a preview, and the app cannot read it
to put a token in the preview's address. So (`previewSignIn.ts`):

1. The app asks `POST /auth/preview-ticket` `{ port }`, with its session cookie
   and CSRF header. The answer is a ticket: 256 random bits, kept only as a
   SHA-256 in memory, valid once, for one minute, for that session, that port
   and that preview host. Setup sessions and other origins get none.
2. The app opens `<preview origin>/<path>?__runhq_preview_ticket=<ticket>`.
3. The preview proxy trades the ticket and redirects to the same address
   without it (`http/preview-proxy.ts` `answerPreviewTicket`). The redirect
   sets `preview_token-local`: host-only, HttpOnly. It holds a preview session
   token (`rhqpv1.…`), never the session token. That token names the person,
   the session and the port, and opens that port only. It lasts a day at most,
   and never longer than the session. A spent, expired or wrong ticket gets a
   page saying to open the preview from RunHQ again.

The preview token ends with its session: sign-out, revocation, password change
or account removal (`AccessPolicy.addSessionSource`). Open preview sockets
close at once. It is signed with `<DATA_DIR>/preview-session.key`, made once
with mode 0600 (no `SERVER_TOKEN` here). Neither the ticket nor the cookie
reaches the project. Scripts can still send `?token=<session>` or a bearer;
the cookie then holds a preview token for that session too.

### The preview pane (iframe)

The app's Preview pane and Browser tabs show previews in an `<iframe>`. The
request guard allows that for preview hosts only (`Sec-Fetch-Dest: iframe`
page loads); the app's own hosts still refuse every frame. A navigation
carries no `Origin`, so this server cannot see who frames a preview. The
browser enforces it instead: every preview response carries
`Content-Security-Policy: frame-ancestors` with the app's origins only, so
another site cannot frame a signed-in preview (clickjacking). The proxy drops
the project's own CSP and `X-Frame-Options`, as in the cloud.

In the pane the preview is a third party. A ticket opened in a frame sets the
cookie `SameSite=None; Secure; Partitioned`: kept for frames under the app's
site only. `*.localhost` is a secure context, so browsers keep `Secure` there
over plain http. A ticket opened in a tab sets a first-party cookie with the
default attributes.

The code: `../previewDomain.ts` (the default), `http/preview-host.ts` (loopback
origins, cookie scope), `previewSignIn.ts` (tickets).

## Serving beyond this computer

The server listens on `127.0.0.1` unless `HOST` says otherwise. Off loopback it
refuses to start without TLS. Use one of:

- **Its own certificate:** set `TLS_CERT_FILE` and `TLS_KEY_FILE` (PEM). Set
  `RUNHQ_PUBLIC_HOSTNAME` to the name in the certificate.
- **A TLS proxy** (Caddy, Tailscale Serve): keep `HOST=127.0.0.1`. Point the
  proxy at the port and set `RUNHQ_TRUST_PROXY_TLS=1` and
  `RUNHQ_PUBLIC_HOSTNAME=<the proxy's name>`.

**In a container** (`community/public/docker`) the server listens on every
interface of the container, and the host publishes the port on its loopback
only (`127.0.0.1:3001:3001`). `RUNHQ_PUBLISHED_AT=127.0.0.1:3001` says so: the
listener then needs no TLS, and the sign-in link and the previews' port use that
address. Only a loopback address is taken (config.ts `parsePublishedAt`);
publishing the port beyond the host needs TLS as above.

## A taken port

If the port is in use, the server refuses to start and names the port. It
never stops the program holding it. Choose another with `PORT=`
(`../takenPort.ts`).

## Known limits

- **Cookies are shared across ports.** Browsers send the `localhost` session
  cookie to every port on `localhost`. Another web server on this computer
  (say, a project's dev server on `localhost:5173`) receives the cookie if you
  open it in the same browser. To avoid this, run Community under its own name
  (`RUNHQ_PUBLIC_HOSTNAME` behind a TLS proxy) or in a separate browser profile.
- **Shared throttle behind a proxy.** Behind a same-host proxy every client has
  the same address, so the per-address throttle is shared.
- **Previews under your own `PREVIEW_DOMAIN`:** the app signs browsers in to
  this server's loopback preview origins only. Under a wildcard domain of your
  own, `POST /auth/preview-ticket` answers `previews_unavailable`, and the
  app's preview addresses do not open; scripts can still use `?token=`.
- **The app at `[::1]` cannot frame previews:** CSP cannot name an IPv6
  address. Open the app at `localhost` or `127.0.0.1`.
- **A project's own login in the pane:** cookies the project sets itself keep
  their attributes. Its `SameSite=Lax` cookies are not sent to a third-party
  frame, so its own sign-in may not hold in the pane. Open it in a tab.
- **Safari (not verified):** Safari has refused `Secure` cookies from
  `http://localhost` and blocks third-party cookies, so the pane may stay
  signed out there. A tab should work (its cookie is not `Secure`).
- **Tickets live in memory:** a restart spends every ticket. Preview cookies
  already set keep working (the key is on disk).
- **Not built yet:** TOTP and passkeys.
