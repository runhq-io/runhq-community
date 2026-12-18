import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ChevronDown, ChevronUp, FileText, ImageOff, RotateCw } from 'lucide-react';
import type { PrDescriptionState } from '../../hooks/usePrDescription';
import {
  urlContextForPr, resolveDescriptionUrl, linkBaseFor, isLoadableImageUrl, isFollowableImageUrl,
  type DescriptionUrlContext,
} from './prDescriptionUrls';

/**
 * Height (px) the description is clamped to before a "Show more" toggle appears.
 * Long bodies — PR templates, checklists, pasted logs — must not push the diff
 * itself off the first screen.
 */
const COLLAPSED_MAX_PX = 260;

/**
 * The clamp's fade-out: the text itself fades (a mask), so it reads as "the
 * text runs on past here" over whatever the panel's background is — a colour
 * overlay would have to match the composited panel colour exactly, and drifts
 * into a visible band the moment the palette changes.
 */
const CLAMP_FADE = 'linear-gradient(to bottom, black calc(100% - 2.5rem), transparent)';

/**
 * Markdown renderers for a PR body. GitHub renders descriptions as GFM, so the
 * same feature set (tables, task lists, strikethrough, autolinks) is enabled
 * here via remark-gfm. Raw HTML is NOT enabled: react-markdown drops it by
 * default, and a PR body is untrusted input — anyone who can open a pull
 * request writes it.
 *
 * Built per PR because links and images resolve against the repository the PR
 * lives in (see `prDescriptionUrls`).
 */
