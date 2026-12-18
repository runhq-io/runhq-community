/**
 * How a job's status looks on a dashboard: one glyph, one colour, one word.
 *
 * The project Overview and the Server Dashboard kept byte-identical copies of
 * this map under two names (`JOB_STATUS` and `JOB_STATUS_PRESENTATION`). Now
 * that a job row can be drawn by a card either surface renders, there is one.
 */
import React from 'react';
import { CheckCircle, Clock, HelpCircle, Loader2, PauseCircle, PlayCircle } from 'lucide-react';
import type { JobStatus } from '@runhq/server-protocol';

export interface JobStatusGlyph {
  icon: React.ReactNode;
  color: string;
  label: string;
}

export const JOB_STATUS_GLYPH: Record<JobStatus, JobStatusGlyph> = {
  idle:       { icon: <Clock className="w-3.5 h-3.5" />,                color: 'text-slate-500', label: 'Idle' },
  // `queued` was missing from BOTH copies of this map: the status was added
  // to `JobStatus` after they were written, and the client's typecheck is not
  // a gate here, so nothing said so. A row for a queued job would have looked
  // this up and got `undefined`. One map, complete, is the point.
  queued:     { icon: <PauseCircle className="w-3.5 h-3.5" />,          color: 'text-amber-300', label: 'Queued' },
  working:    { icon: <Loader2 className="w-3.5 h-3.5 animate-spin" />, color: 'text-green-400', label: 'Working' },
  running:    { icon: <PlayCircle className="w-3.5 h-3.5" />,           color: 'text-green-400', label: 'Running' },
  needs_help: { icon: <HelpCircle className="w-3.5 h-3.5" />,           color: 'text-amber-400', label: 'Needs help' },
  closing:    { icon: <Loader2 className="w-3.5 h-3.5 animate-spin" />, color: 'text-slate-400', label: 'Closing' },
  completed:  { icon: <CheckCircle className="w-3.5 h-3.5" />,          color: 'text-slate-400', label: 'Completed' },
};
