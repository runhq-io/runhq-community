/**
 * A ```mermaid fence in a chat reply, drawn as the diagram it describes.
 *
 * Mermaid is large (and only some replies ever carry a diagram), so it is
 * loaded on the first diagram, never with the app. It renders with
 * `securityLevel: 'strict'` — the source is model output, so labels are
 * sanitized and nothing in a diagram can run script or bind clicks — and in
 * the app's current light or dark scheme, re-drawn when the theme changes.
 *
 * Until the source parses it stays the code block it is: a fence still
 * streaming in is half a diagram, and one with a mistake in it is still worth
 * reading (and copying) as text.
 */
import React, { useEffect, useId, useState } from 'react';
import { themeScheme } from '@runhq/ui/tokens';
import { useTheme } from '../../lib/theme';

type MermaidApi = typeof import('mermaid').default;

let mermaidModule: Promise<MermaidApi> | null = null;
function loadMermaid(): Promise<MermaidApi> {
  mermaidModule ??= import('mermaid').then((m) => m.default);
  return mermaidModule;
}

/**
 * Mermaid keeps one global configuration and renders through one scratch
 * element, so renders go one at a time, each initialised for its own theme.
 */
let queue: Promise<unknown> = Promise.resolve();
function renderDiagram(id: string, source: string, scheme: 'light' | 'dark'): Promise<string> {
  const run = queue.then(async () => {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: scheme === 'dark' ? 'dark' : 'default',
      suppressErrorRendering: true,
      fontFamily: 'inherit',
    });
    // Throws on a syntax error; nothing is drawn.
    await mermaid.parse(source);
    const { svg } = await mermaid.render(id, source);
    return svg;
  });
  queue = run.catch(() => undefined);
  return run;
}

/** While a reply streams, its fence changes with every token: draw once it holds still. */
const SETTLE_MS = 200;

export function ChatMermaid({ source, fallback }: { source: string; fallback: React.ReactNode }) {
  const [theme] = useTheme();
  const scheme = themeScheme(theme);
  const reactId = useId();
  const [svg, setSvg] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      // Mermaid uses the id as an element id and in CSS selectors.
      const id = `mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
      renderDiagram(id, source.trim(), scheme).then(
        (out) => { if (!cancelled) setSvg(out); },
        () => { if (!cancelled) setSvg(null); },
      );
    }, SETTLE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [source, scheme, reactId]);

  if (!svg) return <>{fallback}</>;
  return (
    <div
      data-testid="chat-mermaid"
      role="img"
      aria-label="Diagram"
      className="my-[0.7em] overflow-x-auto rounded-lg border border-slate-700/70 bg-slate-950/40 p-3 first:mt-0 last:mb-0 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
      // Mermaid's own output, sanitized by it under securityLevel 'strict'.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

/** The language a fenced block was given (`language-mermaid` → `mermaid`), from react-markdown's `code` child. */
export function fenceSource(children: React.ReactNode, language: string): string | null {
  const child = React.Children.toArray(children)[0];
  if (!React.isValidElement(child)) return null;
  const props = child.props as { className?: unknown; children?: unknown };
  if (typeof props.className !== 'string' || !props.className.split(/\s+/).includes(`language-${language}`)) return null;
  const text = React.Children.toArray(props.children as React.ReactNode).filter((c): c is string => typeof c === 'string').join('');
  return text.trim() ? text : null;
}
