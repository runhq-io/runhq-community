/**
 * sessionRefusal — pure policy for reading the session endpoint's REFUSAL
 * bodies (`POST /api/servers/:id/session`).
 *
 * Keyed on the BODY — the structured flag / `code` — never on the status. The
 * API answers these with 409; an API from before that
 * answered 503, which the API host's edge replaces with a body-less 504, so the
 * status alone never told them apart and never reached the client intact. A
 * bare 502-504 (the edge's own) still goes to ServerPage's re-fetch fallback.
 *
 *   - `{ provisioning: true }`      — no machine yet; poll `GET /api/servers/:id`
 *     until it comes up. (An older API said so only in the prose:
 *     `503 { error: '…provisioning…' }`, still accepted.)
 *   - `{ starting: true }`          — machine is coming up, OR another op holds
 *     the server's lock (`code: 'server_busy'`, `busyOp: <kind>`). Retryable:
 *     re-POST the session on an interval until the fast-path succeeds.
 *   - `{ quarantined: true }`       — TERMINAL. The workspace is fenced off for
 *     operator attention and NOTHING clears that but a human. Polling it is an
 *     infinite spinner.
 *   - `{ machineMissing: true }`    — TERMINAL. The provider 404s the machine id
 *     the row points at: it has been reaped and no wake will ever find it. The
 *     volume survives, so unlike a quarantine the OWNER can fix this — by
 *     rebuilding the machine onto the existing disk.
 *   - `{ machineOffline: true }`    — a BYOD workspace (the user's OWN machine)
 *     that is not heartbeating. Nothing RunHQ does can wake it, so it is never
 *     a spinner or a poll of the session: the page explains how to start it
 *     (or, if it never connected, shows the setup command) and reconnects when
 *     the machine reports in.
 *   - `402 { creditSuspended: true }` — TERMINAL until paid for. The owner's
 *     credit ran out and the grace period has ended, so the BE refuses to start
 *     the machine. The OWNER fixes it by subscribing or adding credits; nobody
 *     else can, so members are told to ask them.
 *
 * Both retryable/terminal decisions live here, as pure functions over the parsed
 * body, so they can be tested without standing up the whole page (the precedent
 * is connectRetry.ts, next door).
 */

/**
 * The op kinds the backend's per-server lock can be held by — mirrors
 * the RunHQ cloud API's `LockKind`.
 *
 * ALLOW-LIST, not a passthrough: the value is interpolated into an i18n key
 * (`serverBusy_<op>`), so an unknown/hostile string must never reach `t()`. A
 * kind we do not have copy for degrades to the generic "starting" label rather
 * than rendering a raw key or an attacker-chosen one.
 */
const SERVER_OP_KINDS = [
  'host_migration',
  'change_region',
  'change_tier',
  'restart',
  'rebuild',
  'reprovision',
  'wake',
  'create',
  'delete',
  'admin_delete',
  'app_migration',
  'extend_volume',
  'auto_heal',
  'auto_suspend',
  'credit_suspend',
  'image_reconcile',
  'tunnel_config',
  'ownership_transfer',
] as const;

export type ServerOpKind = (typeof SERVER_OP_KINDS)[number];

/** A session refusal body, as far as this module cares about it. */
export interface SessionRefusalBody {
  error?: unknown;
  starting?: unknown;
  provisioning?: unknown;
  quarantined?: unknown;
  machineMissing?: unknown;
  creditSuspended?: unknown;
  /** ISO-8601: when the grace period ended (set with `creditSuspended`). */
  graceEndedAt?: unknown;
  code?: unknown;
  busyOp?: unknown;
  machineOffline?: unknown;
  neverConnected?: unknown;
  containerName?: unknown;
}

/** A refusal at all — the flags below only ever ride on one (any 4xx/5xx). */
function isRefusal(status: number): boolean {
  return status >= 400;
}

