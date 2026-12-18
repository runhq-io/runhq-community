// client/src/lib/autoAssignOutcome.ts
/**
 * Parse the auto-assign outcome the BE records on a widget ticket's metadata
 * (`metadata.autoAssign`, written by WidgetAutoAssign.recordOutcome).
 *
 * Pure and defensive: the metadata blob crosses two services and a sync
 * pipeline, so unknown statuses or malformed shapes return null rather than
 * rendering a wrong claim about why a ticket was (or wasn't) auto-handled.
 */

export const AUTO_ASSIGN_STATUSES = [
  'assigned',
  'needs_clarification',
  'skipped_unsafe',
  'skipped_no_agent',
  'skipped_duplicate',
  'skipped_anon',
  'skipped_unauthorized',
  'skipped_unreviewed_attachments',
  'failed',
] as const;

export type AutoAssignStatus = (typeof AUTO_ASSIGN_STATUSES)[number];

export interface AutoAssignOutcomeView {
  status: AutoAssignStatus;
  reasons: string[];
  agentId: string | null;
  jobId: string | null;
  /** BE canonical task id of the ticket this one duplicates. */
  duplicateOf: string | null;
  /** ISO timestamp the outcome was recorded, when present. */
  at: string | null;
}

export function parseAutoAssignOutcome(
  metadata: Record<string, unknown> | null | undefined,
): AutoAssignOutcomeView | null {
  const raw = metadata?.autoAssign;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const status = obj.status;
  if (typeof status !== 'string' || !(AUTO_ASSIGN_STATUSES as readonly string[]).includes(status)) {
    return null;
  }

  const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

  return {
    status: status as AutoAssignStatus,
    reasons: Array.isArray(obj.reasons) ? obj.reasons.filter((r): r is string => typeof r === 'string') : [],
    agentId: str(obj.agentId),
    jobId: str(obj.jobId),
    duplicateOf: str(obj.duplicateOf),
    at: str(obj.at),
  };
}
