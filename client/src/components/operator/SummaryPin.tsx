/**
 * SummaryPin (M8 D14).
 *
 * Renders the pinned `operator_summary` chat-message variant. The card
 * surfaces a memory checkpoint emitted by `OperatorMemoryService` — a
 * compacted narrative of everything in the channel up to
 * `coversUntilSeq`, plus a badge indicating whether the text is the
 * auto-generated version or a user-edited override.
 *
 * Source of truth: `message.metadata.summarySnapshot` — JSON-stringified on
 * the server by `OperatorMemoryService.maybeCompact` / `markEditedByUser`
 * and posted/edited in-place via `ChannelService.updateMessageMetadata`.
 * Any successful `PATCH /api/operator/summaries/:id` triggers a fresh
 * `agent:message` WS push carrying the updated snapshot, so the card
 * re-renders entirely from props once the edit lands — the local `editing`
 * state is purely about which UI affordance to show, never about the
 * canonical text.
 *
 * Variant routing lives in `ToolAgentChat.tsx`; the snapshot is parsed at
 * the routing site (defensively, with a string/object fallback) and the
 * resulting object is passed in via `summary`.
 *
 * Unlike `PlanCard` and `QuestionCard.{answered,expired}` — both of which
 * are read-only and hold no local state — SummaryPin owns a single piece of
 * interactive state (`editing`) plus the in-progress draft text. The chat
 * timeline remains canonical: a successful Save round-trips through the
 * server and re-renders the card from the new snapshot, so the local
 * `text` buffer is discarded once the server's version arrives.
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Maximum length (in characters) of the edited summary buffer. Matches the
 * server-side cap in `editSummaryBodySchema` (see
 * `server/src/http/routes/operator.ts`) so the user gets immediate feedback
 * rather than a 400 round-trip.
 */
export const SUMMARY_TEXT_MAX_LEN = 10_000;

/**
 * Shape of the JSON parsed out of `metadata.summarySnapshot`. Mirrors the
 * server-side snapshot literal in `OperatorMemoryService.maybeCompact` and
 * `markEditedByUser` (see
 * `server/src/operator/OperatorMemoryService.ts`).
 */
export interface SummarySnapshot {
  id: string;
  summaryText: string;
  coversUntilSeq: number;
  editedByUser: boolean;
}

export interface SummaryPinProps {
  summary: SummarySnapshot;
}

/**
 * `buildUrl`/`getHeaders` mirror the helpers in `QuestionCard.tsx`. Kept
 * local so SummaryPin remains self-contained — there is no central
 * "operator HTTP client" yet, and importing the chat store just to pull
 * these helpers would couple this presentation component to its data
 * store.
 */
const buildUrl = (path: string): string =>
  (window as unknown as { server?: { connection?: { buildUrl?: (p: string) => string } } })
    .server?.connection?.buildUrl?.(path) ?? path;

const getHeaders = (): HeadersInit =>
  (window as unknown as { server?: { connection?: { getHeaders?: () => HeadersInit } } })
    .server?.connection?.getHeaders?.() ?? {};

