/**
 * useChatSessions — every chat the viewer can see, grouped by project (in the
 * user's project order) plus the server-wide ones, with unread counts and
 * how many are active: the web chat dock's CHATS view and the app's Chats screen, and the
 * source of the Chat button's counts. The one place it is derived, so the
 * picker, the button and the unread pills can never disagree.
 */
import { useMemo } from 'react';
import type { Channel, Project } from '@runhq/server-protocol';
import { useChatChannelsForProjects, useServerChatRooms } from './channelStore';
import { useProjectStore } from './projectStore';
import { useChatUnreadCounts } from './unreadStore';
import { useActiveChatCount } from './chatActivityStore';
import { orderProjects } from '../shell/orderProjects';

export interface ChatSessionGroup {
  /** The project, or null for the server-wide chats. */
  project: Project | null;
  rooms: readonly Channel[];
}

export interface ChatSessions {
  /** Server-wide chats first (when any), then each project with at least one chat. */
  groups: ChatSessionGroup[];
  byId: ReadonlyMap<string, Channel>;
  /** Positive unread counts by room id (the room shown in the sidebar is 0). */
  unreadCounts: ReadonlyMap<string, number>;
  unreadTotal: number;
  /**
   * How many of these chats are ACTIVE — a turn running in them, or
   * automations armed (monitoring something) — and how many of those are
   * working right now. Idle and finished chats are in neither.
   */
  activeTotal: number;
  workingTotal: number;
}

export function useChatSessions(): ChatSessions {
  const projectsMap = useProjectStore((s) => s.projects);
  const projects = useMemo(() => orderProjects(projectsMap), [projectsMap]);
  const projectIds = useMemo(() => projects.map((p) => p.id), [projects]);
  const roomsByProject = useChatChannelsForProjects(projectIds);
  const serverRooms = useServerChatRooms();
  const roomIds = useMemo(
    () => [...serverRooms.map((c) => c.id), ...[...roomsByProject.values()].flatMap((list) => list.map((c) => c.id))],
    [roomsByProject, serverRooms],
  );
  const unreadCounts = useChatUnreadCounts(roomIds);
  const { active: activeTotal, working: workingTotal } = useActiveChatCount(roomIds);

  return useMemo(() => {
    const groups: ChatSessionGroup[] = [];
    const byId = new Map<string, Channel>();
    if (serverRooms.length > 0) groups.push({ project: null, rooms: serverRooms });
    for (const room of serverRooms) byId.set(room.id, room);
    for (const project of projects) {
      const rooms = roomsByProject.get(project.id) ?? [];
      if (rooms.length === 0) continue;
      groups.push({ project, rooms });
      for (const room of rooms) byId.set(room.id, room);
    }
    let unreadTotal = 0;
    for (const n of unreadCounts.values()) unreadTotal += n;
    return { groups, byId, unreadCounts, unreadTotal, activeTotal, workingTotal };
  }, [projects, roomsByProject, serverRooms, unreadCounts, activeTotal, workingTotal]);
}
