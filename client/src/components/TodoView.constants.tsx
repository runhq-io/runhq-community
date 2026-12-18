import React from 'react';
import { Clock, ListTodo, PlayCircle, Eye, GitMerge, CheckCircle, Rocket, XCircle } from 'lucide-react';
import type { ChipTone } from './users/crmControls';
import { isDeployedStatus, makeDeployedStatus, todoStatusLabel, deployedEnvId, DEFAULT_DEPLOY_ENV_COLOR } from '@runhq/server-protocol';

export interface TodoStatusMeta {
  icon: React.ReactNode;
  color: string;
  label: string;
  /**
   * Inline hex color for the status icon, set only for deploy statuses so the
   * rocket takes the environment's configured color. Absent for base phases
   * (they use the Tailwind `color` class). Baked into `icon` too, but exposed
   * here for consumers that render their own icon.
   */
  iconColor?: string;
}

/** Visual style for each base lifecycle phase. Deploy statuses (`deployed:<env>`)
 *  are resolved dynamically by {@link todoStatusMeta}. */
export const STATUS_STYLES: Record<string, TodoStatusMeta> = {
  pending: { icon: <Clock className="w-3 h-3" />, color: 'text-slate-400', label: 'Pending' },
  planned: { icon: <ListTodo className="w-3 h-3" />, color: 'text-yellow-400', label: 'Planned' },
  in_progress: { icon: <PlayCircle className="w-3 h-3" />, color: 'text-blue-400', label: 'In Progress' },
  done: { icon: <CheckCircle className="w-3 h-3" />, color: 'text-green-400', label: 'Done' },
  reviewed: { icon: <Eye className="w-3 h-3" />, color: 'text-purple-400', label: 'Reviewed' },
  merged: { icon: <GitMerge className="w-3 h-3" />, color: 'text-violet-400', label: 'Merged' },
  // Legacy bare `deployed` (env unknown) — env-qualified statuses resolve below.
  deployed: { icon: <Rocket className="w-3 h-3" />, color: 'text-cyan-400', label: 'Deployed' },
  cancelled: { icon: <XCircle className="w-3 h-3" />, color: 'text-red-400', label: 'Cancelled' },
};

export type DeployEnvLite = { id: string; name: string; color?: string };

/**
 * Resolve icon/color/label for any status, including env-qualified deploy
 * statuses (`deployed:<envId>` → "Deployed → production"). Falls back to a
 * pending style for unknown values so the UI never crashes on a stray status.
 */
export function todoStatusMeta(status: string, environments: DeployEnvLite[] = []): TodoStatusMeta {
  if (isDeployedStatus(status)) {
    const envId = deployedEnvId(status);
    const env = envId ? environments.find((e) => e.id === envId) : null;
    const iconColor = env?.color || DEFAULT_DEPLOY_ENV_COLOR;
    return {
      icon: <Rocket className="w-3 h-3" style={{ color: iconColor }} />,
      color: 'text-cyan-400',
      label: todoStatusLabel(status, environments),
      iconColor,
    };
  }
  const base = STATUS_STYLES[status];
  if (base) return base;
  return { ...STATUS_STYLES.pending, label: todoStatusLabel(status, environments) };
}

export interface TodoStatusOption extends TodoStatusMeta {
  value: string;
}

/**
 * Shell classes for any status-picker menu (dropdown or context submenu).
 *
 * Status labels are user data — a deploy environment named "homepage - prod"
 * renders as "Deployed → homepage - prod" — so a fixed `w-40`/`min-w-[150px]`
 * shell wraps every deploy row onto two or three lines. Sizing to `w-max`
 * lets the menu take exactly the width of its widest row, with a viewport-
 * relative cap so a pathological environment name can't stretch it off-screen
 * (the row then ellipsizes, with the full label in its `title`).
 */
export const STATUS_MENU_CLASS =
  'w-max min-w-[10rem] max-w-[min(22rem,calc(100vw-1rem))] bg-slate-700 rounded-lg shadow-lg border border-slate-600 py-1';

/**
 * Contents of one status row: a never-shrinking icon and a never-wrapping label.
 * Callers own the `<button>` (they differ in text size and selected styling) and
 * must give it `w-full flex items-center gap-2`.
 *
 * `label` overrides the meta label for callers that translate the base phases.
 */
export const StatusOptionRow: React.FC<{ option: TodoStatusOption; label?: string }> = ({ option, label }) => {
  const text = label ?? option.label;
  return (
    <>
      <span className={`shrink-0 ${option.color}`}>{option.icon}</span>
      <span className="min-w-0 truncate" title={text}>{text}</span>
    </>
  );
};

/** Base phases in lifecycle order (excludes cancelled, which is appended last). */
const BASE_OPTION_ORDER = ['pending', 'planned', 'in_progress', 'done', 'reviewed', 'merged'] as const;

/**
 * Build the ordered status options for a status picker / kanban: base phases,
 * then one "Deployed → <env>" per configured environment, then cancelled.
 */
export function buildTodoStatusOptions(environments: DeployEnvLite[] = []): TodoStatusOption[] {
  const opts: TodoStatusOption[] = BASE_OPTION_ORDER.map((value) => ({ value, ...todoStatusMeta(value, environments) }));
  for (const env of environments) {
    const value = makeDeployedStatus(env.id);
    opts.push({ value, ...todoStatusMeta(value, environments) });
  }
  opts.push({ value: 'cancelled', ...todoStatusMeta('cancelled', environments) });
  return opts;
}

/**
 * A task's status as a chip's tone: not picked up yet is what
 * waits (warn), work under way is the accent, finished work is good.
 */
export function ticketStatusTone(status: string): ChipTone {
  if (status === 'pending') return 'warn';
  if (status === 'in_progress') return 'accent';
  if (status === 'done' || status === 'reviewed' || status === 'merged' || status.startsWith('deployed')) return 'good';
  return 'neutral';
}