const buildComponents = (urls: DescriptionUrlContext | null) => ({
  p: ({ children }: { children?: React.ReactNode }) => (
    <p className="my-2 first:mt-0 last:mb-0 leading-relaxed">{children}</p>
  ),
  strong: ({ children }: { children?: React.ReactNode }) => (
    <strong className="font-semibold text-slate-100">{children}</strong>
  ),
  em: ({ children }: { children?: React.ReactNode }) => <em className="italic">{children}</em>,
  del: ({ children }: { children?: React.ReactNode }) => (
    <del className="line-through text-slate-500">{children}</del>
  ),
  h1: ({ children }: { children?: React.ReactNode }) => (
    <h1 className="text-[15px] font-semibold text-slate-100 mt-3 mb-1 first:mt-0">{children}</h1>
  ),
  h2: ({ children }: { children?: React.ReactNode }) => (
    <h2 className="text-sm font-semibold text-slate-100 mt-3 mb-1 first:mt-0">{children}</h2>
  ),
  h3: ({ children }: { children?: React.ReactNode }) => (
    <h3 className="text-[13px] font-semibold text-slate-100 mt-3 mb-1 first:mt-0">{children}</h3>
  ),
  // remark-gfm marks task lists (`- [x] …`) with `contains-task-list` /
  // `task-list-item`; those carry a checkbox instead of a bullet, exactly as on
  // GitHub, so they drop the marker and its indent.
  ul: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <ul className={`my-1.5 space-y-0.5 ${className?.includes('contains-task-list') ? 'list-none pl-0' : 'list-disc pl-4 marker:text-slate-600'}`}>
      {children}
    </ul>
  ),
  ol: ({ children, start }: { children?: React.ReactNode; start?: number }) => (
    <ol start={start} className="list-decimal pl-4 my-1.5 space-y-0.5 marker:text-slate-600">{children}</ol>
  ),
  li: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <li className={`leading-relaxed ${className?.includes('task-list-item') ? 'list-none' : ''}`}>{children}</li>
  ),
  // GFM task-list items ("- [x] done"). Read-only here — editing a description
  // belongs on GitHub, and there is no write path for it in the workspace.
  input: (props: { [key: string]: unknown }) => (
    <input
      type="checkbox"
      checked={!!props.checked}
      readOnly
      disabled
      className="mr-1.5 align-middle accent-blue-300"
    />
  ),
  blockquote: ({ children }: { children?: React.ReactNode }) => (
    <blockquote className="border-l-2 border-slate-700 pl-2.5 my-1.5 text-slate-400">{children}</blockquote>
  ),
  a: ({ children, href }: { children?: React.ReactNode; href?: string }) => {
    // Relative targets mean "in the repository", as they do on GitHub — not
    // "in the RunHQ app", which is where they would otherwise point.
    const resolved = resolveDescriptionUrl(href, linkBaseFor(href, urls));
    // react-markdown blanks a dangerous scheme (`javascript:`, `data:`) rather
    // than dropping the link. An anchor with no destination reloads the app in
    // a new tab when clicked, so render the text without one.
    if (!resolved) return <span className="break-words">{children}</span>;
    return (
      <a href={resolved} target="_blank" rel="noopener noreferrer" className="text-blue-300 hover:text-blue-200 hover:underline break-words">
        {children}
      </a>
    );
  },
  code: ({ children, className }: { children?: React.ReactNode; className?: string }) =>
    className ? (
      // Fenced block child — `pre` owns the chrome; this only sets the font.
      <code className={`${className} font-mono text-xs text-slate-100`}>{children}</code>
    ) : (
      <code className="bg-slate-700/70 px-1 py-0.5 rounded text-slate-100 text-xs font-mono break-words">{children}</code>
    ),
  pre: ({ children }: { children?: React.ReactNode }) => (
    <pre className="bg-slate-950 border border-slate-700/60 p-3 rounded-lg my-2 overflow-x-auto text-xs leading-relaxed">{children}</pre>
  ),
  table: ({ children }: { children?: React.ReactNode }) => (
    <div className="my-1.5 overflow-x-auto">
      <table className="text-xs border-collapse">{children}</table>
    </div>
  ),
  th: ({ children }: { children?: React.ReactNode }) => (
    <th className="border border-slate-700 px-2 py-1 text-left font-semibold text-slate-200">{children}</th>
  ),
  td: ({ children }: { children?: React.ReactNode }) => (
    <td className="border border-slate-700 px-2 py-1 align-top">{children}</td>
  ),
  hr: () => <hr className="my-2 border-slate-700/70" />,
  img: (props: { [key: string]: unknown }) => {
    const raw = typeof props.src === 'string' ? props.src : undefined;
    const alt = typeof props.alt === 'string' ? props.alt : '';
    const src = resolveDescriptionUrl(raw, urls?.imageBase);
    // Screenshots pasted into a PR live on GitHub's asset hosts and load
    // inline. Anything else would call a stranger's server the moment this
    // page opens, so it becomes a link the reader chooses to follow — but only
    // if the URL is one worth following (see isFollowableImageUrl; "not loadable"
    // is not the same claim as "safe in an href"). Anything else keeps the
    // author's caption as plain text and offers nothing to click.
    if (!isLoadableImageUrl(src, urls)) {
      if (!isFollowableImageUrl(src)) return alt ? <span className="text-slate-400">{alt}</span> : null;
      return (
        <a
          href={src}
          target="_blank"
          rel="noopener noreferrer"
          title={`Not loaded automatically — this image is hosted outside GitHub (${src})`}
          className="my-1.5 inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/60 px-2 py-1 text-xs text-slate-400 hover:text-slate-200 hover:border-slate-600"
        >
          <ImageOff aria-hidden="true" className="w-3 h-3 shrink-0" />
          <span className="truncate max-w-[22rem]">{alt || 'External image'} — open</span>
        </a>
      );
    }
    return (
      // Keep it inside the column.
      <img
        src={src}
        alt={alt}
        loading="lazy"
        className="max-w-full h-auto rounded border border-slate-700/60 my-1.5"
      />
    );
  },
});

/**
 * The pull request's description, exactly as GitHub shows it on the PR's
 * Conversation tab — rendered markdown, not raw text — so reviewers get the
 * author's context without leaving the workspace.
 *
 * Renders nothing at all when there is no description (or none yet): an empty
 * "Description" box above every diff would be pure chrome.
 */
