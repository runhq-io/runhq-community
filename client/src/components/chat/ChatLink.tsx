/**
 * A link a chat message wrote, rendered so that a link INTO this app stays in
 * this app.
 *
 * The React half of {@link ./chatHrefs}: it binds the pure rule to the
 * connected workspace and draws the result with {@link ./surfaceLink}'s
 * `DestinationLink` — the same anchor the ids inside a message and the action
 * chips under a reply use. So every clickable thing in chat behaves one way:
 * a real `<a href>` (⌘-click, middle-click and "Copy link address" all work),
 * a plain click that navigates in-app when the destination is in-app, and a
 * new tab only when the link actually leaves.
 *
 * Every chat surface renders its markdown links through this. The `className`
 * stays the surface's own — its typography is its business — but where a
 * click GOES is not something a surface should be deciding for itself; that
 * is how the dock came to open its own pages in a second window.
 *
 * A link to a FILE on the workspace (how coding agents cite the code they
 * touched) opens it in the Files tool of the project being viewed.
 */
import React, { useMemo } from 'react';
import { assistantSurfaceProjectId } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { useFilesOpenRequestStore, type FilesOpenRequest } from '../files/filesOpenRequests';
import { resolveViewingSurface } from './assistant/viewingContext';
import { resolveChatHref } from './chatHrefs';
import { DestinationLink, useSurfaceResolver } from './surfaceLink';

export interface ChatLinkProps {
  href?: string;
  className?: string;
  children: React.ReactNode;
}

/** `children` as a link to `href` — in-app when `href` points inside the app. */
export function ChatLink({ href, className, children }: ChatLinkProps) {
  const serverId = useConnectionStore((s) => s.serverId);
  const surface = useSurfaceResolver();
  const destination = useMemo(
    // The page is read at render: it is the base a relative href resolves
    // against and the origin "inside the app" is measured from, and both are
    // properties of where the reader is, not of the message.
    () => {
      const file = (target: FilesOpenRequest) => {
        // The project on screen is the one whose workspace the message was
        // written in — a job's chat sits on that job's project.
        const projectId = assistantSurfaceProjectId(resolveViewingSurface(serverId, window.location));
        const files = projectId ? surface({ kind: 'project_tab', projectId, tab: 'files' }) : null;
        if (!projectId || !files) return null;
        return {
          path: files.path,
          apply: () => {
            useFilesOpenRequestStore.getState().request(projectId, target);
            files.apply();
          },
        };
      };
      return resolveChatHref(href, { pageUrl: window.location.href, serverId, surface, file });
    },
    [href, serverId, surface],
  );
  if (!destination) return <span className={className}>{children}</span>;
  return (
    <DestinationLink destination={destination} className={className} data-chat-link>
      {children}
    </DestinationLink>
  );
}
