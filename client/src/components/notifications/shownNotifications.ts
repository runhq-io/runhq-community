import type { NotificationWire } from '@runhq/server-protocol';

/** What one surface of a server has on screen. */
export interface ShownPlace {
  projectId?: string | null;
  tool?: string | null;
  jobId?: string | null;
  dockChannelId?: string | null;
}

/**
 * Whether this place shows what the notification is about: the same place
 * `openNotificationTarget` opens for it, so opening the thing yourself reads
 * it just as clicking the notification does.
 */
export function isNotificationShown(n: NotificationWire, place: ShownPlace): boolean {
  const projectTool = (tool: string) => !!n.project_id && n.project_id === place.projectId && place.tool === tool;
  switch (n.event_type) {
    case 'chat_mention':
      if (n.channel_id) return n.channel_id === place.dockChannelId;
      break;
    case 'deploy_succeeded':
    case 'deploy_failed':
      if (n.project_id) return projectTool('deploy');
      break;
    case 'marketing_post_scheduled':
      if (n.project_id) return projectTool('marketing');
      break;
    case 'support_agent_down':
      if (n.project_id) return projectTool('users');
      break;
  }
  return !!n.job_id && n.job_id === place.jobId && place.tool === 'jobs';
}