/**
 * True when this refusal says the workspace is QUARANTINED: broken in a way only
 * an operator can resolve. Terminal — the caller must show an explanation, never
 * a spinner and never a poll.
 *
 * Keyed on the structured `quarantined` flag, never on the prose (localized,
 * rephrasable and, deliberately, free of forensic detail) or the status (409 now,
 * 503 from an older API).
 */
export function isQuarantineRefusal(status: number, body: SessionRefusalBody | null | undefined): boolean {
  return isRefusal(status) && body?.quarantined === true;
}

/**
 * True when this refusal says the workspace's MACHINE IS GONE: the provider
 * returns a definitive 404 for the machine id the row points at. Terminal — no
 * wake will ever find it, so the caller must show an explanation, never a
 * spinner and never a poll.
 *
 * Distinct from a quarantine in what the user can do about it: the disk is
 * untouched, so the owner can rebuild onto it rather than wait for an operator.
 *
 * Keyed on the structured flag, never on the prose — the message is localized
 * and rephrasable, and "not found" is far too common a substring to trust.
 */
export function isMachineMissingRefusal(status: number, body: SessionRefusalBody | null | undefined): boolean {
  return isRefusal(status) && body?.machineMissing === true;
}

/**
 * True when this refusal says the workspace has NO MACHINE YET (being built, or
 * moved to a new host): the page shows the provisioning screen and polls the
 * server row. Keyed on `provisioning: true`; an older API said it only as
 * `503 { error: '…provisioning…' }`, accepted while one can still answer.
 */
export function isProvisioningRefusal(status: number, body: SessionRefusalBody | null | undefined): boolean {
  if (!isRefusal(status) || !body) return false;
  if (body.provisioning === true) return true;
  return status === 503 && typeof body.error === 'string' && body.error.includes('provisioning');
}

/**
 * True when this refusal says the workspace is STARTING — or another operation
 * holds its lock (`code: 'server_busy'`): retryable, so the page re-asks for the
 * session on an interval. Keyed on `starting: true` alone (409 now, 503 from an
 * older API).
 */
export function isStartingRefusal(status: number, body: SessionRefusalBody | null | undefined): boolean {
  return isRefusal(status) && body?.starting === true;
}

/**
 * True when this refusal says the workspace is SUSPENDED FOR EXHAUSTED CREDIT:
 * the owner's balance hit zero, the grace period ran out, and the BE will not
 * start the machine until the balance is funded. Terminal for the page — no
 * spinner, no poll — but not a dead end: the owner is sent to billing, and a
 * "check again" re-asks once they have paid.
 *
 * A 402, because it is literally payment required; keyed on the structured flag,
 * never the prose, and never confused with the other 402, `plan_required`.
 */
export function isCreditSuspendedRefusal(status: number, body: SessionRefusalBody | null | undefined): boolean {
  return status === 402 && body?.creditSuspended === true;
}

/**
 * True when this refusal says the workspace's OWNER'S PLAN DOESN'T INCLUDE IT
 * (e.g. a cloud workspace whose owner is on RunHQ Free, which runs workspaces
 * only on the owner's own computers). Terminal like a credit suspension: the owner is sent to choose a plan, members are told to
 * ask them. The body's `error` is the API's own sentence, shown as it came.
 */
export function isPlanRequiredRefusal(status: number, body: SessionRefusalBody | null | undefined): boolean {
  return status === 402 && body?.code === 'plan_required';
}

/**
 * The i18n key describing WHY a `{ starting: true }` refusal is not ready yet, or
 * null when the body names no (known) lock holder — an ordinary cold boot, which
 * the caller labels with its existing `serverStarting` copy.
 *
 * A lock-out is an entirely ordinary event (Restart, then reload the page), so
 * the user should read "Restart in progress…", not a bare spinner.
 */
export function busyOpLabelKey(body: SessionRefusalBody | null | undefined): string | null {
  if (!body || body.code !== 'server_busy') return null;
  const op = body.busyOp;
  if (typeof op !== 'string') return null;
  if (!(SERVER_OP_KINDS as readonly string[]).includes(op)) return null;
  return `serverBusy_${op as ServerOpKind}`;
}
