/**
 * Signing a browser in to a preview (README.md, "Previews").
 *
 * A preview is served on its own origin (`<port>-local.localhost:<server
 * port>`), which the app's session cookie never reaches, and the app cannot
 * read that HttpOnly cookie to hand the preview a credential itself. So the
 * app asks its own server for a ticket (`POST /auth/preview-ticket`, a
 * cookie-authenticated, CSRF-protected write) and opens the preview with it
 * (`?__runhq_preview_ticket=`). The preview proxy trades the ticket, once, for
 * a preview session token it keeps in that origin's own cookie
 * (http/preview-proxy.ts `answerPreviewTicket`).
 *
 * A ticket:
 *   - is 256 random bits, held only as its SHA-256, in memory (a restart spends
 *     every ticket);
 *   - works once and for one minute, on the one preview host it was made for
 *     (the port and the server's own preview origin);
 *   - stands for the session that asked for it, and is worth nothing once that
 *     session has ended or its account is gone.
 *
 * The preview credential it buys (services/preview/previewSessionToken.ts) is
 * not the session: it opens that one port's previews and nothing else, names
 * the session it came from, so it ends with that session (sign-out,
 * revocation, password change: `AccessPolicy.addSessionSource`), and lasts a
 * day at most. It is signed with `<DATA_DIR>/preview-session.key` (0600, made
 * once), since a Community server has no SERVER_TOKEN to derive a key from.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { EditionPreviewSignIn } from '../../serverEdition.js';
import type { PreviewSessionClaims } from '../../../services/preview/previewSessionToken.js';
import { AccountError } from './accountError.js';
import type { LocalAccounts, SignedInSession } from './LocalAccounts.js';

/** How long a ticket waits to be used: the app opens the preview the moment it has one. */
export const PREVIEW_TICKET_TTL_MS = 60 * 1000;
/** The longest a preview credential lasts (it ends sooner with its session). */
export const PREVIEW_CREDENTIAL_TTL_MS = 24 * 60 * 60 * 1000;
/** Where the preview session token key is kept, in the data dir. */
export const PREVIEW_SESSION_KEY_FILE = 'preview-session.key';
/** Tickets waiting at once; past it the oldest is dropped (each is one person's click, used within a second). */
const MAX_PENDING_TICKETS = 1024;

/** What a ticket stands for until it is used. */
export interface PreviewTicketGrant {
  sessionId: string;
  accountId: string;
  port: number;
  /** The preview host (`Host`, lowercase) it may be presented on. */
  host: string;
}

const digest = (ticket: string): string => createHash('sha256').update(ticket, 'utf8').digest('base64url');

/** The tickets made and not yet used: single-use, short-lived, kept only as hashes. */
export class PreviewTickets {
  private readonly pending = new Map<string, PreviewTicketGrant & { expiresAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(grant: PreviewTicketGrant): { ticket: string; expiresAt: number } {
    this.prune();
    while (this.pending.size >= MAX_PENDING_TICKETS) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    const ticket = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + PREVIEW_TICKET_TTL_MS;
    this.pending.set(digest(ticket), { ...grant, expiresAt });
    return { ticket, expiresAt };
  }

  /** What `ticket` stands for, or null when it is unknown, used or expired. Spends it. */
  take(ticket: string): PreviewTicketGrant | null {
    if (ticket.length === 0 || ticket.length > 128) return null;
    const key = digest(ticket);
    const grant = this.pending.get(key);
    if (!grant) return null;
    this.pending.delete(key);
    if (grant.expiresAt <= this.now()) return null;
    return { sessionId: grant.sessionId, accountId: grant.accountId, port: grant.port, host: grant.host };
  }

  get size(): number {
    return this.pending.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, grant] of this.pending) if (grant.expiresAt <= now) this.pending.delete(key);
  }
}

export interface LocalPreviewSignInOptions {
  accounts: LocalAccounts;
  /** The preview session token key (PREVIEW_SESSION_KEY_FILE). */
  key: Buffer;
  /** The origin port `port`'s preview is served at (`http://5173-local.localhost:3001`); null without one of this server's own. */
  previewOrigin: (port: number) => string | null;
  /** The origins the app is served at: the only pages that may frame a preview. */
  appOrigins: () => readonly string[];
  /** The port this server listens on: the workspace, never a preview. */
  ownPort: () => number;
  now?: () => number;
}

export class LocalPreviewSignIn implements EditionPreviewSignIn {
  readonly sessionTokenKey: string;
  private readonly tickets: PreviewTickets;
  private readonly now: () => number;

  constructor(private readonly options: LocalPreviewSignInOptions) {
    this.now = options.now ?? Date.now;
    this.tickets = new PreviewTickets(this.now);
    this.sessionTokenKey = options.key.toString('base64url');
  }

  /** A ticket that signs a browser in to port `port`'s preview as `signedIn`'s session. */
  issue(signedIn: SignedInSession, port: unknown): { ticket: string; expiresAt: number } {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 || port === this.options.ownPort()) {
      throw new AccountError('invalid_port', 400, 'Choose the port of a preview.');
    }
    const origin = this.options.previewOrigin(port);
    if (!origin) {
      throw new AccountError('previews_unavailable', 409, 'This server has no preview addresses of its own (accounts/README.md, "Previews").');
    }
    return this.tickets.issue({
      sessionId: signedIn.session.id,
      accountId: signedIn.account.id,
      port,
      host: new URL(origin).host,
    });
  }

  redeemTicket(ticket: string, target: { port: number; host: string }): PreviewSessionClaims | null {
    const grant = this.tickets.take(ticket);
    if (!grant || grant.port !== target.port || grant.host !== target.host.toLowerCase()) return null;
    const live = this.options.accounts.liveUserSession(grant.sessionId);
    if (!live || live.account.id !== grant.accountId) return null;
    return {
      userId: live.account.id,
      userName: live.account.name,
      isOwner: live.account.isOwner,
      expMs: Math.min(live.session.expiresAt, this.now() + PREVIEW_CREDENTIAL_TTL_MS),
      issuedAtMs: live.session.createdAt,
      sessionId: live.session.id,
      port: grant.port,
    };
  }

  frameAncestors(): string {
    return this.options.appOrigins().join(' ');
  }
}
