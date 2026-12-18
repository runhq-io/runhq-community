/**
 * What a ticket shows to someone who may not see its sensitive content — the
 * public board, and an unattended assistant turn (rulings R76, R87). ONE
 * definition: the BE's serializers (ticketSensitivityCore) and the
 * workspace's assistant tools both import this file, and the two protocol
 * copies are held byte-identical by protocolSync.test.ts.
 */

/**
 * A ticket's sensitivity state.
 *   - `pending`  — the scan has not returned yet. Withheld from the public.
 *   - `clean`    — scanned, nothing sensitive found. Public text = canonical text.
 *   - `redacted` — scanned, sensitive content found; the public sees a clean summary
 *                  (and/or has sensitive screenshots hidden).
 *   - `failed`   — the scan could not run (model down / no key / no usable summary).
 *                  Withheld, like `pending`: an unscanned ticket is not a safe ticket.
 *                  Distinct from `pending` so a retry sweep can find them.
 */
export type SensitivityStatus = 'pending' | 'clean' | 'redacted' | 'failed';

export const SENSITIVITY_STATUSES: readonly SensitivityStatus[] = ['pending', 'clean', 'redacted', 'failed'];

export function parseSensitivityStatus(v: unknown): SensitivityStatus {
  // Anything unrecognized (including null on a legacy row that predates the column's
  // default) is treated as `clean`: those rows were public before this feature
  // existed and hiding them retroactively would blank every historical board.
  return typeof v === 'string' && (SENSITIVITY_STATUSES as readonly string[]).includes(v)
    ? (v as SensitivityStatus)
    : 'clean';
}

/** True when the public still cannot be shown this ticket's text. */
export function isSensitivityWithheld(status: SensitivityStatus): boolean {
  return status === 'pending' || status === 'failed';
}

/** The stored sensitivity columns of a ticket, as every serializer sees them. */
export interface SensitiveTicketRow {
  title: string;
  description: string | null;
  publicTitle?: string | null;
  publicDescription?: string | null;
  sensitivityStatus?: string | null;
}

/**
 * Who is looking. `canViewSensitive` is the moderator verdict (`moderate_tickets`);
 * `isOwner` is the reporter looking at their own ticket — it is their personal data,
 * and hiding it from them would be absurd (they typed it).
 */
export interface SensitivityViewer {
  canViewSensitive: boolean;
  isOwner: boolean;
}

/** The anonymous public, as a sensitivity viewer — sees redacted text, never unscanned text. */
export const PUBLIC_SENSITIVITY_VIEWER: SensitivityViewer = { canViewSensitive: false, isOwner: false };

/** The text and flags a public surface may render for this ticket. */
export interface PublicTicketText {
  title: string;
  description: string | null;
  /** Something is being hidden from THIS viewer (drives the "details hidden" badge). */
  masked: boolean;
  /** The ticket has not been scanned yet — its body is withheld, not redacted. */
  pendingReview: boolean;
}

/**
 * The ONLY way a public surface may read a ticket's text.
 *
 * Fails closed by construction: a viewer who may not see sensitive data gets the
 * redacted copy, and if no redacted copy exists yet (`pending`/`failed`) they get
 * nothing at all rather than the raw text. A serializer that forgets to call this
 * would be handing out raw text — which is why every list/detail/search path routes
 * through it and the tests below pin each one.
 */
export function publicTicketText(
  row: SensitiveTicketRow,
  viewer: SensitivityViewer,
): PublicTicketText {
  const status = parseSensitivityStatus(row.sensitivityStatus);

  if (viewer.canViewSensitive || viewer.isOwner) {
    return {
      title: row.title,
      description: row.description,
      // Privileged viewers see everything, but still get told that what they are
      // reading is hidden from everyone else.
      masked: status === 'redacted' || isSensitivityWithheld(status),
      pendingReview: isSensitivityWithheld(status),
    };
  }

  if (isSensitivityWithheld(status)) {
    // Not yet known to be safe → withhold the body entirely. The widget renders its
    // own localized "hidden pending review" copy off `pendingReview`.
    return { title: '', description: null, masked: true, pendingReview: true };
  }

  if (status === 'redacted') {
    return {
      // A NULL public column means that field needed no redaction.
      title: row.publicTitle ?? row.title,
      description: row.publicDescription ?? row.description,
      masked: true,
      pendingReview: false,
    };
  }

  return { title: row.title, description: row.description, masked: false, pendingReview: false };
}
