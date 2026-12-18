/**
 * A room upload's bytes, as an object URL an element can show or save.
 *
 * `[chat-image:ref]` / `[chat-file:ref]` point at `/api/chat/uploads/…`,
 * which sits behind the session's Bearer header and — on Fly — machine
 * routing. A bare `<img src>` or `<a href>` sends neither: the request
 * 401s, or the proxy routes it to an arbitrary cold machine where the file
 * is not. So the bytes are fetched through the JS client (`chat.fetchUpload`
 * adds both) and the element is handed a blob URL instead.
 *
 * The URL is this mount's: created when the fetch lands, revoked when the
 * ref changes or the component unmounts. Repeated mounts of the same image
 * go back to the network, where the server's `Cache-Control: private,
 * max-age=3600` lets the browser answer from its HTTP cache.
 */
import { useEffect, useState } from 'react';

/** `undefined` while nothing has loaded (not wanted yet, or in flight); `null` when the fetch failed; else the object URL. */
export type AuthedUploadUrl = string | null | undefined;

export function useAuthedUpload(ref: string, enabled = true): AuthedUploadUrl {
  const [url, setUrl] = useState<AuthedUploadUrl>(undefined);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(undefined);
    const fetchUpload = window.server?.chat?.fetchUpload;
    let pending: Promise<Blob>;
    try {
      pending = fetchUpload ? fetchUpload(ref) : Promise.reject(new Error('No server'));
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setUrl(null);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [ref, enabled]);
  return url;
}
