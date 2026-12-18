/**
 * Shared leaf pieces for rendering a project's job list.
 *
 * These were originally defined locally inside the legacy left sidebar. They
 * were extracted here so it and the standalone `JobsSidebar` (the Jobs-tab left
 * pane) shared a SINGLE definition; the legacy sidebar is gone and `JobsSidebar`
 * is the remaining consumer. Behavior is unchanged from the original copies.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { useTodo, useTodoStatus, useProjectStore } from '@runhq/ui';
import type { Modality, AgentStatus, JobStatus, TodoStatus, TodoStatusBase } from '@runhq/server-protocol';
import { isDeployedStatus, todoStatusLabel, deployedEnvId, DEFAULT_DEPLOY_ENV_COLOR } from '@runhq/server-protocol';
import {
  Globe,
  MessageSquare,
  FolderOpen,
  Activity,
  HelpCircle,
  CheckCircle,
  CheckCircle2,
  Clock,
  Moon,
  Circle,
  CircleDot,
  ClipboardList,
  Eye,
  GitMerge,
  Rocket,
  Ban,
  type LucideIcon,
} from 'lucide-react';
import { TerminalToolIcon } from '../icons/TerminalToolIcon';
import { queuedDetail } from '../queuedWait';
// Imported for this module's own use AND re-exported, so existing `jobListParts`
// consumers keep importing it from here unchanged. (`export … from` alone is a
// re-export with no local binding — the JSX below needs the import.)
import { InstantTooltip } from '../InstantTooltip';
export { InstantTooltip };


/**
 * Tooltip body for a job status: a status chip leads (the shape of
 * users/crmControls → StatusChip, so a status reads the same everywhere),
 * then the detail (statusSummary if present, falling back to the i18n
 * default).
 *
 * `min-w-0` on the detail is what keeps the detail INSIDE the bubble, and it
 * is not decorative. The detail is a flex item, and a flex item's default
 * `min-width: auto` floors its width at its MIN-CONTENT width — the width of
 * its longest unbreakable run of characters. `overflow-wrap: break-word` (the
 * bubble's `break-words`, inherited from {@link InstantTooltip}) deliberately
 * does NOT reduce min-content width, so it cannot rescue this: the item is
 * simply laid out wider than the bubble's `max-w-[20rem]` and paints outside
 * it, and the break-word rule never fires because, as far as layout is
 * concerned, nothing overflowed its line.
 *
 * Details are usually prose, where the spaces make min-content small and none
 * of this shows. The detail that reported it was a raw audit error — a JSON
 * blob whose only break opportunities are the hyphens inside UUIDs — which
 * measured 605px wide in a 320px bubble. With `min-w-0` the item may shrink
 * below min-content, the long run then genuinely overflows its line, and
 * `break-word` breaks it.
 *
 * Deliberately NOT `break-all`: that also fixes the width (it is one of the
 * rules that DOES shrink min-content) but it applies to every detail, and it
 * would chop ordinary words like "Merged" mid-letter. The rule wanted here is
 * "break only what cannot fit", which is exactly `break-word` + `min-w-0`.
 */
export const jobStatusTooltip = (label: string, badgeClass: string, detail: string): React.ReactNode => (
  <span className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
    <span data-status-pill className={`shrink-0 rounded-md px-1.5 py-[3px] text-[11px] font-semibold leading-none ${badgeClass}`}>
      {label}
    </span>
    <span className="min-w-0">{detail}</span>
  </span>
);

export const JOB_STATUS_BADGE: Record<'working' | 'running' | 'queued' | 'needs_help' | 'completed' | 'idle', { label: string; class: string }> = {
  working:    { label: 'Working',    class: 'bg-sky-900/60 text-sky-200' },
  running:    { label: 'Running',    class: 'bg-blue-900/50 text-blue-200' },
  queued:     { label: 'Queued',     class: 'bg-amber-900/50 text-amber-300' },
  needs_help: { label: 'Needs help', class: 'bg-amber-900/50 text-amber-300' },
  completed:  { label: 'Completed',  class: 'bg-emerald-900/50 text-emerald-300' },
  idle:       { label: 'Idle',       class: 'bg-slate-700/70 text-slate-300' },
};

