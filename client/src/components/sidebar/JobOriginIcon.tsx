/**
 * JobOriginIcon — marks a SYSTEM job in a job list: one a tool started
 * (Evolve suggesting variations, Analytics connecting a source, Settings ›
 * SDK setting the app up) rather than one a person asked for. It is that
 * tool's own icon, so the row says which tool's work it is at a glance; the
 * tooltip names it. A person's own job (`origin` null) draws nothing.
 *
 * The job stays in its owner's group: who started it and which tool it
 * serves are separate questions, and moving tool work out of the person's
 * list would hide what they set going.
 */
import React from 'react';
import { TOOLS, type ToolId } from '@runhq/server-protocol';
import { TOOL_ICONS } from '../../tools/icons';
import { InstantTooltip } from '../InstantTooltip';

export const jobOriginLabel = (origin: ToolId): string => `Started from ${TOOLS[origin].label}`;

export const JobOriginIcon: React.FC<{ origin: ToolId | null | undefined }> = ({ origin }) => {
  if (!origin) return null;
  const Icon = TOOL_ICONS[origin];
  const label = jobOriginLabel(origin);
  return (
    <InstantTooltip label={label}>
      <Icon className="w-3.5 h-3.5 shrink-0 text-slate-400" aria-label={label} data-testid="job-origin-icon" data-origin={origin} />
    </InstantTooltip>
  );
};
