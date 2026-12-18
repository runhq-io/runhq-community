/**
 * Chat upload markers, as the model needs them.
 *
 * A chat message carries an upload as a marker in its text —
 * `[chat-image:<channelId>/<file>]` or `[chat-file:<channelId>/<file>]` —
 * the same marker the room renders (ChannelView's `renderMessageContent`).
 * The model never sees a marker: a transcript line shows `[image]` /
 * `[file: name]` in its place, and the images among the turn's own messages
 * reach the engine as `TurnImage`s read from disk, so the bytes go to the
 * model and the path never does.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import type { TurnImage } from './engines/AssistantEngine.js';

/** The marker, as ChannelView renders it: kind + ref, where the ref is `<channelId>/<file>`. */
const MARKER_RE = /\[chat-(image|file):([^\]]+)\]/g;

export interface UploadMarker {
  kind: 'image' | 'file';
  /** The room the upload was stored under; null for a legacy flat-path ref. */
  channelId: string | null;
  filename: string;
}

/** Every upload marker in a message, in order. */
export function parseUploadMarkers(content: string): UploadMarker[] {
  const out: UploadMarker[] = [];
  for (const match of content.matchAll(MARKER_RE)) {
    const ref = match[2];
    const slash = ref.indexOf('/');
    out.push({
      kind: match[1] as 'image' | 'file',
      channelId: slash > 0 ? ref.slice(0, slash) : null,
      filename: slash >= 0 ? ref.slice(slash + 1) : ref,
    });
  }
  return out;
}

/** The message with each marker replaced by what a reader would say was there. */
export function describeUploadMarkers(content: string): string {
  return content.replace(MARKER_RE, (_m, kind: string, ref: string) =>
    kind === 'image' ? '[image]' : `[file: ${displayFileName(ref)}]`,
  );
}

/** The name the user uploaded under: the stored name minus the `file-<ts>-<hex>-` prefix (mirrors ChannelView). */
function displayFileName(ref: string): string {
  const stored = ref.split('/').pop() ?? ref;
  return stored.replace(/^file-\d+-[0-9a-f]+-/, '');
}

const IMAGE_TYPES: Record<string, TurnImage['mediaType']> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

/**
 * The on-disk image behind a marker, or null when it is not an image the
 * model accepts or is not there any more. `dataDir/chat/uploads/<channel>/
 * <file>` is where the upload route wrote it; the filename is refused
 * outright if it could leave that directory, the same rule the serving route
 * applies.
 */
export function resolveUploadImage(dataDir: string, channelId: string, filename: string): TurnImage | null {
  if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) return null;
  const ext = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  const mediaType = IMAGE_TYPES[ext];
  if (!mediaType) return null;
  const path = join(dataDir, 'chat', 'uploads', channelId, filename);
  return existsSync(path) ? { path, mediaType } : null;
}
