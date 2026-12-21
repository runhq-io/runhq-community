/**
 * What the New Job and New Task forms keep of themselves between visits
 * (stored by stores/formDraftSync.ts). Each parser re-validates a stored
 * draft field by field — it may have been written by an older client, or
 * another device — and drops what it cannot read rather than the whole draft.
 *
 * Choices the person never made are stored as `null`, not as the value the
 * form happened to show: an untouched checkbox or agent picker keeps
 * following its live default when the draft is restored.
 */
import type { NewJobCoderChoice, TodoAttachment, TodoVisibility } from '@runhq/server-protocol';
import { parseCoderPick } from '@runhq/ui';

export interface JobFormDraft {
  /** The project the form was opened for; the draft is only shown there. */
  projectId: string;
  description: string;
  attachments: TodoAttachment[];
  createAsTodo: boolean | null;
  useWorktree: boolean | null;
  /** The coder + model picked in this form; null while it follows the person's last pick. */
  coder: NewJobCoderChoice | null;
}

export interface TodoFormDraft {
  /** The project the form was opened for; the draft is only shown there. */
  projectId: string;
  /** The todo channel picked in the All view, when there was a choice. */
  channelId: string | null;
  title: string;
  description: string;
  attachments: TodoAttachment[];
  visibility: TodoVisibility | null;
  useWorktree: boolean | null;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
const str = (x: unknown): string => (typeof x === 'string' ? x : '');
const strOrNull = (x: unknown): string | null => (typeof x === 'string' ? x : null);
const boolOrNull = (x: unknown): boolean | null => (typeof x === 'boolean' ? x : null);

function attachments(x: unknown): TodoAttachment[] {
  if (!Array.isArray(x)) return [];
  return x.filter(
    (a): a is TodoAttachment => isRecord(a) && typeof a.filename === 'string' && typeof a.mimeType === 'string',
  );
}

export function parseJobFormDraft(raw: unknown): JobFormDraft | null {
  if (!isRecord(raw)) return null;
  return {
    projectId: str(raw.projectId),
    description: str(raw.description),
    attachments: attachments(raw.attachments),
    createAsTodo: boolOrNull(raw.createAsTodo),
    useWorktree: boolOrNull(raw.useWorktree),
    coder: parseCoderPick(raw.coder),
  };
}

export function parseTodoFormDraft(raw: unknown): TodoFormDraft | null {
  if (!isRecord(raw)) return null;
  return {
    projectId: str(raw.projectId),
    channelId: strOrNull(raw.channelId),
    title: str(raw.title),
    description: str(raw.description),
    attachments: attachments(raw.attachments),
    visibility: raw.visibility === 'public' || raw.visibility === 'private' ? raw.visibility : null,
    useWorktree: boolOrNull(raw.useWorktree),
  };
}
