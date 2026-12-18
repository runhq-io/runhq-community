/**
 * A fenced code block in a chat reply, with a copy button in its top-right
 * corner — a snippet in a reply is usually there to be pasted somewhere.
 *
 * The button sits beside the <pre>, not inside it, and the copied text is the
 * <pre>'s rendered text: whatever highlighting or entity-linking wrapped the
 * code, the clipboard gets exactly the characters shown. It appears on hover
 * or keyboard focus, and stays visible where there is no hover (touch).
 */
import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { copyTextToClipboard } from '../../lib/clipboard';

const FEEDBACK_MS = 1500;

type CopyState = 'idle' | 'copied' | 'failed';

export function ChatCodeBlock({ children }: { children?: React.ReactNode }) {
  const preRef = useRef<HTMLPreElement>(null);
  const [state, setState] = useState<CopyState>('idle');

  useEffect(() => {
    if (state === 'idle') return;
    const t = window.setTimeout(() => setState('idle'), FEEDBACK_MS);
    return () => window.clearTimeout(t);
  }, [state]);

  const copy = async () => {
    // A fence's content ends with the newline before the closing ```; that
    // line break is markup, not part of the snippet.
    const text = (preRef.current?.textContent ?? '').replace(/\n$/, '');
    setState((await copyTextToClipboard(text)) ? 'copied' : 'failed');
  };

  const label = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy';

  return (
    <div className="group/code relative my-[0.7em] first:mt-0 last:mb-0">
      <pre
        ref={preRef}
        className="overflow-x-auto rounded-lg border border-slate-700/70 bg-slate-950/70 px-[0.9em] py-[0.7em] text-[0.8125em] leading-[1.6]"
      >
        {children}
      </pre>
      <button
        type="button"
        onClick={copy}
        aria-label={label}
        title={label}
        data-testid="chat-code-copy"
        className={`absolute right-1.5 top-1.5 flex h-7 w-7 items-center justify-center rounded-md border border-slate-700/70 bg-slate-900/90 font-sans text-slate-400 transition-opacity hover:text-slate-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 group-hover/code:opacity-100 [@media(hover:none)]:opacity-100 ${
          state === 'idle' ? 'opacity-0' : 'opacity-100'
        }`}
      >
        {state === 'copied' ? (
          <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
        ) : (
          <Copy className={`h-3.5 w-3.5 ${state === 'failed' ? 'text-rose-400' : ''}`} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
