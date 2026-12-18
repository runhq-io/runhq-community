import React from 'react';
import { Mic } from 'lucide-react';
import type { FieldDictation } from '../hooks/useDictation';
import { ENGINE_LABEL } from '../lib/dictation/engines';

/**
 * The microphone toggle for a dictated text field (see `useFieldDictation`).
 *
 * Where nothing can hear the person the button stays, disabled, saying
 * why — a control that vanishes reads as a bug. Its tooltip names the engine
 * that hears them (Claude's, Codex's, the browser's). While a coder's engine
 * is still connecting it pulses amber — speech is not heard yet — and red
 * once it is listening. Clicking puts focus on the button, so it is handed
 * back to the field (`fieldRef`) either way: the field's own keys (Enter to
 * send, Ctrl+Enter to submit) keep working on what was said rather than
 * pressing this again.
 */
export const DictateButton: React.FC<{
  dictation: FieldDictation;
  fieldRef?: React.RefObject<HTMLTextAreaElement | HTMLInputElement | null>;
  disabled?: boolean;
  className?: string;
}> = ({ dictation, fieldRef, disabled, className = '' }) => {
  const via = dictation.engine && dictation.engine !== 'browser' ? ` with ${ENGINE_LABEL[dictation.engine]}` : '';
  const title = !dictation.supported
    ? 'Dictation is not available in this browser'
    : dictation.connecting
      ? `Connecting to ${dictation.engine ? ENGINE_LABEL[dictation.engine] : 'dictation'}…`
      : dictation.listening
        ? 'Stop dictating'
        : `Dictate${via}`;
  return (
    <button
      type="button"
      onClick={() => {
        dictation.toggle();
        fieldRef?.current?.focus();
      }}
      disabled={!dictation.supported || disabled}
      title={title}
      // A toggle: the name stays put and the pressed state says whether it is
      // listening.
      aria-label="Dictate"
      aria-pressed={dictation.listening}
      className={`shrink-0 flex items-center justify-center w-7 h-7 rounded-full disabled:opacity-30 disabled:cursor-not-allowed ${
        dictation.connecting
          ? 'text-amber-300 bg-amber-950/60 motion-safe:animate-pulse'
          : dictation.listening
            ? 'text-red-300 bg-red-950/60 hover:bg-red-950 motion-safe:animate-pulse'
            : 'text-slate-400 hover:text-white hover:bg-slate-800'
      } ${className}`}
    >
      <Mic className="w-4 h-4" />
    </button>
  );
};

/** The last session's failure, in words, with a dismiss — shown under the field. */
export const DictationError: React.FC<{ dictation: FieldDictation }> = ({ dictation }) =>
  dictation.error ? (
    <div role="alert" className="mt-1 flex items-start gap-2 text-xs text-red-300">
      <span className="min-w-0 flex-1">{dictation.error}</span>
      <button type="button" onClick={dictation.clearError} className="text-red-400 hover:text-red-200">Dismiss</button>
    </div>
  ) : null;
