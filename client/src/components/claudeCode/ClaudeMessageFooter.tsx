/**
 * ClaudeMessageFooter — under a message, on hover: when it was said and Copy.
 *
 * It shows with the row's hover (the ⋯ beside a person's message does too),
 * always on a screen with no hover, and while Copy has keyboard focus. It is
 * no part of the message: find skips it (`data-find-skip`), and it holds its
 * place while hidden so a hover never moves the conversation.
 */
import React, { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { formatMessageTime, formatMessageTimeFull } from '@runhq/ui';
import { copyTextToClipboard } from '../../lib/clipboard';

/** How long the Copy button says it copied. */
const COPIED_MS = 1500;

export const ClaudeMessageFooter: React.FC<{
  /** When the message was said (epoch ms); absent: no time is shown. */
  at?: number;
  /** What Copy copies; empty: no Copy (a message of only pictures or tool lines). */
  text: string;
}> = ({ at, text }) => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  if (at === undefined && !text) return null;
  const copy = async () => setCopied(await copyTextToClipboard(text));

  return (
    <div
      data-find-skip
      data-testid="claude-message-footer"
      className="flex h-6 items-center gap-1 text-[12px] text-slate-500 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
    >
      {at !== undefined && (
        <time dateTime={new Date(at).toISOString()} title={formatMessageTimeFull(at)} className="px-1 tabular-nums">
          {formatMessageTime(at)}
        </time>
      )}
      {text && (
        <button
          type="button"
          onClick={() => void copy()}
          aria-label={copied ? 'Copied' : 'Copy message'}
          title={copied ? 'Copied' : 'Copy message'}
          className="flex h-6 w-6 items-center justify-center rounded-md text-slate-500 hover:bg-slate-700/60 hover:text-slate-100"
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      )}
    </div>
  );
};

export default ClaudeMessageFooter;
