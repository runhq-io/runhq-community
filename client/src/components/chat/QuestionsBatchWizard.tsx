/**
 * QuestionsBatchWizard
 *
 * Renders a structured multi-question wizard when the agent emits an
 * `ask_user` call with a `questions[]` array.  Shows one question at a
 * time with Back / Next / Submit.  On submit it calls `onSubmit(answers)`;
 * after that the parent collapses this into a static "Answered" card.
 *
 * Visual language matches the existing chat aesthetic (slate-900 bg,
 * rounded-lg, border-slate-800, blue accents).
 */

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { ChevronLeft, ChevronRight, Check } from 'lucide-react';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface WizardQuestion {
  id: string;
  text: string;
  options?: string[];
  multiSelect?: boolean;
}

export interface QuestionsBatchWizardProps {
  batchId: string;
  questions: WizardQuestion[];
  onSubmit: (answers: Record<string, string | string[]>) => void;
  /** Optional: called when the user wants to dismiss the wizard and discuss
   *  the pending ask_user in chat instead. The ask_user tool call remains
   *  open; whatever the user sends in the chat composer resolves it. */
  onAbandon?: () => void;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function isAnsweredByPill(q: WizardQuestion, answers: Record<string, string | string[]>): boolean {
  const val = answers[q.id];
  if (val === undefined) return false;
  if (Array.isArray(val)) return val.length > 0;
  return val.trim().length > 0;
}

function isAnswered(
  q: WizardQuestion,
  answers: Record<string, string | string[]>,
  customAnswer: Record<number, string>,
  idx: number,
): boolean {
  if ((customAnswer[idx]?.trim().length ?? 0) > 0) return true;
  return isAnsweredByPill(q, answers);
}

// ── Component ─────────────────────────────────────────────────────────────────

export const QuestionsBatchWizard: React.FC<QuestionsBatchWizardProps> = ({
  questions,
  onSubmit,
  onAbandon,
}) => {
  const [currentIdx, setCurrentIdx] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  // Custom text answers keyed by question index so they reset per question
  const [customAnswer, setCustomAnswer] = useState<Record<number, string>>({});
  // After clicking a single-select pill we auto-advance after a short beat.
  const [pendingAdvance, setPendingAdvance] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const total = questions.length;
  const current = questions[currentIdx];

  // Focus textarea when question without options is shown
  useEffect(() => {
    if (!current?.options?.length && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [currentIdx, current?.options?.length]);

  // Auto-advance after single-select pill click (120ms visual beat)
  useEffect(() => {
    if (pendingAdvance === null) return;
    const timer = setTimeout(() => {
      setPendingAdvance(null);
      if (currentIdx < total - 1) {
        setCurrentIdx(i => i + 1);
      }
      // On last question the Submit button becomes active; don't auto-submit.
    }, 120);
    return () => clearTimeout(timer);
  }, [pendingAdvance, currentIdx, total]);

  // ── Handlers ──────────────────────────────────────────────────────────────

  const handleOptionClick = useCallback((qId: string, option: string, multiSelect: boolean, idx: number) => {
    if (multiSelect) {
      setAnswers(prev => {
        const existing = (prev[qId] as string[] | undefined) ?? [];
        const toggled = existing.includes(option)
          ? existing.filter(o => o !== option)
          : [...existing, option];
        return { ...prev, [qId]: toggled };
      });
    } else {
      setAnswers(prev => ({ ...prev, [qId]: option }));
      // Clear any custom input for this question when a pill is chosen
      setCustomAnswer(prev => {
        if (!prev[idx]) return prev;
        const next = { ...prev };
        delete next[idx];
        return next;
      });
      setPendingAdvance(option);
    }
  }, []);

  const handleCustomInputChange = useCallback((idx: number, qId: string, value: string) => {
    setCustomAnswer(prev => ({ ...prev, [idx]: value }));
    // If the user starts typing a custom answer, deselect any pill for this question
    if (value.length > 0) {
      setAnswers(prev => {
        const next = { ...prev };
        delete next[qId];
        return next;
      });
    }
  }, []);

  const handleTextChange = useCallback((qId: string, value: string) => {
    setAnswers(prev => ({ ...prev, [qId]: value }));
  }, []);

  const handleBack = useCallback(() => {
    if (currentIdx > 0) setCurrentIdx(i => i - 1);
  }, [currentIdx]);

  const handleNext = useCallback(() => {
    if (currentIdx < total - 1) setCurrentIdx(i => i + 1);
  }, [currentIdx, total]);

  const handleSubmit = useCallback(() => {
    // Build final answers: custom input takes precedence over pill selection
    const finalAnswers: Record<string, string | string[]> = {};
    questions.forEach((q, idx) => {
      const custom = customAnswer[idx]?.trim();
      if (custom && custom.length > 0) {
        finalAnswers[q.id] = custom;
      } else if (answers[q.id] !== undefined) {
        finalAnswers[q.id] = answers[q.id];
      }
    });
    onSubmit(finalAnswers);
  }, [answers, customAnswer, questions, onSubmit]);

  // ── Render ────────────────────────────────────────────────────────────────

  if (!current) return null;

  const currentAnswered = isAnswered(current, answers, customAnswer, currentIdx);
  const isLast = currentIdx === total - 1;
  const allAnswered = questions.every((q, idx) => isAnswered(q, answers, customAnswer, idx));

  const currentMultiSelect = current.multiSelect ?? false;
  const selectedMulti = (answers[current.id] as string[] | undefined) ?? [];
  const selectedSingle = (answers[current.id] as string | undefined) ?? '';

  // Show custom input only for single-select questions with options
  const showCustomInput = !!(current.options && current.options.length > 0 && !currentMultiSelect);

  // Progress dots
  const progressDots = (
    <div className="flex items-center gap-1">
      {questions.map((q, i) => (
        <button
          key={i}
          onClick={() => setCurrentIdx(i)}
          className={`rounded-full transition-all ${
            i === currentIdx
              ? 'w-2 h-2 bg-blue-400'
              : isAnswered(q, answers, customAnswer, i)
              ? 'w-1.5 h-1.5 bg-blue-600 hover:bg-blue-500'
              : 'w-1.5 h-1.5 bg-slate-600 hover:bg-slate-500'
          }`}
          title={`Question ${i + 1}`}
          type="button"
          aria-label={`Go to question ${i + 1}`}
        />
      ))}
    </div>
  );

  return (
    <div className="mt-2 rounded-md border border-slate-700 bg-slate-800/60 overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-slate-700/60">
        <span className="text-[10px] text-slate-400 font-medium tracking-wide uppercase">
          Question {currentIdx + 1} of {total}
        </span>
        {progressDots}
      </div>

      {/* Question body */}
      <div className="px-2.5 py-2 space-y-2">
        <p className="text-[13px] text-slate-100 font-medium leading-snug">{current.text}</p>

        {current.options && current.options.length > 0 ? (
          <>
            {/* Option pills */}
            <div className="flex flex-wrap gap-1.5">
              {current.options.map(option => {
                const isSelected = currentMultiSelect
                  ? selectedMulti.includes(option)
                  : selectedSingle === option;
                return (
                  <button
                    key={option}
                    type="button"
                    onClick={() => handleOptionClick(current.id, option, currentMultiSelect, currentIdx)}
                    className={`px-2.5 py-1 rounded-full text-[13px] font-medium border transition-all ${
                      isSelected
                        ? 'bg-blue-300 border-blue-500 text-slate-950'
                        : 'bg-slate-700/60 border-slate-600 text-slate-300 hover:border-blue-500 hover:text-white hover:bg-slate-700'
                    }`}
                  >
                    {isSelected && !currentMultiSelect && (
                      <Check className="w-3 h-3 inline mr-1 -mt-0.5" />
                    )}
                    {option}
                  </button>
                );
              })}
            </div>

            {/* Custom text input for single-select questions */}
            {showCustomInput && (
              <input
                type="text"
                value={customAnswer[currentIdx] ?? ''}
                onChange={e => handleCustomInputChange(currentIdx, current.id, e.target.value)}
                placeholder="Or type a custom answer…"
                className="mt-1.5 w-full bg-slate-800/50 border border-slate-700 hover:border-slate-600 focus:border-blue-500 focus:outline-none rounded-md px-2.5 py-1.5 text-[13px] text-slate-200 placeholder-slate-500"
              />
            )}
          </>
        ) : (
          /* Free-text textarea */
          <textarea
            ref={textareaRef}
            rows={2}
            value={(answers[current.id] as string | undefined) ?? ''}
            onChange={e => handleTextChange(current.id, e.target.value)}
            placeholder="Type your answer…"
            className="w-full resize-none rounded-md bg-slate-900/80 border border-slate-700 text-[13px] text-slate-200 placeholder-slate-500 px-2.5 py-1.5 focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500/30 transition-colors"
          />
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between px-2.5 py-1.5 border-t border-slate-700/60 bg-slate-800/30">
        <button
          type="button"
          onClick={handleBack}
          disabled={currentIdx === 0}
          className="flex items-center gap-1 px-2 py-1 rounded text-[13px] text-slate-400 hover:text-slate-200 hover:bg-slate-700/50 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
          Back
        </button>

        {isLast ? (
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!allAnswered}
            className="flex items-center gap-1.5 px-3 py-1 rounded-md text-[13px] font-medium bg-blue-300 hover:bg-blue-200 text-slate-950 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            <Check className="w-3.5 h-3.5" />
            Submit answers
          </button>
        ) : (
          <button
            type="button"
            onClick={handleNext}
            disabled={!currentAnswered}
            className="flex items-center gap-1 px-2 py-1 rounded text-[13px] text-slate-300 hover:text-white hover:bg-slate-700/50 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          >
            Next
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {/* Escape hatch: discuss in chat instead */}
      {onAbandon && (
        <div className="mt-0 px-3 pb-3 pt-2 border-t border-slate-800/60 flex justify-center">
          <button
            type="button"
            onClick={onAbandon}
            className="text-xs text-slate-500 hover:text-slate-300 transition-colors"
          >
            💬 Discuss in chat instead
          </button>
        </div>
      )}
    </div>
  );
};

// ── Answered summary card ─────────────────────────────────────────────────────

export interface AnsweredBatchCardProps {
  questions: WizardQuestion[];
  answers: Record<string, string | string[]>;
}

export const AnsweredBatchCard: React.FC<AnsweredBatchCardProps> = ({ questions, answers }) => (
  <div className="mt-2 rounded-lg border border-slate-700/50 bg-slate-800/40 px-3 py-2 space-y-1.5">
    <div className="flex items-center gap-1.5 text-xs text-green-400 font-medium mb-2">
      <Check className="w-3.5 h-3.5" />
      Answered
    </div>
    {questions.map(q => {
      const val = answers[q.id];
      const display = Array.isArray(val) ? val.join(', ') : (val ?? '');
      return (
        <div key={q.id} className="text-xs">
          <span className="text-slate-400">{q.text}</span>
          {display && (
            <>
              <span className="text-slate-600 mx-1">—</span>
              <span className="text-slate-300">{display}</span>
            </>
          )}
        </div>
      );
    })}
  </div>
);
