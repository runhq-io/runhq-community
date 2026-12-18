/**
 * The content of one Claude Code turn — its pictures, prose, reasoning and
 * tool calls — as the job "Formatted" view draws them.
 *
 * Extracted from `ClaudeCodeViewport` so a chat room can show an agent's
 * turn with the same renderer: a chat turn's trace is the CLI's own
 * stream-json vocabulary (`AssistantTraceEvent`), folded by the same reducer,
 * so the same blocks come out and the same component draws them. The
 * viewport keeps everything around a turn — the avatar column, the user
 * panel, the working indicator, the lightbox — and hands the block list here.
 *
 * What differs between hosts is a callback, never a fork of the markup: the
 * viewport answers a question card in place (`renderTool`) and re-pins its
 * scroll when a picture decodes (`onImageLoad`); the trace shows reasoning
 * where the viewport hides it (`thinking`).
 */
import React from 'react';
import { Loader2 } from 'lucide-react';
import { claudeToolLine, type ClaudeImageBlock, type ClaudeToolCall, type ClaudeTurn } from '@runhq/ui';
import { ChatMarkdown } from '../chat/ChatMarkdown';
import { chatProseComponents } from '../chat/chatProse';
import { ClaudeImageStrip } from '../ClaudeChatImage';

/**
 * One tool call, as one quiet line — "Read `src/foo.ts`", "Searched for
 * "pattern" · 3 results" — the way the terminal shows it. No card, no
 * expander, no JSON: what the model did is a beat between its paragraphs, and
 * the reader here is not going to inspect arguments on a phone.
 *
 * It is deliberately the quietest thing in the conversation: a size below
 * the prose, in the sans (the serif belongs to what the model says; this is
 * the app reporting what it did), and grey all the way through — the command
 * itself included, which used to be drawn brighter than the reply around it.
 * A reader skims past a run of these to the next paragraph; someone who wants
 * the detail can still read it.
 *
 * A run of them packs tight: a tool line straight after another pulls up into
 * the column's gap (`[[data-tool-line]+&]`), so twelve commands read as one
 * block of activity rather than twelve paragraphs. The host column must space
 * with `gap`, not `space-y`, or its sibling selector overrides the pull-up.
 */
export const ToolLine: React.FC<{ tool: ClaudeToolCall }> = ({ tool }) => {
  const line = claudeToolLine(tool);
  return (
    <div data-tool-line="" className="flex items-baseline gap-1.5 [[data-tool-line]+&]:-mt-1.5 font-reading text-[12px] leading-[1.45] text-slate-500 min-w-0">
      <span className="shrink-0 w-3 text-center" aria-hidden>
        {line.status === 'pending' ? (
          <Loader2 className="inline w-3 h-3 animate-spin text-slate-500 align-[-2px]" />
        ) : line.status === 'failed' ? (
          <span className="text-red-400/70">×</span>
        ) : line.status === 'interrupted' ? (
          <span className="text-slate-600">–</span>
        ) : (
          <span className="text-slate-700">•</span>
        )}
      </span>
      <span className="min-w-0 truncate">
        {line.verb}
        {line.subject && (
          <>
            {' '}
            {line.subjectStyle === 'code' ? (
              <code className="font-mono text-[11.5px] text-slate-400">{line.subject}</code>
            ) : line.subjectStyle === 'quote' ? (
              <span className="text-slate-400">“{line.subject}”</span>
            ) : (
              <span className="text-slate-400">{line.subject}</span>
            )}
          </>
        )}
        {line.note && <span className="text-slate-600"> · {line.note}</span>}
      </span>
    </div>
  );
};

export interface ClaudeTurnBlocksProps {
  turn: ClaudeTurn;
  /** A picture in the strip was clicked — the host owns the expanded view. */
  onOpenImage?: (image: ClaudeImageBlock) => void;
  /** A picture decoded and took its space — a scroll-pinned host re-pins. */
  onImageLoad?: () => void;
  /**
   * Draw a tool call some other way than its quiet line — the viewport's
   * answerable question card — or return null for the line.
   */
  renderTool?: (tool: ClaudeToolCall, index: number) => React.ReactNode | null;
  /**
   * Reasoning. The viewport hides it: the terminal shows it only as a
   * transient spinner, the working indicator does that job there, and a
   * permanently folded "Thinking" row would be an expander with nothing a
   * reader there wants behind it. A chat room's trace shows it — muted — so
   * the reply shows its whole work, which is the point of a trace.
   */
  thinking?: 'hidden' | 'muted';
}

/**
 * The blocks of one turn, in the CLI's order, with the pictures hoisted into
 * a strip at the top (see ClaudeChatImage: several stay one group instead of
 * interleaving with the words). Renders as a fragment so the host's column —
 * a flex column with a `gap` — owns the spacing between blocks, across every
 * turn of a reply it draws.
 */
export const ClaudeTurnBlocks: React.FC<ClaudeTurnBlocksProps> = ({ turn, onOpenImage, onImageLoad, renderTool, thinking = 'hidden' }) => (
  <>
    <ClaudeImageStrip
      className="mb-1.5 mt-0.5"
      onLoad={onImageLoad}
      items={turn.blocks
        .filter((b): b is ClaudeImageBlock => b.kind === 'image')
        .map((image) => ({
          image,
          onOpen: () => onOpenImage?.(image),
        }))}
    />
    {turn.blocks.map((block, i) => {
      if (block.kind === 'text') {
        return block.text.trim() ? (
          <div key={i}>
            <ChatMarkdown
              authored={turn.role === 'user' ? 'human' : 'model'}
              components={chatProseComponents}
            >
              {block.text}
            </ChatMarkdown>
          </div>
        ) : null;
      }
      if (block.kind === 'thinking') {
        if (thinking === 'hidden' || !block.text.trim()) return null;
        return (
          <div key={i} data-testid="claude-thinking" className="text-[13px] leading-relaxed text-slate-400 italic whitespace-pre-wrap break-words">
            {block.text.trim()}
          </div>
        );
      }
      // Drawn above, as a strip.
      if (block.kind === 'image') return null;
      // A host's own tool card (the viewport's question) is app chrome like
      // the tool line, so it is set in the sans too, not the reply's serif.
      const custom = renderTool?.(block.tool, i);
      if (custom) return <div key={block.tool.id || i} className="font-reading">{custom}</div>;
      return <ToolLine key={block.tool.id || i} tool={block.tool} />;
    })}
  </>
);