/** Status indicator icon for a job in the sidebar */
export const JobStatusIcon: React.FC<{
  status: AgentStatus | JobStatus;
  statusSummary?: string | null;
  activeModality?: Modality | null;
  className?: string;
}> = ({ status, statusSummary, activeModality, className = 'w-2.5 h-2.5' }) => {
  const { t } = useTranslation('sidebar');
  switch (status) {
    case 'working': {
      const badge = JOB_STATUS_BADGE.working;
      const detail = statusSummary || (activeModality ? `${t('statusWorkingWith')} ${activeModality}` : t('statusWorking'));
      const tooltip = jobStatusTooltip(badge.label, badge.class, detail);
      switch (activeModality) {
        case 'browser':
          return <InstantTooltip label={tooltip}><Globe className={`${className} text-blue-400 animate-pulse`} /></InstantTooltip>;
        case 'terminal':
        case 'ssh':
          return <InstantTooltip label={tooltip}><TerminalToolIcon className={`${className} text-sky-400 animate-pulse`} /></InstantTooltip>;
        case 'chat':
          return <InstantTooltip label={tooltip}><MessageSquare className={`${className} text-purple-400 animate-pulse`} /></InstantTooltip>;
        case 'files':
          return <InstantTooltip label={tooltip}><FolderOpen className={`${className} text-yellow-400 animate-pulse`} /></InstantTooltip>;
        default:
          // No modality yet — show a pulsing dot instead of a spinner
          return <InstantTooltip label={tooltip}><span className={`${className} inline-block rounded-full bg-sky-400 animate-pulse`} /></InstantTooltip>;
      }
    }
    case 'running': {
      const badge = JOB_STATUS_BADGE.running;
      return (
        <InstantTooltip label={jobStatusTooltip(badge.label, badge.class, statusSummary || t('processRunning'))}>
          <Activity className={`${className} text-blue-400`} />
        </InstantTooltip>
      );
    }
    case 'needs_help': {
      const badge = JOB_STATUS_BADGE.needs_help;
      return (
        <InstantTooltip label={jobStatusTooltip(badge.label, badge.class, statusSummary || t('needsAttention'))}>
          <HelpCircle className={`${className} text-amber-400`} />
        </InstantTooltip>
      );
    }
    case 'completed': {
      const badge = JOB_STATUS_BADGE.completed;
      return (
        <InstantTooltip label={jobStatusTooltip(badge.label, badge.class, statusSummary || t('statusCompleted'))}>
          <CheckCircle className={`${className} text-green-400`} />
        </InstantTooltip>
      );
    }
    case 'queued': {
      const badge = JOB_STATUS_BADGE.queued;
      // The glyph is no longer the only thing saying "queued" — the row also
      // carries a {@link JobQueuedBadge} label — so the hover is free to be the
      // full explanation. The reason itself is the server's
      // (`JobAdmissionController.waitingSummary`); `statusQueued` covers a server
      // too old to send one.
      return (
        <InstantTooltip label={jobStatusTooltip(badge.label, badge.class, queuedDetail(statusSummary || t('statusQueued'), null))}>
          <Clock className={`${className} text-amber-400`} />
        </InstantTooltip>
      );
    }
    case 'idle':
    default: {
      const badge = JOB_STATUS_BADGE.idle;
      return (
        <InstantTooltip label={jobStatusTooltip(badge.label, badge.class, '')}>
          <Moon className={`${className} text-slate-500`} />
        </InstantTooltip>
      );
    }
  }
};

/**
 * Lifecycle stage of a job's linked ticket, keyed by `TodoStatus`. The label is
 * a deliberately short, human noun phrase (kept in English alongside the
 * hardcoded `JOB_STATUS_BADGE` labels above) and the icon mirrors the visual
 * vocabulary of `JobStatusIcon` so the two indicators on a row read as one
 * family. `badgeClass` reuses the notification-pill palette for the tooltip.
 */
type LifecycleMeta = { label: string; badgeClass: string; Icon: LucideIcon; colorClass: string };

/** Stable empty array so the useProjectStore selector doesn't churn. */
const EMPTY_ENVIRONMENTS: { id: string; name: string; color?: string }[] = [];

/**
 * Resolve the per-environment color for a deploy status, falling back to the
 * neutral default when the status is legacy bare `deployed`, the env has no
 * color, or the env id is unknown. Shared by every place that tints the rocket.
 */
export function deployStatusColor(
  status: string,
  environments: { id: string; color?: string }[],
): string {
  const envId = deployedEnvId(status);
  const env = envId ? environments.find((e) => e.id === envId) : null;
  return env?.color || DEFAULT_DEPLOY_ENV_COLOR;
}