export const SummaryPin: React.FC<SummaryPinProps> = ({ summary }) => {
  const { t } = useTranslation('chat');

  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(summary.summaryText);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // If the canonical snapshot changes from the outside (WS push after a
  // successful Save, or because a fresh auto-compaction superseded the
  // row), discard any local edit buffer that no longer matches. Without
  // this the textarea would silently override the new server text the next
  // time the user clicks Edit.
  useEffect(() => {
    if (!editing) {
      setText(summary.summaryText);
    }
  }, [summary.summaryText, editing]);

  const handleEdit = () => {
    setText(summary.summaryText);
    setError(null);
    setEditing(true);
  };

  const handleCancel = () => {
    setText(summary.summaryText);
    setError(null);
    setEditing(false);
  };

  const handleSave = async () => {
    if (submitting) return;
    const trimmed = text.trim();
    if (trimmed === '') {
      setError(t('operator_summary.validation_required'));
      return;
    }
    if (trimmed.length > SUMMARY_TEXT_MAX_LEN) {
      setError(t('operator_summary.validation_too_long'));
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch(
        buildUrl(`/api/operator/summaries/${encodeURIComponent(summary.id)}`),
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...getHeaders() },
          body: JSON.stringify({ summaryText: trimmed }),
        },
      );
      if (!res.ok) {
        // Surface a human-readable message — the server returns `{ error }`
        // shaped JSON for the validated 4xx cases.
        let serverMsg = `Save failed (${res.status})`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body && typeof body.error === 'string') serverMsg = body.error;
        } catch {
          /* fall through to default message */
        }
        setError(serverMsg);
        return;
      }
      // Success: the chat will re-render via WS push carrying
      // editedByUser=true. We exit edit mode but deliberately do NOT mutate
      // the displayed text — the next snapshot wins.
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSubmitting(false);
    }
  };

  const badgeText = summary.editedByUser
    ? t('operator_summary.edited_by_user_badge')
    : t('operator_summary.auto_generated_badge');

  return (
    <article
      role="article"
      data-testid="operator-summary-card"
      data-edited-by-user={summary.editedByUser ? 'true' : 'false'}
      className="chat-inline-card chat-inline-card--summary mx-2 my-2 rounded-lg border border-slate-700/60 bg-slate-800/60 px-3 py-2 motion-reduce:transition-none"
    >
      <header className="flex items-baseline gap-2 mb-2">
        <span
          data-testid="operator-summary-header"
          className="text-[10px] uppercase tracking-wide text-slate-400"
        >
          {t('operator_summary.header')}
        </span>
        <span
          data-testid="operator-summary-badge"
          data-edited-by-user={summary.editedByUser ? 'true' : 'false'}
          className={[
            'inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ring-1 ring-inset',
            summary.editedByUser
              ? 'bg-amber-500/15 text-amber-300 ring-amber-500/30'
              : 'bg-slate-500/15 text-slate-300 ring-slate-500/30',
          ].join(' ')}
        >
          {badgeText}
        </span>
      </header>
      {editing ? (
        <>
          <textarea
            data-testid="operator-summary-textarea"
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
            maxLength={SUMMARY_TEXT_MAX_LEN}
            disabled={submitting}
            rows={Math.min(12, Math.max(3, text.split('\n').length))}
            aria-label={t('operator_summary.header')}
            className="w-full px-2 py-1 rounded bg-slate-900/60 border border-slate-700/60 text-xs text-slate-100 placeholder:text-slate-500 resize-y"
          />
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              data-testid="operator-summary-save"
              onClick={handleSave}
              disabled={submitting}
              className="inline-flex items-center px-2 py-1 rounded text-[11px] font-medium bg-blue-500/20 text-blue-200 ring-1 ring-inset ring-blue-500/40 hover:bg-blue-500/30 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {t('operator_summary.save')}
            </button>
            <button
              type="button"
              data-testid="operator-summary-cancel"
              onClick={handleCancel}
              disabled={submitting}
              className="inline-flex items-center px-2 py-1 rounded text-[11px] font-medium bg-slate-500/15 text-slate-200 ring-1 ring-inset ring-slate-500/30 hover:bg-slate-500/25 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {t('operator_summary.cancel')}
            </button>
            {error && (
              <p
                role="alert"
                data-testid="operator-summary-error"
                className="text-[11px] text-rose-300 break-words min-w-0"
              >
                {error}
              </p>
            )}
          </div>
        </>
      ) : (
        <>
          <p
            data-testid="operator-summary-text"
            className="text-xs text-slate-200 break-words whitespace-pre-wrap"
          >
            {summary.summaryText}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              data-testid="operator-summary-edit"
              onClick={handleEdit}
              className="inline-flex items-center px-2 py-1 rounded text-[11px] font-medium bg-slate-500/15 text-slate-200 ring-1 ring-inset ring-slate-500/30 hover:bg-slate-500/25 transition-colors"
            >
              {t('operator_summary.edit')}
            </button>
          </div>
        </>
      )}
      <footer
        data-testid="operator-summary-footer"
        className="mt-2 text-[10px] text-slate-500"
      >
        {t('operator_summary.covers_through', { seq: summary.coversUntilSeq })}
      </footer>
    </article>
  );
};
