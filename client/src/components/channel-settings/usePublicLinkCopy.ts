import { useCallback, useState } from 'react';

/**
 * Copies a public browser tab's shareable link — the workspace proxy URL for
 * its address, without the viewer's token — and remembers which tab was just
 * copied for two seconds, so its button can say "Link copied".
 */
export function usePublicLinkCopy(): { copiedId: string | null; copy: (id: string, url: string) => Promise<void> } {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copy = useCallback(async (id: string, url: string) => {
    const srv = (window as any).server;
    const link = srv?.toProxyUrl ? srv.toProxyUrl(url, { withToken: false }) : url;
    try {
      await navigator.clipboard.writeText(link);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      /* clipboard denied — no-op; the link is still shown in the URL field */
    }
  }, []);
  return { copiedId, copy };
}
