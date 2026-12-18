/**
 * A chat message's content, split into its words and its uploads.
 *
 * A room upload rides IN the message as a marker on its own — `[chat-image:ref]`
 * (drawn inline) or `[chat-file:ref]` (a chip named after the file), ref =
 * `<channelId>/<filename>` (see `chatUploadPath`) — so every surface that
 * draws a message reads the same markers the same way.
 */
export type ChatContentPart =
  | { kind: 'text'; text: string }
  | { kind: 'image'; ref: string }
  | { kind: 'file'; ref: string; name: string };

const UPLOAD_MARKER = /\[chat-(image|file):([^\]]+)\]/g;

/** The name a file upload is shown under: the stored name without its `file-<time>-<hex>-` prefix. */
export function chatUploadDisplayName(ref: string): string {
  return ref.split('/').pop()?.replace(/^file-\d+-[0-9a-f]+-/, '') ?? ref;
}

/** The content's parts in order; whitespace-only text between markers is dropped. */
export function splitChatContent(content: string): ChatContentPart[] {
  const parts: ChatContentPart[] = [];
  const pushText = (text: string) => {
    const trimmed = text.trim();
    if (trimmed) parts.push({ kind: 'text', text: trimmed });
  };
  let last = 0;
  for (const match of content.matchAll(UPLOAD_MARKER)) {
    pushText(content.slice(last, match.index));
    const ref = match[2];
    parts.push(match[1] === 'image' ? { kind: 'image', ref } : { kind: 'file', ref, name: chatUploadDisplayName(ref) });
    last = (match.index ?? 0) + match[0].length;
  }
  pushText(content.slice(last));
  return parts;
}

/** The marker an uploaded ref is sent as. */
export function chatUploadMarker(kind: 'image' | 'file', ref: string): string {
  return `[chat-${kind}:${ref}]`;
}
