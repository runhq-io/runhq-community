/** Shown when no server is connected yet (and restored when leaving one). */
export const DEFAULT_DOCUMENT_TITLE = 'RunHQ';

/**
 * The browser tab title for a server page: `<server> / <project>`.
 *
 * The project is named only while its content is what's on screen — callers
 * pass `null` on server-level pages (home hub, settings, dashboard), which
 * keep a project selected in the store but are not that project's view.
 */
export function buildServerDocumentTitle(
  serverName: string | null | undefined,
  projectName: string | null | undefined,
): string {
  const parts = [serverName?.trim(), projectName?.trim()].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(' / ') : DEFAULT_DOCUMENT_TITLE;
}
