import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { X } from 'lucide-react';
import type { NotificationWire } from '@runhq/server-protocol';
import { useNotificationsStore } from '@runhq/ui';
import { openNotificationTarget } from './openNotificationTarget';
import { StatusChip, type ChipTone } from '../users/crmControls';
import { timeAgo } from './timeAgo';

interface Props {
  n: NotificationWire;
  onClose?: () => void;
}

/**
 * One row in the bell dropdown or the /notifications page.
 * Click navigates to the linked job and marks read; archive (×) removes it.
 */
export const NotificationRow: React.FC<Props> = ({ n, onClose }) => {
  const navigate = useNavigate();
  const markRead = useNotificationsStore(s => s.markRead);
  const archive = useNotificationsStore(s => s.archive);

  // Keep relative time fresh while the bell is open. 60s is the smallest
  // meaningful tick for our format ("5m ago" → "6m ago").
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Older servers only ever send the first two; anything unknown from a NEWER
  // server falls back to the completed style rather than crashing the bell.
  const statusLabel =
    n.event_type === 'need_help' ? 'Ready for review'
    : n.event_type === 'preview_freed' ? 'Preview free'
    : n.event_type === 'preview_taken' ? 'Preview taken'
    : n.event_type === 'preview_waiting' ? 'Waiting on you'
    : n.event_type === 'chat_mention' ? 'Mentioned you'
    : n.event_type === 'deploy_succeeded' ? 'Deployed'
    : n.event_type === 'deploy_failed' ? 'Deploy failed'
    : n.event_type === 'marketing_post_scheduled' ? 'Post scheduled'
    : n.event_type === 'support_agent_down' ? 'Agent down'
    : n.event_type === 'widget_ticket' ? 'New ticket'
    : n.event_type === 'browser_needs_you' || n.event_type === 'job_needs_you' ? 'Needs you'
    : 'Completed';
  const statusTone: ChipTone =
    // A failed deploy and a support agent that stopped answering are the
    // events here that report something BROKEN, so they get the red chip —
    // amber already means "your turn to act".
    n.event_type === 'deploy_failed' || n.event_type === 'support_agent_down'
      ? 'bad'
      : n.event_type === 'need_help' || n.event_type === 'browser_needs_you' || n.event_type === 'job_needs_you' || n.event_type === 'preview_taken' || n.event_type === 'preview_waiting'
        ? 'warn'
        // The informational bucket: something happened that you may want to
        // look at, but nothing is broken and nothing finished. An autoposted
        // marketing post belongs here — green "Completed" would claim the post
        // is done when it is still awaiting review.
        : n.event_type === 'preview_freed' || n.event_type === 'chat_mention' || n.event_type === 'marketing_post_scheduled' || n.event_type === 'widget_ticket'
          ? 'info'
          : 'good';

  const handleClick = async () => {
    if (!n.read_at) await markRead(n.id);
    onClose?.();
    openNotificationTarget(n, navigate);
  };

  const handleArchive: React.MouseEventHandler<HTMLButtonElement> = (e) => {
    e.stopPropagation();
    void archive(n.id);
  };

  return (
    <div
      onClick={handleClick}
      className={`group relative flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors hover:bg-slate-700/40 ${!n.read_at ? 'bg-slate-700/20' : ''}`}
    >
      {!n.read_at && <span className="absolute left-1.5 top-[1.15rem] h-1.5 w-1.5 rounded-full bg-blue-300" aria-label="Unread" />}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-100">{n.task_title}</span>
          <StatusChip tone={statusTone}>{statusLabel}</StatusChip>
        </div>
        <div className="mt-1 flex items-center gap-1.5 text-xs text-slate-400">
          <span className="min-w-0 truncate">
            {n.server_name}{n.project_name ? ` · ${n.project_name}` : ''}
          </span>
          <span aria-hidden>·</span>
          <span className="shrink-0 tabular-nums" title={new Date(n.created_at).toLocaleString()}>
            {timeAgo(n.created_at, now)}
          </span>
        </div>
      </div>
      <button
        type="button"
        onClick={handleArchive}
        className="-my-0.5 shrink-0 rounded-md p-1 text-slate-400 opacity-0 transition-opacity hover:bg-slate-700/60 hover:text-slate-100 focus:opacity-100 group-hover:opacity-100"
        aria-label="Archive notification"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};
