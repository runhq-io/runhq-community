/**
 * QuestionCard (M8 D15).
 *
 * Renders the pinned `question_card` chat-message variant. The card surfaces
 * a structured Operator → user question backed by the
 * `operator_user_questions` row owned by `OperatorQuestionService`. Three
 * lifecycle states are rendered from a single component:
 *
 *   - `pending`  — interactive: option list (radio or checkbox), optional
 *                  free-text "Other" branch for single-select questions, and
 *                  a Submit button that POSTs to
 *                  `/api/operator/questions/:id/answer`.
 *   - `answered` — read-only: the chosen answer plus an attribution line
 *                  ("Answered by {name}").
 *   - `expired`  — read-only: the question text plus an expired notice.
 *
 * Source of truth: `message.metadata.questionSnapshot` — JSON-stringified on
 * the server by `OperatorQuestionService` (see
 * `server/src/operator/OperatorQuestionService.ts`) and re-emitted whenever
 * the row transitions (answer, expire). The card never short-circuits its
 * own status on submit — it relies on the WebSocket re-render carrying the
 * updated snapshot, keeping the chat timeline the canonical view.
 *
 * Variant routing lives in `ToolAgentChat.tsx`; the snapshot is parsed at
 * the routing site and the resulting object is passed to this component.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Sentinel selection value representing the free-text "Other" branch. */
const OTHER_SENTINEL = '__other__';

/**
 * Maximum length (in characters) of an answer payload sent to the server.
 * Matches the conservative cap on operator card text — long answers are
 * almost always either a paste-mistake or an attack vector; the server
 * trims via row update + Anthropic round-trip, but we reject obviously
 * unreasonable payloads at the edge.
 */
export const QUESTION_ANSWER_MAX_LEN = 2000;

export type OperatorUserQuestionStatus = 'pending' | 'answered' | 'expired';

/**
 * Shape of the JSON parsed out of `metadata.questionSnapshot`. Mirrors the
 * server-side snapshot literal in `OperatorQuestionService.createQuestion`
 * and `patchCardStatus`. Optional fields (`answer`, `answeredBy`) appear
 * only on the `answered` snapshot.
 */
export interface QuestionSnapshot {
  id: string;
  question: string;
  options: string[] | null;
  multiselect: boolean;
  status: OperatorUserQuestionStatus;
  answer?: string | string[];
  answeredBy?: string;
}

export interface QuestionCardProps {
  question: QuestionSnapshot;
}

/**
 * `buildUrl`/`getHeaders` mirror the helpers in `operatorChannelStore.ts`.
 * Kept local so QuestionCard remains self-contained — there is no central
 * "operator HTTP client" yet, and importing the store just to pull these
 * helpers would couple this presentation component to its data store.
 */
const buildUrl = (path: string): string =>
  (window as unknown as { server?: { connection?: { buildUrl?: (p: string) => string } } })
    .server?.connection?.buildUrl?.(path) ?? path;

const getHeaders = (): HeadersInit =>
  (window as unknown as { server?: { connection?: { getHeaders?: () => HeadersInit } } })
    .server?.connection?.getHeaders?.() ?? {};

