/**
 * The CLI's interactive question, in the conversation.
 *
 * Two shapes, and which one shows is not a style choice:
 *
 * - **Open** — a live turn is blocked on this question and only this surface
 *   can unblock it. It is drawn as tappable option rows, because the audience
 *   is someone on a phone who does not use a terminal, and because a question
 *   nobody can answer is how this whole surface was broken before.
 * - **Settled** — answered, skipped, or interrupted. It collapses to one muted
 *   line in exactly the register every other tool call uses (`ToolLine` in
 *   ClaudeCodeViewport): a bullet, a verb, `·`-separated detail. A question
 *   from a past turn is history, not an invitation, so it never keeps buttons.
 *
 * The person can always answer in prose instead: the composer routes what they
 * type into the same answer while a question is open (see ClaudeCodeViewport),
 * which is why there is no free-text box in here duplicating it.
 */
import React, { useMemo, useState } from 'react';
import { Check, HelpCircle, Loader2 } from 'lucide-react';
import { claudeQuestionHeading, claudeQuestionSummary, type ClaudeQuestionCard } from '@runhq/ui';

export interface ClaudeQuestionBlockProps {
  card: ClaudeQuestionCard;
  /** Deliver the chosen labels, keyed by question text. */
  onAnswer: (answers: Record<string, string[]>) => void;
  /** Close it without answering — the CLI is told, and the turn carries on. */
  onSkip: () => void;
  /** An answer is in flight; the options stop responding until it lands. */
  busy: boolean;
  /** Shown to someone who may not answer it (another member's browser job): read it, nothing responds. */
  readOnly?: boolean;
}

/**
 * One option, as a numbered row rather than a bordered card.
 *
 * The card form gave four options the height of a phone screen and pushed the
 * second question below the fold — the terminal shows the same thing in a
 * quarter of the space, so this follows it: a number, the label, and the
 * description tucked underneath.
 */
const OptionRow: React.FC<{
  index: number;
  label: string;
  description: string | null;
  selected: boolean;
  disabled: boolean;
  multi: boolean;
  onSelect: () => void;
}> = ({ index, label, description, selected, disabled, multi, onSelect }) => (
  <button
    type="button"
    role={multi ? 'checkbox' : 'radio'}
    aria-checked={selected}
    disabled={disabled}
    onClick={onSelect}
    className={`w-full flex items-baseline gap-2 rounded px-1.5 py-1 text-left transition-colors disabled:opacity-50 ${
      selected ? 'bg-violet-950/50' : 'hover:bg-slate-800/60'
    }`}
  >
    <span className={`shrink-0 w-3 text-[12px] tabular-nums ${selected ? 'text-violet-300' : 'text-slate-600'}`} aria-hidden>
      {selected ? <Check className="w-3 h-3 inline" strokeWidth={3} /> : index}
    </span>
    <span className="min-w-0 flex-1">
      <span className={`block text-[13px] leading-snug break-words ${selected ? 'text-violet-200' : 'text-slate-100'}`}>{label}</span>
      {description && (
        <span className="block text-[11px] leading-snug text-slate-500 break-words">{description}</span>
      )}
    </span>
  </button>
);