export const PrDescription: React.FC<{
  state: PrDescriptionState;
  onRetry: () => void;
  /** The PR's GitHub URL — identifies the repository relative links resolve against. */
  prUrl?: string;
  /** The ref those relative links point into (the PR's base branch). */
  baseRef?: string;
}> = ({ state, onRetry, prUrl, baseRef }) => {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const body = state.status === 'ready' ? (state.body ?? '') : '';
  const hasBody = body.trim().length > 0;
  const urls = useMemo(() => urlContextForPr(prUrl, baseRef), [prUrl, baseRef]);
  const components = useMemo(() => buildComponents(urls), [urls]);

  // A new description starts collapsed — the previous PR's expansion says
  // nothing about this one's length.
  useEffect(() => { setExpanded(false); }, [body]);

  // Whether the body is taller than the clamp, i.e. whether a "Show more"
  // toggle is warranted. Measured rather than guessed from character count:
  // wrapping, code blocks and images all decide the real height. Re-measured
  // as the content resizes (images finishing their load, the pane's width
  // changing) so the toggle never lies about hidden content.
  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!hasBody || !el) {
      setOverflows(false);
      return;
    }
    // Exact, not approximate: the clamped wrapper carries no vertical padding,
    // so its max-height IS the visible content height, and a body even
    // fractionally over the clamp is genuinely cut off. The bounding rect is
    // what carries that fraction — `scrollHeight` rounds to an integer, so a
    // 260.4px body reports 260 and would be clipped in silence. (Layout-free
    // environments report 0 here, which correctly reads as "nothing hidden".)
    const measure = () => setOverflows(el.getBoundingClientRect().height > COLLAPSED_MAX_PX);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [body, hasBody]);

  if (state.status === 'error') {
    return (
      <div className="mt-3 flex items-center gap-2 text-xs text-slate-400 font-normal">
        <span>Couldn’t load the description.</span>
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200"
        >
          <RotateCw aria-hidden="true" className="w-3 h-3" /> Retry
        </button>
      </div>
    );
  }
  // Loading and empty bodies render nothing: showing a box that then vanishes
  // for the (common) description-less PR is worse than a late arrival.
  if (!hasBody) return null;

  return (
    <section aria-label="Pull request description" className="mt-4 rounded-xl border border-slate-700/70 bg-slate-800/50 font-normal">
      <div className="flex items-center gap-1.5 px-4 pt-3 text-xs font-semibold text-slate-400">
        <FileText aria-hidden="true" className="w-3.5 h-3.5" /> Description
      </div>
      {/* The clamp box owns no padding — margins keep the inset — so its
          max-height measures the same thing the content's scrollHeight does. */}
      <div
        className="relative overflow-hidden mx-4 mt-1.5 mb-3"
        style={
          expanded
            ? undefined
            : { maxHeight: COLLAPSED_MAX_PX, ...(overflows ? { maskImage: CLAMP_FADE, WebkitMaskImage: CLAMP_FADE } : {}) }
        }
      >
        {/* `flow-root` makes this element a block formatting context, so the
            first/last block's vertical margins are contained INSIDE it instead
            of collapsing through. Without it they still occupy space in the
            clamp (which is its own BFC via overflow-hidden) but are missing
            from the scrollHeight below — measuring short by a dozen pixels and
            silently clipping a body that fits "just over" the line. */}
        <div ref={contentRef} className="flow-root text-[13px] text-slate-300 break-words">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{body}</ReactMarkdown>
        </div>
      </div>
      {overflows && (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          aria-expanded={expanded}
          className="w-full flex items-center justify-center gap-1 border-t border-slate-700/60 py-1.5 text-xs text-slate-400 hover:text-slate-200 hover:bg-slate-700/30 rounded-b-xl transition-colors"
        >
          {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </section>
  );
};

export default PrDescription;
