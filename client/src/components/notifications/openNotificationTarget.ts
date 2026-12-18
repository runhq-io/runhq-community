import type { NotificationWire } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { useChannelStore } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { useJobStore } from '@runhq/ui';
import { useAgentEntityStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';
import { useChatDockStore } from '@runhq/ui';
import { useTabStore } from '@runhq/ui';
import { buildChatRoomLink, buildTabPath } from '../../pages/serverPath';

/**
 * Navigate to the job/task/room a notification refers to.
 *
 * A `chat_mention` is about a ROOM: it opens the chat dock on the room over
 * the project the room belongs to (`buildChatRoomLink` — the room's share
 * link, which the routing layer resolves to the project's remembered tool +
 * the dock). Same server:
 * the dock is opened directly as well, so the room shows before any route
 * effect runs.
 *
 * A `deploy_succeeded`/`deploy_failed` is about a PROJECT: it has no task,
 * channel or job to land on, so it opens that project's Deploy tab — where the
 * run's log tail, test report and shipped tickets already live. Same server:
 * the tab is opened in the project's layout directly, so the tab strip is
 * settled before the routing effect reconciles the URL.
 *
 * A `marketing_post_scheduled` is about a PROJECT for the same reason — autopost
 * wrote the post itself, so there is no task, channel or job behind it — and
 * lands on that project's Marketing tab, where the queued post is reviewable.
 *
 * A `support_agent_down` is about a PROJECT too: it opens that project's CRM
 * on its Overview, where the agent's alert names the cause.
 *
 * Deep-link priority for the rest (most specific first):
 *  1. `job_id` → /server/:server_id/session/:job_id — the running job/session.
 *     This is what the user expects: clicking "needs help" should open THAT job.
 *  2. `channel_id` (+ `task_id`) → /server/:server_id/channel/:channel_id?todo=
 *     :task_id — the channel the task lives in, opened straight to the specific
 *     task. Fallback when the canonical task isn't currently bound to a session
 *     (e.g. an unassigned todo). The `?todo=` is what makes TodoView open THAT
 *     task rather than just landing on the Todo list.
 *  3. Otherwise → server home.
 *
 * Two transport cases:
 *  - Same server already connected: drive the selection stores directly. The
 *    URL is derived from store selection (ServerPage's store→URL sync effect),
 *    so a bare navigate() to a new sub-path would be bounced back to the
 *    currently-selected entity. Selecting the right entity in the store (and
 *    clearing the others, mirroring ServerPage's URL→store hydration) makes
 *    the sync effect write the right URL itself.
 *  - Cross-server (or no live connection): a plain navigate() switches servers;
 *    ServerPage connects and hydrates the selection from the URL path.
 */
export function openNotificationTarget(
  n: Pick<NotificationWire, 'server_id' | 'channel_id' | 'job_id'> & {
    task_id?: string | null;
    project_id?: string | null;
    event_type?: NotificationWire['event_type'];
  },
  navigate: (to: string) => void,
): void {
  const isSameServer = useConnectionStore.getState().serverId === n.server_id;

  if (n.event_type === 'chat_mention' && n.channel_id) {
    // The room's project: the notification's, else the channel store's
    // (the notification's project id is '' for a room outside any project).
    const projectId = n.project_id
      || (isSameServer ? useChannelStore.getState().getChannel(n.channel_id)?.projectId : null)
      || null;
    if (isSameServer) useChatDockStore.getState().showChannel(n.channel_id);
    navigate(buildChatRoomLink(n.server_id, projectId, n.channel_id));
    return;
  }

  if ((n.event_type === 'deploy_succeeded' || n.event_type === 'deploy_failed') && n.project_id) {
    if (isSameServer) {
      useAppStore.getState().setCurrentPage('home');
      useChannelStore.getState().selectChannel(null);
      useJobStore.getState().selectJob(null);
      useAgentEntityStore.getState().selectAgentEntity(null);
      useProjectStore.getState().selectProject(n.project_id);
      // Select the tool, exactly as useServerTabRouting does for a deep-linked
      // tab in the URL. Deliberately NOT showTab/pinTab: the Deploy tool may
      // not be in this project's strip, but a deep link renders the selection
      // regardless, and clicking a notification must not rewrite the strip the
      // user arranged.
      useTabStore.getState().selectTab(n.project_id, 'deploy');
    }
    navigate(buildTabPath(n.server_id, n.project_id, 'deploy'));
    return;
  }

  if (n.event_type === 'marketing_post_scheduled' && n.project_id) {
    if (isSameServer) {
      useAppStore.getState().setCurrentPage('home');
      useChannelStore.getState().selectChannel(null);
      useJobStore.getState().selectJob(null);
      useAgentEntityStore.getState().selectAgentEntity(null);
      useProjectStore.getState().selectProject(n.project_id);
      // Same contract as the deploy branch: select the tool without touching
      // the strip, so a notification never rewrites the user's tab layout.
      useTabStore.getState().selectTab(n.project_id, 'marketing');
    }
    navigate(buildTabPath(n.server_id, n.project_id, 'marketing'));
    return;
  }

  if (n.event_type === 'support_agent_down' && n.project_id) {
    if (isSameServer) {
      useAppStore.getState().setCurrentPage('home');
      useChannelStore.getState().selectChannel(null);
      useJobStore.getState().selectJob(null);
      useAgentEntityStore.getState().selectAgentEntity(null);
      useProjectStore.getState().selectProject(n.project_id);
      // The CRM opens on its Overview, where the agent's alert says why.
      useTabStore.getState().setToolPlace(n.project_id, 'users', 'overview');
      useTabStore.getState().selectTab(n.project_id, 'users');
    }
    navigate(buildTabPath(n.server_id, n.project_id, 'users'));
    return;
  }

  if (n.job_id) {
    if (isSameServer) {
      useAppStore.getState().setCurrentPage('home');
      useProjectStore.getState().selectProject(null);
      useChannelStore.getState().selectChannel(null);
      useAgentEntityStore.getState().selectAgentEntity(null);
      useJobStore.getState().selectJob(n.job_id);
    }
    // A preview_waiting ping is about the QUEUE: land on the job with the
    // waiting-list modal already open, so the occupant sees who asked.
    const waitingSuffix = n.event_type === 'preview_waiting' ? '?waiting=1' : '';
    navigate(`/server/${n.server_id}/session/${n.job_id}${waitingSuffix}`);
    return;
  }

  if (n.channel_id) {
    if (isSameServer) {
      useAppStore.getState().setCurrentPage('home');
      useProjectStore.getState().selectProject(null);
      useJobStore.getState().selectJob(null);
      useAgentEntityStore.getState().selectAgentEntity(null);
      useChannelStore.getState().selectChannel(n.channel_id);
    }
    const todoQuery = n.task_id ? `?todo=${encodeURIComponent(n.task_id)}` : '';
    navigate(`/server/${n.server_id}/channel/${n.channel_id}${todoQuery}`);
    return;
  }

  navigate(`/server/${n.server_id}`);
}
