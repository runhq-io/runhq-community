import React, { useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ReactMarkdownProps } from 'react-markdown';
import { ChatEntityLink } from './ChatEntityLink';
import { ChatLink } from './ChatLink';
import { isChatEntityKind } from './entityRefs';
import { remarkHardBreaks } from './remarkHardBreaks';
import { ENTITY_KIND_PROPERTY, ENTITY_VALUE_PROPERTY, rehypeChatEntities } from './rehypeChatEntities';

/**
 * Who wrote the text decides how a newline is read.
 *
 * `'human'` — text a person typed or pasted. Under plain CommonMark a single
 * newline is a *soft* break that renders as a space, so a message typed as
 *
 *     just trying to be practical
 *     alice — 7:38 PM
 *     yes makes sense
 *
 * reflowed into one run-on paragraph, while the same text kept its shape
 * everywhere it is shown as plain text (the task detail panel renders the
 * description with `whitespace-pre-wrap`). People writing in a chat box mean a
 * newline as a new line — the same call GitHub comments, Slack and Discord
 * make — so `remarkHardBreaks` maps soft breaks to `<br>`.
 *
 * `'model'` — markdown a model generated. Models emit real CommonMark and rely
 * on soft-break semantics, wrapping a paragraph across lines for readability
 * and expecting it to reflow. Forcing `<br>` there would shred prose into
 * ragged lines, so model output keeps standard CommonMark parsing.
 *
 * Either way this only affects *soft* breaks: fenced code, lists, tables and
 * blank-line paragraph splits parse identically under both.
 */
export type ChatAuthor = 'human' | 'model';

const HUMAN_PLUGINS = [remarkGfm, remarkHardBreaks];
const MODEL_PLUGINS = [remarkGfm];

/**
 * Chat is written in the workspace's own identifiers, so every chat surface
 * linkifies them — a job id, a ticket, a `ticket-…` branch or a PR number
 * becomes the thing itself, one click away. It belongs here, with the plugin
 * sets, for the same reason they do: this is the one place that decides how a
 * chat message is read, and a reference should not be clickable in the dock
 * and dead in a job's pane. See `rehypeChatEntities`.
 */
const REHYPE_PLUGINS = [rehypeChatEntities];

/**
 * A link the message itself wrote, for a surface that supplies no `a` of its
 * own. Where it goes is decided the same way everywhere (see {@link
 * ./ChatLink}): in-app when it points inside the app, a new tab only when it
 * leaves. A surface that wants its own colours passes its own `a` — rendering
 * a `ChatLink` inside it, never a bare `<a target="_blank">`.
 */
function DefaultChatAnchor({ href, children }: { href?: string; children?: React.ReactNode }) {
  return <ChatLink href={href} className="text-blue-400 hover:underline">{children}</ChatLink>;
}

type MarkdownSpanProps = {
  node?: { properties?: Record<string, unknown> };
  children?: React.ReactNode;
} & Record<string, unknown>;

/**
 * The marker elements {@link rehypeChatEntities} leaves, rendered as links.
 *
 * Any other `span` is the caller's business, so this defers to the caller's
 * own `span` override when it has one — the entity layer is added to each
 * surface's typography rather than replacing part of it.
 */
function entitySpan(inherited: React.ElementType | undefined) {
  return function EntitySpan({ node, children, ...props }: MarkdownSpanProps) {
    const kind = node?.properties?.[ENTITY_KIND_PROPERTY];
    const value = node?.properties?.[ENTITY_VALUE_PROPERTY];
    if (isChatEntityKind(kind) && typeof value === 'string') {
      return <ChatEntityLink entity={{ kind, value }}>{children}</ChatEntityLink>;
    }
    const Inherited = inherited;
    if (Inherited) return <Inherited {...props} node={node}>{children}</Inherited>;
    return <span {...(props as React.HTMLAttributes<HTMLSpanElement>)}>{children}</span>;
  };
}

interface ChatMarkdownProps {
  children: string;
  /**
   * Required on purpose: newline handling is a real rendering decision, so
   * every chat surface has to state who authored the text rather than
   * inheriting a default.
   */
  authored: ChatAuthor;
  /** Element overrides — each surface supplies its own chat typography. */
  components?: ReactMarkdownProps['components'];
  className?: string;
}

/**
 * Markdown renderer for chat message bodies. Centralises the plugin sets so
 * every chat surface agrees on how a message is parsed.
 *
 * Memoized: what it draws is a pure function of its props, and parsing is the
 * expensive part of drawing a conversation. The views holding a chat also hold
 * its composer, so without this every keystroke parsed every message on screen
 * again (80 parses a key in a 40-exchange job). Callers pass module-level
 * `components`, so the props stay equal between keystrokes.
 */
export const ChatMarkdown = React.memo(function ChatMarkdown({ children, authored, components, className }: ChatMarkdownProps) {
  const merged = useMemo(
    () => ({
      a: DefaultChatAnchor,
      ...components,
      span: entitySpan(components?.span as React.ElementType | undefined),
    }) as ReactMarkdownProps['components'],
    [components],
  );
  return (
    <ReactMarkdown
      remarkPlugins={authored === 'human' ? HUMAN_PLUGINS : MODEL_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={merged}
      className={className}
    >
      {children}
    </ReactMarkdown>
  );
});