export const ClaudeQuestionBlock: React.FC<ClaudeQuestionBlockProps> = ({ card, onAnswer, onSkip, busy, readOnly = false }) => {
  /** Nothing responds: an answer is in flight, or this viewer may not answer. */
  const locked = busy || readOnly;
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [active, setActive] = useState(0);

  // One single-select question is the common case, and making someone tap an
  // option and then a Send button for it is a tax. Anything else needs a
  // deliberate submit, or answering question 1 would post question 2 blank.
  const autoSend = card.questions.length === 1 && !card.questions[0].multiSelect;

  const summary = useMemo(() => claudeQuestionSummary(card), [card]);

  if (card.status !== 'open') {
    return (
      <div className="flex items-baseline gap-1.5 my-1 text-[12px] leading-snug text-slate-400 min-w-0">
        <span className="shrink-0 w-3 text-center text-slate-600" aria-hidden>
          •
        </span>
        <span className="min-w-0 break-words">
          {claudeQuestionHeading(card)}
          {summary ? <span className="text-slate-300"> · {summary}</span> : null}
          {!summary && card.note ? <span className="text-slate-500"> · {card.note}</span> : null}
        </span>
      </div>
    );
  }

  const toggle = (question: string, label: string, multi: boolean) => {
    if (locked) return;
    if (autoSend) {
      onAnswer({ [question]: [label] });
      return;
    }
    // Picking a single-select answer moves you on, the way the terminal does —
    // otherwise every question needs a tap on the option and a tap on the tab.
    if (!multi) setActive((i) => Math.min(i + 1, card.questions.length));
    setPicked((prev) => {
      const current = prev[question] ?? [];
      if (!multi) return { ...prev, [question]: current[0] === label ? [] : [label] };
      return {
        ...prev,
        [question]: current.includes(label) ? current.filter((l) => l !== label) : [...current, label],
      };
    });
  };


  const answered = Object.values(picked).filter((labels) => labels.length > 0).length;
  const onSubmitTab = active >= card.questions.length;

  return (
    // Capped: a full-width option row in a maximised pane puts one short label
    // in a 1000px box. Below the cap it is the column, which is what a phone
    // has anyway.
    <div className="my-2 space-y-2 max-w-md">
      {/* One question at a time behind a tab strip, like the terminal. Showing
          every question stacked made four options fill a screen and pushed the
          next question out of sight. */}
      <div className="flex items-center gap-1 flex-wrap border-b border-slate-800 pb-1.5">
        {card.questions.map((q, i) => {
          const done = (picked[q.question] ?? []).length > 0;
          return (
            <button
              key={q.question}
              type="button"
              disabled={locked}
              onClick={() => setActive(i)}
              className={`flex items-center gap-1 rounded px-2 py-0.5 text-[12px] transition-colors disabled:opacity-50 ${
                active === i ? 'bg-violet-600/25 text-violet-200' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {done ? <Check className="w-3 h-3 text-violet-400" strokeWidth={3} /> : <span className="w-3 text-center text-slate-600" aria-hidden>□</span>}
              <span className="truncate max-w-[9rem]">{q.header || `Question ${i + 1}`}</span>
            </button>
          );
        })}
        {!autoSend && (
          <button
            type="button"
            disabled={locked || answered === 0}
            onClick={() => setActive(card.questions.length)}
            className={`flex items-center gap-1 rounded px-2 py-0.5 text-[12px] transition-colors disabled:opacity-30 ${
              onSubmitTab ? 'bg-violet-600/25 text-violet-200' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Check className="w-3 h-3" strokeWidth={3} />
            Submit
          </button>
        )}
      </div>

      {onSubmitTab ? (
        <div className="space-y-2">
          {card.questions.map((q) => (
            <div key={q.question} className="text-[12px] leading-snug min-w-0">
              <span className="text-slate-500">{q.header || q.question}: </span>
              <span className="text-slate-200 break-words">
                {(picked[q.question] ?? []).join(', ') || <span className="text-slate-600">not answered</span>}
              </span>
            </div>
          ))}
          <button
            type="button"
            disabled={locked || answered === 0}
            onClick={() => onAnswer(picked)}
            className="flex items-center gap-1.5 rounded-full bg-violet-600 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-violet-500 disabled:opacity-30 disabled:cursor-not-allowed"
          >
            {busy && <Loader2 className="w-3 h-3 animate-spin" />}
            Send answer{card.questions.length > 1 ? 's' : ''}
          </button>
        </div>
      ) : (
        (() => {
          const question = card.questions[active];
          const current = picked[question.question] ?? [];
          return (
            <div className="space-y-1">
              <div className="min-w-0">
                <div className="text-[13px] leading-snug text-slate-200 break-words">{question.question}</div>
                {question.multiSelect && <div className="text-[11px] text-slate-500">Pick as many as you like</div>}
              </div>
              <div>
                {question.options.map((option, i) => (
                  <OptionRow
                    key={option.label}
                    index={i + 1}
                    label={option.label}
                    description={option.description}
                    selected={current.includes(option.label)}
                    disabled={locked}
                    multi={question.multiSelect}
                    onSelect={() => toggle(question.question, option.label, question.multiSelect)}
                  />
                ))}
              </div>
            </div>
          );
        })()
      )}

      <div className="flex items-center gap-3">
        {busy && autoSend && <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-500" />}
        <button
          type="button"
          disabled={locked}
          onClick={onSkip}
          className="text-[12px] text-slate-500 hover:text-slate-300 disabled:opacity-50"
        >
          Skip
        </button>
        <span className="text-[11px] text-slate-600 hidden sm:inline">or just type your answer below</span>
      </div>
    </div>
  );
};

export default ClaudeQuestionBlock;
