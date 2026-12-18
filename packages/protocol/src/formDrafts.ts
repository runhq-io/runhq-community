/**
 * Unsent "create" forms (New Job, New Task), kept per (workspace, user, kind)
 * so a reload, a closed tab or a dropped connection never costs the person
 * what they typed.
 *
 * Each kind holds AT MOST ONE draft per user — the form it belongs to only
 * ever composes one thing at a time — so the store is bounded by
 * users × kinds, and a kind is a closed vocabulary rather than a free key.
 *
 * Two copies exist on purpose: the browser's localStorage, which is written
 * synchronously and survives the workspace server being unreachable, and the
 * workspace server's row, which survives the browser (another device, cleared
 * storage). They reconcile by `updatedAt`: the later write wins on both sides.
 * Clearing a draft (it was sent, or discarded) is itself a write — a
 * `draft: null` tombstone — so a clear made offline still beats the older
 * draft the server is holding once it arrives.
 */
export const FORM_DRAFT_KINDS = ['job', 'todo'] as const;
export type FormDraftKind = (typeof FORM_DRAFT_KINDS)[number];

export function isFormDraftKind(value: unknown): value is FormDraftKind {
  return typeof value === 'string' && (FORM_DRAFT_KINDS as readonly string[]).includes(value);
}

/**
 * The form's state, as the client serialized it. Opaque to the server — the
 * client owns each kind's shape and re-validates it on read — and bounded so
 * one user cannot fill the workspace database with a "draft". 256 KB is far
 * past any description a person types (attachments are stored by reference,
 * not inline).
 */
export const MAX_FORM_DRAFT_LENGTH = 256 * 1024;

/** One kind's draft as stored on either side. */
export interface FormDraftRecord {
  /** JSON the client wrote, or null once the draft was sent or discarded. */
  draft: string | null;
  /** Client-assigned write time (ms). The later write wins. */
  updatedAt: number;
}
