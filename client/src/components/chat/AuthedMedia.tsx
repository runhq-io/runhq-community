import React, { useEffect, useState } from 'react';

/**
 * Workspace media must be fetched through the JS API client, never handed to a
 * bare element `src`, for two distinct reasons depending on the endpoint:
 *
 *  1. `/api/agents/:id/files/raw` (chat media via [attached-media:…] markers)
 *     sits behind Bearer auth (header-only). A browser-initiated <img>/<audio>
 *     request can't send the Authorization header, so a bare src 401s.
 *
 *  2. `/api/todos/uploads/:filename` (task-attachment images the server injects
 *     under "## Attachments") is unauthenticated, but the workspace lives
 *     behind a Fly proxy that needs machine routing — the `fly_instance_id`
 *     query param / `fly-force-instance-id` header that `buildUrl`/`getHeaders`
 *     add. A bare <img> sends neither, so the proxy routes it to an arbitrary
 *     (often cold) machine where the file 404s.
 *
 * In both cases the bare element then self-hides via onError and NEVER retries
 * that element — so the image only reappeared after a remount (switching jobs
 * and back). The fix is the same pattern TodoImage (TodoView.tsx) already uses:
 * fetch through the machine-routed JS client (`readAgentFileRaw` /
 * `todos.fetchImageBlob`) and hand the element an in-memory blob URL instead.
 */

export interface AgentRawFileRef {
  agentId: string;
  path: string;
}

/** Parse an agent files/raw URL into agentId + path; null for any other URL. */
export function parseAgentRawFileUrl(src: string): AgentRawFileRef | null {
  let url: URL;
  try {
    url = new URL(src, window.location.origin);
  } catch {
    return null;
  }
  const m = url.pathname.match(/\/api\/agents\/([^/]+)\/files\/raw$/);
  if (!m) return null;
  const path = url.searchParams.get('path');
  if (!path) return null;
  return { agentId: m[1], path };
}

/** Parse a `/api/todos/uploads/:filename` URL into its filename; null otherwise. */
export function parseTodoUploadUrl(src: string): string | null {
  let url: URL;
  try {
    url = new URL(src, window.location.origin);
  } catch {
    return null;
  }
  const m = url.pathname.match(/\/api\/todos\/uploads\/([^/]+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

// A fetcher that resolves a workspace-media src to a displayable blob URL
// (or null on failure) through the machine-routed JS API client. Returns null
// when the src needs no routed fetch (already a blob:/data:/external URL).
function routedBlobFetcherFor(src: string): (() => Promise<string | null>) | null {
  const agentRef = parseAgentRawFileUrl(src);
  if (agentRef) {
    return async () => {
      const result = await window.server?.files?.readAgentFileRaw?.(agentRef.agentId, agentRef.path);
      if (!result?.success || !result.blob) return null;
      return URL.createObjectURL(result.blob);
    };
  }
  const filename = parseTodoUploadUrl(src);
  if (filename) {
    // fetchImageBlob already routes (buildUrl + getHeaders), validates the
    // content-type, and returns a ready-to-use blob URL string (or null).
    return async () => (await window.server?.todos?.fetchImageBlob?.({ filename })) ?? null;
  }
  return null;
}

// Session-lifetime cache of resolved blob URLs, promise-valued so concurrent
// mounts of the same media (message list + lightbox) share a single fetch.
// Failures are evicted so a later mount retries (e.g. a fetch attempted
// before the server connection was up).
const blobUrlCache = new Map<string, Promise<string | null>>();

export function __resetAuthedMediaCacheForTest(): void {
  blobUrlCache.clear();
}

function resolveAuthedSrc(src: string, fetcher: () => Promise<string | null>): Promise<string | null> {
  const cached = blobUrlCache.get(src);
  if (cached) return cached;
  const pending = (async () => {
    const blobUrl = await fetcher();
    if (!blobUrl) {
      blobUrlCache.delete(src);
      return null;
    }
    return blobUrl;
  })();
  blobUrlCache.set(src, pending);
  return pending;
}

/**
 * Resolve a media src for rendering.
 * Returns: `undefined` while loading, `null` when the routed fetch failed,
 * or a displayable URL (the original src when no routed fetch is needed,
 * otherwise a blob URL).
 */
export function useAuthedMediaSrc(src: string): string | null | undefined {
  const needsFetch = routedBlobFetcherFor(src) !== null;
  const [resolved, setResolved] = useState<string | null | undefined>(needsFetch ? undefined : src);
  useEffect(() => {
    const fetcher = routedBlobFetcherFor(src);
    if (!fetcher) {
      setResolved(src);
      return;
    }
    let cancelled = false;
    setResolved(undefined);
    resolveAuthedSrc(src, fetcher).then(url => {
      if (!cancelled) setResolved(url);
    });
    return () => { cancelled = true; };
  }, [src]);
  return resolved;
}

export const AuthedImage: React.FC<{
  src: string;
  alt: string;
  className?: string;
  /** Receives the resolved (displayable) src — blob URL for authed media. */
  onOpen?: (displaySrc: string) => void;
  onContextMenu?: (e: React.MouseEvent, displaySrc: string) => void;
}> = ({ src, alt, className, onOpen, onContextMenu }) => {
  const resolved = useAuthedMediaSrc(src);
  if (resolved === null) return null; // fetch failed — match the old hide-on-error behavior
  if (resolved === undefined) {
    // span, not div — ReactMarkdown renders images inside <p>, where a div is invalid nesting
    return <span className="inline-block w-48 h-24 rounded-lg my-2 bg-slate-800 animate-pulse" data-testid="authed-image-loading" />;
  }
  return (
    <img
      src={resolved}
      alt={alt}
      className={className}
      onClick={() => onOpen?.(resolved)}
      onContextMenu={onContextMenu ? (e) => onContextMenu(e, resolved) : undefined}
      onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
    />
  );
};

export const AuthedAudio: React.FC<{ src: string; className?: string }> = ({ src, className }) => {
  const resolved = useAuthedMediaSrc(src);
  if (!resolved) return null;
  return <audio controls src={resolved} className={className} />;
};