export const QuestionCard: React.FC<QuestionCardProps> = ({ question }) => {
  const { t } = useTranslation('chat');

  // Pending-state interaction. For a single-select question `selection` is
  // the chosen option string (or OTHER_SENTINEL). For multiselect it is the
  // array of checked options. Local UI state only — never mutated for
  // `answered`/`expired` snapshots.
  const [selection, setSelection] = useState<string | string[]>(
    question.multiselect ? [] : '',
  );
  const [otherText, setOtherText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Focus the first interactive option when the card first renders in the
  // pending state. Mirrors the choice-list a11y pattern used elsewhere in
  // the chat surface so keyboard users land directly on the answer field.
  const firstOptionRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (question.status === 'pending') {
      firstOptionRef.current?.focus();
    }
  }, [question.status]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);

    let answer: string | string[];

    if (question.multiselect) {
      const arr = Array.isArray(selection) ? selection : [];
      if (arr.length === 0) {
        setError(t('operator_question.validation_required'));
        return;
      }
      for (const v of arr) {
        if (v.length > QUESTION_ANSWER_MAX_LEN) {
          setError(t('operator_question.validation_too_long'));
          return;
        }
      }
      answer = arr;
    } else {
      const single = typeof selection === 'string' ? selection : '';
      if (single === '') {
        setError(t('operator_question.validation_required'));
        return;
      }
      if (single === OTHER_SENTINEL) {
        const free = otherText.trim();
        if (free === '') {
          setError(t('operator_question.validation_required'));
          return;
        }
        if (free.length > QUESTION_ANSWER_MAX_LEN) {
          setError(t('operator_question.validation_too_long'));
          return;
        }
        answer = free;
      } else {
        if (single.length > QUESTION_ANSWER_MAX_LEN) {
          setError(t('operator_question.validation_too_long'));
          return;
        }
        answer = single;
      }
    }

    setSubmitting(true);
    try {
      const res = await fetch(
        buildUrl(`/api/operator/questions/${encodeURIComponent(question.id)}/answer`),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getHeaders() },
          body: JSON.stringify({ answer }),
        },
      );
      if (!res.ok) {
        // Surface a human-readable message — the server returns `{ error }`
        // shaped JSON for the validated 4xx cases.
        let serverMsg = `Submit failed (${res.status})`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body && typeof body.error === 'string') serverMsg = body.error;
        } catch {
          /* fall through to default message */
        }
        setError(serverMsg);
        return;
      }
      // Success: the chat will re-render via WS push carrying status='answered'.
      // We deliberately do NOT mutate local state — the next snapshot wins.
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Submit failed');
    } finally {
      setSubmitting(false);
    }
  };

  // ----- Answered state -----
  if (question.status === 'answered') {
    const answerText = Array.isArray(question.answer)
      ? question.answer.join(', ')
      : question.answer ?? '';
    return (
      <article
        role="article"
        data-testid="operator-question-card"
        data-status="answered"
        className="chat-inline-card chat-inline-card--question is-answered mx-2 my-2 rounded-lg border border-slate-700/60 bg-slate-800/60 px-3 py-2 motion-reduce:transition-none"
      >
        <header className="flex items-baseline gap-2 mb-1">
          <span
            data-testid="operator-question-header"
            className="text-[10px] uppercase tracking-wide text-slate-400"
          >
            {t('operator_question.header')}
          </span>
        </header>
        <p
          data-testid="operator-question-text"
          className="text-xs text-slate-200 break-words whitespace-pre-wrap mb-1"
        >
          {question.question}
        </p>
        <p
          data-testid="operator-question-answer"
          className="text-xs text-slate-100 break-words whitespace-pre-wrap"
        >
          {answerText}
        </p>
        {question.answeredBy && (
          <p
            data-testid="operator-question-answered-by"
            className="mt-1 text-[10px] text-slate-500"
          >
            {t('operator_question.answered_by', { name: question.answeredBy })}
          </p>
        )}
      </article>
    );
  }

  // ----- Expired state -----
  if (question.status === 'expired') {
    return (
      <article
        role="article"
        data-testid="operator-question-card"
        data-status="expired"
        className="chat-inline-card chat-inline-card--question is-expired mx-2 my-2 rounded-lg border border-slate-700/60 bg-slate-800/40 px-3 py-2 motion-reduce:transition-none"
      >
        <header className="flex items-baseline gap-2 mb-1">
          <span
            data-testid="operator-question-header"
            className="text-[10px] uppercase tracking-wide text-slate-400"
          >
            {t('operator_question.header')}
          </span>
        </header>
        <p
          data-testid="operator-question-text"
          className="text-xs text-slate-300 break-words whitespace-pre-wrap mb-1"
        >
          {question.question}
        </p>
        <p
          data-testid="operator-question-expired"
          className="text-[11px] text-amber-300/90"
        >
          {t('operator_question.expired')}
        </p>
      </article>
    );
  }

  // ----- Pending state (interactive form) -----
  const groupName = `q-${question.id}`;
  const options = question.options ?? [];

  const onRadioChange = (value: string) => {
    setSelection(value);
    setError(null);
  };

  const onCheckboxChange = (value: string, checked: boolean) => {
    setSelection((prev) => {
      const arr = Array.isArray(prev) ? prev : [];
      if (checked) {
        return arr.includes(value) ? arr : [...arr, value];
      }
      return arr.filter((v) => v !== value);
    });
    setError(null);
  };

  const otherSelected = !question.multiselect && selection === OTHER_SENTINEL;

  return (
    <article
      role="article"
      data-testid="operator-question-card"
      data-status="pending"
      className="chat-inline-card chat-inline-card--question is-pending mx-2 my-2 rounded-lg border border-slate-700/60 bg-slate-800/60 px-3 py-2 motion-reduce:transition-none"
    >
      <form onSubmit={handleSubmit}>
        <header className="flex items-baseline gap-2 mb-2">
          <span
            data-testid="operator-question-header"
            className="text-[10px] uppercase tracking-wide text-slate-400"
          >
            {t('operator_question.header')}
          </span>
          <span
            data-testid="operator-question-text"
            className="text-xs text-slate-200 break-words whitespace-pre-wrap min-w-0"
          >
            {question.question}
          </span>
        </header>
        <fieldset
          data-testid="operator-question-fieldset"
          className="space-y-1 m-0 p-0 border-0"
        >
          <legend className="sr-only">{question.question}</legend>
          {options.map((opt, idx) => {
            const inputId = `${groupName}-opt-${idx}`;
            return (
              <label
                key={opt}
                htmlFor={inputId}
                className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer"
              >
                <input
                  ref={idx === 0 ? firstOptionRef : undefined}
                  id={inputId}
                  type={question.multiselect ? 'checkbox' : 'radio'}
                  name={groupName}
                  value={opt}
                  data-testid={`operator-question-option-${idx}`}
                  checked={
                    question.multiselect
                      ? Array.isArray(selection) && selection.includes(opt)
                      : selection === opt
                  }
                  onChange={(e) => {
                    if (question.multiselect) {
                      onCheckboxChange(opt, e.target.checked);
                    } else {
                      onRadioChange(opt);
                    }
                  }}
                  disabled={submitting}
                  className="shrink-0"
                />
                <span className="break-words min-w-0">{opt}</span>
              </label>
            );
          })}
          {/* "Other" branch is single-select only — multiselect with a
              free-text escape hatch would require a richer answer shape
              than the server currently supports. */}
          {!question.multiselect && (
            <>
              <label
                htmlFor={`${groupName}-other`}
                className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer"
              >
                <input
                  id={`${groupName}-other`}
                  type="radio"
                  name={groupName}
                  value={OTHER_SENTINEL}
                  data-testid="operator-question-option-other"
                  checked={selection === OTHER_SENTINEL}
                  onChange={() => onRadioChange(OTHER_SENTINEL)}
                  disabled={submitting}
                  className="shrink-0"
                />
                <span>{t('operator_question.other_label')}</span>
              </label>
              {otherSelected && (
                <input
                  type="text"
                  data-testid="operator-question-other-text"
                  placeholder={t('operator_question.other_placeholder')}
                  value={otherText}
                  onChange={(e) => {
                    setOtherText(e.target.value);
                    setError(null);
                  }}
                  maxLength={QUESTION_ANSWER_MAX_LEN}
                  disabled={submitting}
                  aria-label={t('operator_question.other_placeholder')}
                  className="ml-6 w-full px-2 py-1 rounded bg-slate-900/60 border border-slate-700/60 text-xs text-slate-100 placeholder:text-slate-500"
                />
              )}
            </>
          )}
        </fieldset>
        <footer className="mt-2 flex items-center justify-between gap-2">
          <button
            type="submit"
            data-testid="operator-question-submit"
            disabled={submitting}
            className="inline-flex items-center px-2 py-1 rounded text-[11px] font-medium bg-blue-500/20 text-blue-200 ring-1 ring-inset ring-blue-500/40 hover:bg-blue-500/30 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {t('operator_question.submit')}
          </button>
          {error && (
            <p
              role="alert"
              data-testid="operator-question-error"
              className="text-[11px] text-rose-300 break-words min-w-0"
            >
              {error}
            </p>
          )}
        </footer>
      </form>
    </article>
  );
};
