/**
 * Per-project figures and activity — moved to `@runhq/ui` (dashboard/projectStats)
 * so the app's Overview reads the ONE definition the web's does. Re-exported
 * here so the dashboard's import sites are unchanged.
 */
export {
  EMPTY_PROJECT_STATS,
  buildActivityFeed,
  channelToProjectMap,
  computeProjectStats,
  projectIdForChannel,
  projectIdForTodo,
  relativeTime,
  resolveChannelType,
  type ActivityEvent,
  type CountableTodo,
  type ProjectStats,
} from '@runhq/ui';