export const TODO_LIFECYCLE: Record<TodoStatusBase, LifecycleMeta> = {
  pending:      { label: 'To do',       badgeClass: 'bg-slate-700/70 text-slate-300',  Icon: Circle,        colorClass: 'text-slate-500' },
  planned:      { label: 'Planned',     badgeClass: 'bg-slate-700/70 text-slate-300',  Icon: ClipboardList, colorClass: 'text-slate-400' },
  in_progress:  { label: 'In progress', badgeClass: 'bg-sky-900/60 text-sky-200',         Icon: CircleDot,     colorClass: 'text-sky-400' },
  done:         { label: 'Done',        badgeClass: 'bg-emerald-900/50 text-emerald-300', Icon: CheckCircle2, colorClass: 'text-emerald-400' },
  reviewed:     { label: 'Reviewed',    badgeClass: 'bg-purple-900/50 text-purple-300', Icon: Eye,           colorClass: 'text-purple-400' },
  merged:       { label: 'Merged',      badgeClass: 'bg-violet-900/50 text-violet-300', Icon: GitMerge,      colorClass: 'text-violet-400' },
  cancelled:    { label: 'Cancelled',   badgeClass: 'bg-slate-700/70 text-slate-400',   Icon: Ban,           colorClass: 'text-slate-600' },
};

/** Visual for any deploy status (`deployed:<env>` / legacy bare `deployed`); the
 *  env name is resolved into the label at render time. */
const DEPLOYED_LIFECYCLE: Omit<LifecycleMeta, 'label'> = {
  badgeClass: 'bg-cyan-900/50 text-cyan-300', Icon: Rocket, colorClass: 'text-cyan-400',
};

/**
 * What a job's linked ticket contributes to the row's trailing indicator: the
 * stage the ticket sits at — To do → In progress → Done → Reviewed → Merged →
 * Deployed — as a glyph plus the words for its tooltip. Null for a job with no
 * linked ticket (the live-status icon on the LEFT of the row still conveys
 * runtime state for those).
 *
 * A hook rather than a component because the row draws ONE glyph for the most
 * advanced fact it knows, and this is only one of the candidates: `JobRowBadges`
 * weighs it against the branch's PR verdict and decides which one is drawn and
 * which ones read in the tooltip. A component that rendered itself could not be
 * outranked.
 */
export interface JobLifecycleVisual {
  status: TodoStatus;
  /** Any `deployed:<env>` / legacy bare `deployed` status — the stage after merged. */
  deployed: boolean;
  label: string;
  badgeClass: string;
  Icon: LucideIcon;
  /** Tailwind colour class; null when `color` carries the tint instead. */
  colorClass: string | null;
  /**
   * An environment's configured colour, for deploy statuses only: the rocket
   * is tinted per environment, and the neutral default keeps legacy/uncolored
   * envs looking exactly as before.
   */
  color: string | null;
}

/**
 * The stage is read with {@link useTodoStatus}, which answers for every ticket
 * the viewer can see — including the settled ones the lean hydration left as
 * index entries. Reading it off the loaded ROW instead is what made a deployed
 * ticket keep reporting the merge that preceded it: the row was never loaded,
 * the lifecycle came back null, and the caller fell through to the pull
 * request's verdict, which a deploy does not change.
 *
 * `projectId` supplies the deploy palette (environment names and colours) for
 * the same reason: an index entry carries no project, and the caller — a row or
 * a header already scoped to one project — knows it. It is only a fallback; a
 * loaded row's own `projectId` still wins, so a ticket rendered outside its
 * project is labelled by its own environments.
 */
export function useJobLifecycle(todoId: string | null, projectId?: string | null): JobLifecycleVisual | null {
  const todo = useTodo(todoId || '');
  const status = useTodoStatus(todoId || '');
  const environments = useProjectStore((s) => {
    const id = todo?.projectId ?? projectId;
    return (id ? s.projects.get(id)?.deployConfig?.environments : undefined) ?? EMPTY_ENVIRONMENTS;
  });
  if (!todoId || !status) return null;
  if (isDeployedStatus(status)) {
    return {
      status,
      deployed: true,
      label: todoStatusLabel(status, environments),
      badgeClass: DEPLOYED_LIFECYCLE.badgeClass,
      Icon: DEPLOYED_LIFECYCLE.Icon,
      colorClass: null,
      color: deployStatusColor(status, environments),
    };
  }
  const meta = TODO_LIFECYCLE[status as TodoStatusBase];
  if (!meta) return null;
  return { status, deployed: false, ...meta, color: null };
}
