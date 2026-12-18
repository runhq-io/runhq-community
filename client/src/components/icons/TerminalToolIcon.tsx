import { forwardRef } from 'react';
import type { LucideIcon, LucideProps } from 'lucide-react';

/**
 * Terminal-tool glyph: a framed terminal window enclosing the `>_` prompt.
 *
 * This is the geometry of lucide-react's `SquareTerminal`, vendored locally
 * because the version pinned in this project (lucide-react@0.294.0) predates
 * that icon. The bare `Terminal` icon (`>_` with no frame) read as weak and
 * ambiguous at tab/badge sizes; the enclosing rounded rectangle makes it
 * unmistakably a terminal at 14–16px.
 *
 * Implemented as a `forwardRef` and typed as `LucideIcon` so it is a true
 * drop-in wherever a lucide icon is expected — including the tool-config
 * tables that type their `Icon` field as a lucide component, and consumers
 * that forward a ref to the underlying `<svg>`. Size/color come from
 * `className` (stroke is `currentColor`), matching every sibling tool icon.
 */
export const TerminalToolIcon = forwardRef<SVGSVGElement, LucideProps>(
  ({ size = 24, className, ...props }, ref) => (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      {...props}
    >
      <path d="m7 11 2-2-2-2" />
      <path d="M11 13h4" />
      <rect width="18" height="18" x="3" y="3" rx="2" />
    </svg>
  ),
) as LucideIcon;

TerminalToolIcon.displayName = 'TerminalToolIcon';
