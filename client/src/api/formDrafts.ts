// The signed-in user's unsent New Job / New Task forms, held by the workspace
// server (`/api/me/form-drafts/:kind`). The server derives WHO from the bearer
// token — the user id is never sent. See stores/formDraftSync.ts for how this
// copy and the browser's localStorage copy reconcile.
import type { FormDraftKind, FormDraftRecord } from '@runhq/server-protocol';
import { callWorkspaceMe } from './userPreferences';

/**
 * The stored draft. Resolves `undefined` when there is no connection to ask,
 * `null` when this person never wrote one.
 */
export async function getFormDraft(kind: FormDraftKind): Promise<FormDraftRecord | null | undefined> {
  const data = await callWorkspaceMe<{ record: FormDraftRecord | null }>('GET', `/api/me/form-drafts/${kind}`);
  return data === null ? undefined : data.record;
}

/**
 * Write a draft (or a `draft: null` clear). Resolves with the row as the
 * server holds it afterwards — a LATER record than `record` when another
 * browser already wrote past it — or `undefined` with no connection.
 */
export async function putFormDraft(
  kind: FormDraftKind,
  record: FormDraftRecord,
  opts: { keepalive?: boolean } = {},
): Promise<FormDraftRecord | undefined> {
  const data = await callWorkspaceMe<{ record: FormDraftRecord }>(
    'PUT',
    `/api/me/form-drafts/${kind}`,
    record,
    opts,
  );
  return data?.record ?? undefined;
}
