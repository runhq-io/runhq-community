/**
 * HomeNavLink — the one control that opens the global Home hub.
 *
 * Home is cloud-wide (Tickets, Servers, Marketing), so it is presented as a
 * peer of the server list rather than an item inside one server's menu: the
 * top square of the desktop `ServerRail`, and the leading button of the mobile
 * drawer's header. Both render THIS, so the two surfaces can never disagree
 * about what Home is or how it behaves — only about how big it is.
 *
 * Two rules live here, once:
 *
 * 1. Home is addressable, so it is a REAL anchor and a cmd/ctrl/shift/middle
 *    click is left to the browser — a new tab, "Copy link address", the lot —
 *    exactly as `ChannelPane`'s rows do it. Only a plain click is intercepted
 *    and handed to the router.
 * 2. The hub's URL hangs off a server (`/server/:id/home`) even though its
 *    content does not, so with no connected server there is nothing to point
 *    at. It degrades to a disabled <button>, never an href-less <a> — that is
 *    neither a link nor keyboard-focusable.
 */
import type { ReactNode, MouseEvent as ReactMouseEvent } from 'react';
import { isBrowserHandledClick } from '../../lib/browserHandledClick';

export interface HomeNavLinkProps {
  /** The hub's URL, or `null` when no server is connected to hang it off. */
  href: string | null;
  /** True while the hub is the view on screen. */
  active: boolean;
  /** Plain (unmodified) click — navigate in this tab. */
  onGoHome: () => void;
  /** The surface's own styling; it decides the shape, this decides the semantics. */
  className: string;
  onMouseEnter?: (e: ReactMouseEvent) => void;
  onMouseLeave?: () => void;
  children: ReactNode;
}

export function HomeNavLink({
  href,
  active,
  onGoHome,
  className,
  onMouseEnter,
  onMouseLeave,
  children,
}: HomeNavLinkProps) {
  const shared = {
    'aria-label': 'Home',
    'aria-current': active ? ('true' as const) : undefined,
    onMouseEnter,
    onMouseLeave,
  };

  if (!href) {
    return (
      <button type="button" {...shared} disabled className={`${className} opacity-50 cursor-default`}>
        {children}
      </button>
    );
  }
  return (
    <a
      href={href}
      {...shared}
      className={className}
      onClick={(e) => {
        // Modified click: leave it to the browser, which opens the href in its
        // own tab/window. Navigating here would drag THIS tab along too.
        if (isBrowserHandledClick(e)) return;
        e.preventDefault();
        onGoHome();
      }}
    >
      {children}
    </a>
  );
}
