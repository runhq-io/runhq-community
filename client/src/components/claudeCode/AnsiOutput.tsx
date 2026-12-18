/**
 * Terminal output (see @runhq/ui renderAnsi) drawn as monospace lines. The
 * 16 palette colours are the app's own Tailwind colours, so every theme
 * re-points them along with everything else; 256-colour and truecolour
 * values are the exact RGB the program asked for.
 */
import React from 'react';
import type { AnsiColor, AnsiLine, AnsiStyle } from '@runhq/ui';

/** Palette 0–15 as text colours (normal 0–7, bright 8–15). Literal, for Tailwind's scanner. */
const FG = [
  'text-slate-500', 'text-red-400', 'text-green-400', 'text-yellow-300', 'text-blue-400', 'text-fuchsia-400', 'text-cyan-400', 'text-slate-300',
  'text-slate-400', 'text-red-300', 'text-green-300', 'text-yellow-200', 'text-blue-300', 'text-fuchsia-300', 'text-cyan-300', 'text-slate-100',
];
const BG = [
  'bg-slate-800', 'bg-red-500/30', 'bg-green-500/30', 'bg-yellow-500/30', 'bg-blue-500/30', 'bg-fuchsia-500/30', 'bg-cyan-500/30', 'bg-slate-500/40',
  'bg-slate-600', 'bg-red-400/40', 'bg-green-400/40', 'bg-yellow-400/40', 'bg-blue-400/40', 'bg-fuchsia-400/40', 'bg-cyan-400/40', 'bg-slate-300/50',
];

function rgb(c: Extract<AnsiColor, { kind: 'rgb' }>): string {
  return `rgb(${c.r} ${c.g} ${c.b})`;
}

function spanProps(style: AnsiStyle): { className: string; style?: React.CSSProperties } {
  // Inverse swaps the two; a default colour swaps in as the text's own.
  const fg = style.inverse ? style.bg : style.fg;
  const bg = style.inverse ? style.fg : style.bg;
  const classes: string[] = [];
  const css: React.CSSProperties = {};
  if (fg?.kind === 'palette') classes.push(FG[fg.index]);
  else if (fg?.kind === 'rgb') css.color = rgb(fg);
  else if (style.inverse) classes.push('text-slate-950');
  if (bg?.kind === 'palette') classes.push(BG[bg.index]);
  else if (bg?.kind === 'rgb') css.backgroundColor = rgb(bg);
  else if (style.inverse) classes.push('bg-slate-300');
  if (style.bold) classes.push('font-semibold');
  if (style.dim) classes.push('opacity-60');
  if (style.italic) classes.push('italic');
  if (style.underline && style.strike) classes.push('[text-decoration-line:underline_line-through]');
  else if (style.underline) classes.push('underline');
  else if (style.strike) classes.push('line-through');
  return { className: classes.join(' '), ...(Object.keys(css).length ? { style: css } : {}) };
}

export const AnsiOutput: React.FC<{ lines: AnsiLine[]; className?: string }> = ({ lines, className }) => (
  <pre className={`font-mono text-[12px] leading-[1.5] text-slate-300 whitespace-pre-wrap break-words ${className ?? ''}`}>
    {lines.map((spans, i) => (
      <div key={i} className="min-h-[1.5em]">
        {spans.map((span, j) => {
          const props = spanProps(span.style);
          return props.className || props.style ? <span key={j} {...props}>{span.text}</span> : <React.Fragment key={j}>{span.text}</React.Fragment>;
        })}
      </div>
    ))}
  </pre>
);
