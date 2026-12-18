/**
 * Pending chat attachments — the accept/reject decision, without a DOM.
 *
 * Images (previewed, shown inline in the message) and documents (a chip, a
 * download). The composer holds files in React state as base64 data URLs
 * until the message is sent. Every limit here MIRRORS the workspace server's, which is the thing
 * that actually enforces them (`server/src/http/routes/chat.ts`). Keeping the
 * two in lockstep is the whole point: a client list that drifts WIDER than the
 * server's does not make anything work, it just moves the rejection to after the
 * upload round-trip — at which point the user has lost the file and the only
 * trace is a console error nobody reads.
 *
 * If you change a value here, change it there in the same commit.
 */

/**
 * Mirrors `ALLOWED_IMAGE_MIMES` in `server/src/http/routes/chat.ts`, whose keys
 * are the data-URL subtypes png / jpeg / jpg / gif / webp. `image/jpg` is not a
 * registered media type, but some platforms report it and the server maps it to
 * image/jpeg, so rejecting it here would be narrower than the server.
 */
export const ACCEPTED_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
] as const;

/**
 * Document attachments, by EXTENSION — mirrors `ALLOWED_FILE_MIMES` in
 * `server/src/http/routes/chat.ts`, which types a document by its extension
 * (browsers report '' or a guess for many documents, so the MIME type is no
 * basis). Change both in the same commit.
 */
export const ACCEPTED_FILE_EXTENSIONS = [
  'txt', 'md', 'csv', 'log', 'json', 'yaml', 'yml', 'pdf', 'zip', 'docx', 'xlsx', 'pptx',
] as const;

/** The `accept` attribute for the file picker: every image type and document extension. */
export const ACCEPT_ATTRIBUTE = [
  ...ACCEPTED_IMAGE_MIMES,
  ...ACCEPTED_FILE_EXTENSIONS.map((ext) => `.${ext}`),
].join(',');

/** Mirrors the server's ceiling: `buffer.length > 10 * 1024 * 1024` → 400. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/**
 * A memory bound, not an arbitrary number. Each pending attachment is held as a
 * base64 data URL in React state, so ten at the per-file maximum is already
 * ~100 MB of string (~133 MB once base64 expansion is counted) sitting in the
 * tab before a single byte is uploaded.
 */
export const MAX_ATTACHMENTS = 10;

export interface PendingAttachment {
  id: string;
  /** base64 data URL; empty while the file is still being read. */
  dataUrl: string;
  name: string;
  mimeType: string;
  size: number;
  /** An image (previewed, sent as `[chat-image:…]`) or a document (a chip, `[chat-file:…]`). */
  kind: 'image' | 'file';
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** How a file would be attached: an image by its type, a document by its extension, or not at all. */
export function attachmentKindFor(file: { name: string; type: string }): PendingAttachment['kind'] | null {
  if (isAcceptedMime(file.type)) return 'image';
  if ((ACCEPTED_FILE_EXTENSIONS as readonly string[]).includes(extensionOf(file.name))) return 'file';
  return null;
}

/**
 * Why a file did not make it in. `type` / `size` / `count` are decided here,
 * before any upload; `read` can only happen later, when the browser fails to
 * read a file it already handed us.
 */
export type AttachmentRejectionReason = 'type' | 'size' | 'count' | 'read';

export interface AttachmentRejection {
  name: string;
  reason: AttachmentRejectionReason;
}

/** `image/PNG; charset=binary` and `image/png` are the same type to the server. */
function normalizeMime(type: string): string {
  return type.split(';')[0].trim().toLowerCase();
}

function isAcceptedMime(type: string): boolean {
  return (ACCEPTED_IMAGE_MIMES as readonly string[]).includes(normalizeMime(type));
}

/**
 * Classify a batch against what is already attached.
 *
 * Walks the batch in order and decrements the remaining count budget only when
 * a file is actually accepted — an unusable file must not consume a slot. A
 * mixed batch keeps its good files rather than failing as a whole, because
 * throwing away the four valid screenshots someone dropped alongside one PDF is
 * exactly the behaviour that makes people stop using drag-and-drop.
 */
export function acceptFiles(
  existing: readonly PendingAttachment[],
  incoming: readonly File[],
): { accepted: File[]; rejected: AttachmentRejection[] } {
  const accepted: File[] = [];
  const rejected: AttachmentRejection[] = [];
  let budget = Math.max(0, MAX_ATTACHMENTS - existing.length);

  for (const file of incoming) {
    if (attachmentKindFor(file) === null) {
      rejected.push({ name: file.name, reason: 'type' });
      continue;
    }
    // The server 400s on both an empty buffer and one over the ceiling; neither
    // is worth an upload round-trip to discover.
    if (file.size === 0 || file.size > MAX_ATTACHMENT_BYTES) {
      rejected.push({ name: file.name, reason: 'size' });
      continue;
    }
    if (budget <= 0) {
      rejected.push({ name: file.name, reason: 'count' });
      continue;
    }
    budget -= 1;
    accepted.push(file);
  }

  return { accepted, rejected };
}

/**
 * Every file payload carried by a drop or a paste — images and documents
 * alike.
 *
 * Deliberately does NOT filter by type: an unsupported file has to reach
 * `acceptFiles` so the user can be told what happened to it, and it is
 * `acceptFiles` (via `attachmentKindFor`) that decides what is an image,
 * what is a document and what is neither. Drops populate
 * `DataTransfer.files`; clipboard events may only populate `items`, so the item
 * list is a fallback rather than a second source — reading both would list the
 * same file twice, since `getAsFile()` hands back a fresh object each call and
 * cannot be de-duplicated by identity.
 */
export function filesFrom(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];

  const fromFiles = Array.from(dt.files ?? []);
  if (fromFiles.length > 0) return fromFiles;

  const files: File[] = [];
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

/** True when a drag is carrying files at all (rather than dragged text or a link). */
export function dragCarriesFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt?.types) return false;
  return Array.from(dt.types).includes('Files');
}
