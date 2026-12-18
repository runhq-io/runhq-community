/**
 * How a model's reply is set, on every chat surface that shows one.
 *
 * Modelled on Claude's own chat: the reply is a page of prose, not a stack of
 * labels. What makes it read easily there is a handful of plain decisions,
 * all taken here:
 *
 *  - **A text serif for the reply**, a sans for the person — see
 *    {@link CHAT_PROSE_TYPE}.
 *  - **Leading for paragraphs.** 1.55 — the words are read, not scanned.
 *    Our replies used to sit at 13–14px sans on 1.375, the setting for a
 *    sidebar label, and a long answer turned into a grey wall.
 *  - **One colour.** The reply is a single soft off-white (`text-slate-200`):
 *    not dimmed to slate-300 behind the chrome, not a stark white either.
 *    Bold and headings are weight alone, inline code is a faint neutral chip,
 *    links are underlined in the text's own colour. The old reply was a
 *    palette — sky code, violet links, whiter bold — and it all competed.
 *  - **A real gap between paragraphs** (0.6em), so each one is a unit the
 *    eye can land on. A 4px gap reads as a line wrap; a full line reads as
 *    a page of separate notes.
 *  - **Bullets hang in the margin.** `list-inside` puts the marker in the text
 *    box, so a wrapped item's second line starts under the bullet and the
 *    text edge zig-zags; hanging markers keep one left edge for the prose.
 *  - **Hierarchy by size and space, not colour.** Headings step up from the
 *    body with room above.
 *
 * Every spacing and size below is in `em`, so the scale follows whatever body
 * size the surface sets — {@link CHAT_PROSE_TYPE} on a full-width pane, a
 * smaller size on a compact panel — without a second copy of the components.
 */
import React from 'react';
import { ChatCodeBlock } from './ChatCodeBlock';
import { ChatMermaid, fenceSource } from './ChatMermaid';
import { ChatLink } from './ChatLink';

/**
 * The body type of a model's reply: face, size and leading, for the element
 * that wraps the markdown. Like Claude's chat, the reply is set in a serif —
 * Source Serif 4 (see index.css) — and the person's words in a sans
 * ({@link CHAT_MESSAGE_TYPE}): the two voices are told apart by their type
 * before any panel or avatar is read, and a text serif carries long
 * paragraphs better than a UI sans. 15px because a serif's smaller x-height
 * reads a step below a sans at the same size; that puts it level with the
 * 14px messages beside it. Chat-sized, not article-sized: a reply sits in a
 * pane beside other work, and at 16–17px with article spacing it ate the
 * screen.
 *
 * Colour is left to the surface because a queued or muted turn dims the whole
 * block — but the reply itself is `text-slate-200` (see the header).
 */
export const CHAT_PROSE_TYPE = 'font-reading-serif text-[15px] leading-[1.55]';

/**
 * The body type of the person's side of a conversation — their message and
 * the composer, so the words being typed look like the words already sent.
 * `font-reading` is Inter (see index.css): the system stack the rest of the
 * app uses draws thin and grey at this size on a dark ground on Windows;
 * Inter's x-height and stem weight read the same on every OS.
 */
export const CHAT_MESSAGE_TYPE = 'font-reading text-[14px] leading-[1.55]';

type MdProps = { children?: React.ReactNode; className?: string; style?: React.CSSProperties };

