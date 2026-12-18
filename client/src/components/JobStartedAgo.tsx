import React from 'react';
import { formatRelativeTime } from '../utils/relativeTime';
import { useMinuteTick } from '../hooks/useMinuteTick';

/**
 * "Started by Ada 5m ago" — who began a job and how long ago, next to its
 * status in the header. `startedBy` is the display name already resolved by
 * the caller ("you" for the viewer); null when the job was started by the
 * system or predates the record, and the label falls back to "Started 5m ago".
 *
 * Owns its own clock so the label stays truthful while the header sits idle,
 * and is a leaf so that minute tick repaints only this span. Hover reveals the
 * absolute timestamp.
 */
export const JobStartedAgo: React.FC<{ createdAt: number; startedBy?: string | null; className?: string }> = ({
  createdAt,
  startedBy,
  className,
}) => {
  const now = useMinuteTick();
  const when = new Date(createdAt).toLocaleString();

  return (
    <span className={className} title={startedBy ? `Started by ${startedBy}, ${when}` : `Job started ${when}`}>
      Started {startedBy && <>by <span className="text-slate-300">{startedBy}</span> </>}
      {formatRelativeTime(createdAt, now)}
    </span>
  );
};

export default JobStartedAgo;
