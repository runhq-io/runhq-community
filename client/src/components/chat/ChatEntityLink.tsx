/**
 * A thing a chat message named, rendered as a link to it.
 *
 * This is the React half of chat entity links: it binds the pure scanner
 * ({@link ./entityRefs}) and the pure resolver ({@link ./chatEntityLinks}) to
 * this workspace's stores and to the router, and draws the result.
 *
 * Two deliberate decisions:
 *
 *  - **A reference that does not resolve renders as plain text.** Every
 *    surface here shows model-written prose, and a link that leads to a blank
 *    page is worse than the id it replaced. So the id must name something
 *    this workspace can reach before it becomes clickable.
 *  - **The stores are read, not subscribed to.** A chat transcript can hold
 *    hundreds of references; subscribing each of them to the job map would
 *    re-render the whole transcript on every job status tick. Instead a
 *    reference resolves against the workspace as it stands when the message
 *    renders — and a chat re-renders whenever anything arrives in it, so data
 *    that hydrates a moment later is picked up on the next message.
 *
 * Outside a router (an isolated unit test) the links degrade to plain text
 * rather than throwing: navigation is the whole point of one, and a component
 * that cannot navigate has nothing to offer.
 */
import React, { createContext, useContext, useMemo } from 'react';
import type { AssistantSurface } from '@runhq/server-protocol';
import {
  useChannelStore,
  useConnectionStore,
  useJobStore,
  useProjectStore,
  useTodoStore,
} from '@runhq/ui';
import { buildProjectPath } from '../../pages/serverPath';
import { resolveAssistantNavigation } from './assistant/assistantNavigation';
import { resolveChatEntity, type ChatEntityLookups } from './chatEntityLinks';
import { splitChatEntities, type ChatEntityRef } from './entityRefs';
import { DestinationLink } from './surfaceLink';

/**
 * The project whose conversation this is.
 *
 * Only `#123` needs it — a pull request number means nothing without a repo
 * to resolve it against, and the repo is the project's. Ids carry their own
 * project, so every other reference resolves without this. A surface that
 * does not provide one falls back to the selected project, which is what the
 * shell is showing anyway.
 */
const ChatEntityProjectContext = createContext<string | null>(null);

/** Scope the chat inside to a project, so its `#123`s resolve to that repo. */
export function ChatEntityProjectScope({ projectId, children }: { projectId: string | null | undefined; children: React.ReactNode }) {
  return <ChatEntityProjectContext.Provider value={projectId ?? null}>{children}</ChatEntityProjectContext.Provider>;
}

/** A todo's project: its channel's, falling back to the row's own legacy field. */
function projectOfTodo(channelId: string | undefined, legacyProjectId?: string | null): string | null {
  if (channelId) {
    const channel = useChannelStore.getState().channels.get(channelId);
    if (channel?.projectId) return channel.projectId;
  }
  return legacyProjectId ?? null;
}

/**
 * A task by workspace id, canonical (cloud) id, or eight-hex short id.
 *
 * The short id is the first eight characters of the canonical id — the same
 * slice the `ticket-<8hex>` branch and the `/task/<8hex>` share link are
 * built from — so it is matched against the canonical id, the workspace id
 * and the recorded branch. Full rows are searched first, then the lean index
 * (`todoIndex`), which is the only place a settled ticket outside the newest
 * couple of hundred still appears.
 */
function findTask(key: string): { id: string; projectId: string | null; title?: string | null } | null {
  const { todos, todoIndex } = useTodoStore.getState();
  const exact = todos.get(key);
  if (exact) return { id: exact.id, projectId: projectOfTodo(exact.channelId, exact.projectId), title: exact.title };
  const branch = key.length === 8 ? `ticket-${key}` : null;
  const matchesShort = (id: string, canonicalId?: string | null, gitBranch?: string | null) =>
    canonicalId === key
    || (branch !== null && (id.slice(0, 8) === key || canonicalId?.slice(0, 8) === key || gitBranch === branch));
  for (const todo of todos.values()) {
    if (matchesShort(todo.id, todo.canonicalTaskId, todo.gitBranch)) {
      return { id: todo.id, projectId: projectOfTodo(todo.channelId, todo.projectId), title: todo.title };
    }
  }
  for (const entry of todoIndex?.values() ?? []) {
    if (matchesShort(entry.id, null, entry.gitBranch)) {
      return { id: entry.id, projectId: projectOfTodo(entry.channelId) };
    }
  }
  return null;
}

/** The lookups a reference resolves against, bound to the connected workspace. */
export function useChatEntityLookups(): ChatEntityLookups {
  const serverId = useConnectionStore((s) => s.serverId);
  const scopedProjectId = useContext(ChatEntityProjectContext);
  return useMemo<ChatEntityLookups>(() => ({
    surface: (target: AssistantSurface) => {
      if (!serverId) return null;
      const resolved = resolveAssistantNavigation(serverId, target);
      return resolved.ok ? { path: resolved.path, apply: resolved.apply } : null;
    },
    projectPath: (projectId) => (serverId ? buildProjectPath(serverId, projectId) : null),
    findJob: (jobId) => {
      const job = useJobStore.getState().jobs.get(jobId);
      return job ? { projectId: job.projectId, name: job.name } : null;
    },
    findTask,
    findProject: (projectId) => {
      const project = useProjectStore.getState().projects.get(projectId);
      return project ? { name: project.name } : null;
    },
    selectProject: (projectId) => useProjectStore.getState().selectProject(projectId),
    repo: () => {
      const projectId = scopedProjectId ?? useProjectStore.getState().selectedProjectId;
      const github = projectId ? useProjectStore.getState().projects.get(projectId)?.github : null;
      return github ? { owner: github.repoOwner, name: github.repoName } : null;
    },
  }), [serverId, scopedProjectId]);
}

/**
 * Quiet enough to read as prose — an id keeps its shape and its place in the
 * sentence, and only the underline and the pointer say it is a way in.
 */
const LINK_CLASS = 'text-blue-300 underline decoration-blue-400/40 underline-offset-2 hover:text-blue-200 hover:decoration-blue-300 cursor-pointer';

export interface ChatEntityLinkProps {
  entity: ChatEntityRef;
  children: React.ReactNode;
}

/** `children` as a link to `entity`, or as plain text when it resolves to nothing. */
export function ChatEntityLink({ entity, children }: ChatEntityLinkProps) {
  const lookups = useChatEntityLookups();
  const { kind, value } = entity;
  const destination = useMemo(() => resolveChatEntity({ kind, value }, lookups), [kind, value, lookups]);
  if (!destination) return <>{children}</>;
  return (
    <DestinationLink destination={destination} className={LINK_CLASS} data-chat-entity-link>
      {children}
    </DestinationLink>
  );
}

/**
 * Plain text with the things it names turned into links — the non-markdown
 * path (a person's message in a room, which is shown verbatim).
 */
export function linkChatEntities(text: string, keyPrefix: string): React.ReactNode[] {
  return splitChatEntities(text).map((segment, i) =>
    segment.kind === 'text' ? (
      segment.text
    ) : (
      <ChatEntityLink key={`${keyPrefix}-e${i}`} entity={segment.ref}>{segment.text}</ChatEntityLink>
    ),
  );
}