export const chatProseComponents = {
  p: ({ children }: MdProps) => <p className="my-[0.6em] first:mt-0 last:mb-0">{children}</p>,
  strong: ({ children }: MdProps) => <strong className="font-semibold">{children}</strong>,
  em: ({ children }: MdProps) => <em className="italic">{children}</em>,
  del: ({ children }: MdProps) => <del className="line-through text-slate-400">{children}</del>,
  h1: ({ children }: MdProps) => <h1 className="mt-[1.1em] mb-[0.35em] text-[1.2em] font-semibold leading-snug tracking-[-0.01em] first:mt-0">{children}</h1>,
  h2: ({ children }: MdProps) => <h2 className="mt-[1.1em] mb-[0.3em] text-[1.1em] font-semibold leading-snug tracking-[-0.01em] first:mt-0">{children}</h2>,
  h3: ({ children }: MdProps) => <h3 className="mt-[1em] mb-[0.25em] text-[1.0333em] font-semibold leading-snug first:mt-0">{children}</h3>,
  h4: ({ children }: MdProps) => <h4 className="mt-[0.9em] mb-[0.2em] font-semibold first:mt-0">{children}</h4>,
  h5: ({ children }: MdProps) => <h5 className="mt-[0.9em] mb-[0.2em] font-semibold first:mt-0">{children}</h5>,
  h6: ({ children }: MdProps) => <h6 className="mt-[0.9em] mb-[0.2em] text-[0.9375em] font-semibold text-slate-400 first:mt-0">{children}</h6>,
  // Markers hang in the margin (`list-outside` + left padding) so wrapped
  // lines keep the text edge. `[li>&]` keeps a nested list tight to the item
  // that introduces it; the outer list alone gets paragraph spacing.
  ul: ({ children }: MdProps) => <ul className="my-[0.6em] list-disc list-outside pl-[1.5em] space-y-[0.2em] marker:text-slate-400 first:mt-0 last:mb-0 [li>&]:my-[0.2em]">{children}</ul>,
  // `start` is the number the writer's list began at ("3. …" answers point
  // 3); dropping it would redraw their 3 and 4 as 1 and 2.
  ol: ({ children, start }: MdProps & { start?: number }) => <ol start={start} className="my-[0.6em] list-decimal list-outside pl-[1.75em] space-y-[0.2em] marker:text-slate-400 marker:tabular-nums first:mt-0 last:mb-0 [li>&]:my-[0.2em]">{children}</ol>,
  // A loose list wraps each item in <p>; the item's own gap already
  // separates it, so those paragraphs give up most of their margin.
  li: ({ children }: MdProps) => <li className="pl-[0.2em] [&>p]:my-[0.25em] [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">{children}</li>,
  // GFM task-list boxes: shown, not interactive — ticking one here would
  // change nothing the model can see.
  input: ({ checked }: { [key: string]: unknown; checked?: unknown }) => (
    <input type="checkbox" checked={!!checked} readOnly disabled className="mr-1.5 h-[0.875em] w-[0.875em] translate-y-[0.1em] rounded accent-slate-400 opacity-90" />
  ),
  a: ({ children, href }: MdProps & { href?: string }) => (
    <ChatLink href={href} className="underline decoration-slate-500 underline-offset-2 hover:decoration-slate-300">{children}</ChatLink>
  ),
  blockquote: ({ children }: MdProps) => (
    <blockquote className="my-[0.6em] border-l-2 border-slate-600 pl-[1em] text-slate-300 [&>p]:my-[0.25em]">{children}</blockquote>
  ),
  hr: () => <hr className="my-[1em] border-slate-700/70" />,
  code: ({ children, className }: MdProps) => {
    if (className) {
      // Fenced block child — `pre` owns the chrome; this just sets the font.
      return <code className={`${className} font-mono text-slate-200`}>{children}</code>;
    }
    return <code className="rounded-[0.3em] bg-white/[0.07] px-[0.35em] py-[0.1em] font-mono text-[0.85em]">{children}</code>;
  },
  // Fenced blocks carry a copy button — see ChatCodeBlock. A ```mermaid
  // fence is drawn as its diagram once it parses (see ChatMermaid).
  pre: ({ children }: MdProps) => {
    const block = <ChatCodeBlock>{children}</ChatCodeBlock>;
    const mermaid = fenceSource(children, 'mermaid');
    return mermaid ? <ChatMermaid source={mermaid} fallback={block} /> : block;
  },
  // The table scrolls inside its own frame rather than widening the column.
  table: ({ children }: MdProps) => (
    <div className="my-[0.7em] overflow-x-auto rounded-lg border border-slate-700/70 first:mt-0 last:mb-0">
      <table className="w-full border-collapse text-[0.875em] leading-snug">{children}</table>
    </div>
  ),
  thead: ({ children }: MdProps) => <thead className="bg-white/[0.04]">{children}</thead>,
  tbody: ({ children }: MdProps) => <tbody>{children}</tbody>,
  tr: ({ children }: MdProps) => <tr className="border-t border-slate-700/60 first:border-t-0">{children}</tr>,
  // `style` carries the column alignment GFM parsed from the delimiter row.
  th: ({ children, style }: MdProps) => <th style={style} className="px-[0.8em] py-[0.45em] text-left font-semibold">{children}</th>,
  td: ({ children, style }: MdProps) => <td style={style} className="px-[0.8em] py-[0.45em] align-top">{children}</td>,
};
