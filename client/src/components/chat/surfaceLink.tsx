/**
 * A place in the app, rendered as a real link.
 *
 * Both halves of "clickable chat" need the same two things — an `href` the
 * browser understands and a plain click that navigates in-app — so they are
 * written once here: the ids inside a message ({@link ./ChatEntityLink}) and
 * the action log's chips under an agent's reply
 * ({@link ./assistant/AssistantActionChips}).
 *
 * Why a real `<a href>` rather than a click handler on a span: it is what
 * makes ⌘-click open a new tab, middle-click work, "Copy link address" give
 * something meaningful, and the status bar tell you where you are about to
 * go. The handler then takes over the PLAIN click so navigating inside the
 * app stays a selection change rather than a page load.
 *
 * Outside a router (an isolated unit test) the children render as they are:
 * navigation is the whole point of a link, and one that cannot navigate has
 * nothing to offer.
 */
import React, { useCallback } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import type { AssistantSurface } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { resolveAssistantNavigation } from './assistant/assistantNavigation';

/** Somewhere the user can be sent. */
export interface AppDestination {
  /** Where the link points: an in-app path, or an absolute URL. */
  href: string;
  /** Opening it leaves the app, so it opens in a new tab. */
  external: boolean;
  /**
   * Tooltip — the thing that will open, named the way the user knows it.
   * Absent where the link's own text already says it (a URL a message wrote).
   */
  title?: string;
  /**
   * Store writes that put the app on the surface, for an in-app destination
   * the shell reaches by selection rather than by routing alone. Absent when
   * pushing the path is the whole navigation.
   */
  apply?: () => void;
}

function RoutedLink({ destination, className, children, ...rest }: LinkProps) {
  const navigate = useNavigate();
  return (
    <a
      {...rest}
      href={destination.href}
      title={destination.title}
      className={className}
      onClick={(e) => {
        // A modified click is the browser's ("open in a new tab"), and the
        // real `href` is what makes that work — so only a plain click is
        // taken over for in-app navigation.
        if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        destination.apply?.();
        navigate(destination.href);
      }}
    >
      {children}
    </a>
  );
}

type LinkProps = {
  destination: AppDestination;
  className?: string;
  children: React.ReactNode;
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'title' | 'className' | 'children'>;

/** `children` as a link to `destination`. */
export function DestinationLink({ destination, className, children, ...rest }: LinkProps) {
  const inRouter = useInRouterContext();
  if (destination.external) {
    return (
      <a {...rest} href={destination.href} title={destination.title} target="_blank" rel="noreferrer" className={className}>
        {children}
      </a>
    );
  }
  if (!inRouter) return <>{children}</>;
  return <RoutedLink {...rest} destination={destination} className={className}>{children}</RoutedLink>;
}

/**
 * `resolveAssistantNavigation` bound to the connected workspace: a surface in,
 * the URL and the store writes that open it out — null when there is no
 * workspace, or it cannot reach the surface named (a project that has since
 * been deleted, a tab this server does not have).
 *
 * One binding, because every way into a surface from chat wants the same one:
 * a chip under a reply, an id inside a message, a URL the message wrote.
 */
export function useSurfaceResolver(): (target: AssistantSurface) => { path: string; apply: () => void } | null {
  const serverId = useConnectionStore((s) => s.serverId);
  return useCallback((target: AssistantSurface) => {
    if (!serverId) return null;
    const resolved = resolveAssistantNavigation(serverId, target);
    return resolved.ok ? { path: resolved.path, apply: resolved.apply } : null;
  }, [serverId]);
}

/**
 * An app surface as a destination, against the connected workspace — null
 * when there is no surface, or the workspace cannot reach the one named (a
 * project that has since been deleted, a tab this server does not have).
 */
export function useSurfaceDestination(target: AssistantSurface | undefined | null, title: string): AppDestination | null {
  const resolve = useSurfaceResolver();
  const resolved = target ? resolve(target) : null;
  if (!resolved) return null;
  return { href: resolved.path, external: false, title, apply: resolved.apply };
}
