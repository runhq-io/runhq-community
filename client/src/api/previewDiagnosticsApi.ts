import type { PreviewDiagnosticsReport } from '@runhq/server-protocol';
import { githubCall } from './githubApi';

/**
 * Preview boot diagnostics + restart REST surface (Task 10's
 * `server/src/http/routes/preview-diagnostics.ts`). `githubCall` is the
 * generic authed-JSON helper (despite the name) — same conn + error handling
 * as the rest of the per-project API modules (see {@link fetchPrPreviewState}
 * in `prPreviewApi.ts` for the sibling pattern).
 *
 * `PreviewDiagnosticsReport` (and its `EmptyPreviewBootReport` empty-state
 * member — the diagnostics endpoint never 404s, so before any boot has
 * happened it returns that explicit shape instead of a `PreviewBootReport`,
 * whose `kind` is the non-nullable `'baseline' | 'pr'` and so can't itself
 * express "no boot yet") is a shared `@runhq/server-protocol` type, not
 * re-derived here — the server route and this client import the exact same
 * declaration so the wire shape can't drift between them. Discriminate the
 * empty case on `kind === null`.
 */
export const fetchPreviewDiagnostics = (projectId: string) =>
  githubCall<PreviewDiagnosticsReport>('GET', `/api/projects/${projectId}/preview/diagnostics`);

export const restartPreview = (projectId: string) =>
  githubCall<null>('POST', `/api/projects/${projectId}/preview/restart`);
