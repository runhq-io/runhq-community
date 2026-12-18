/**
 * How the Tickets tool SAYS what `@runhq/ui`'s ticket rules decide: the words,
 * colours and icons for a ticket's stage, its agent, and each group heading.
 * One place, so a row's chip, its group heading and the filter menu never
 * disagree on what "In review" is called or what colour it is.
 */
import React from 'react';
import {
  Bot, CircleDashed, Play, CircleDot, CircleSlash, Eye, GitMerge, Globe, Hand, Loader2, PauseCircle, Rocket, CheckCircle2, User,
} from 'lucide-react';
import { DEFAULT_DEPLOY_ENV_COLOR, type TicketCategory } from '@runhq/server-protocol';
import {
  creatorAppUserId, creatorMemberId,
  type TicketAgent, type TicketGroupBy, type TicketStage, type TicketStageInfo, type TicketView,
} from '@runhq/ui';

export type DeployEnvLite = { id: string; name: string; color?: string };

export const VIEW_LABEL: Record<TicketView, string> = {
  open: 'Open',
  closed: 'Closed',
  archived: 'Archived',
};

export const GROUP_BY_LABEL: Record<TicketGroupBy, string> = {
  stage: 'Stage',
  agent: 'Agent',
  creator: 'Created by',
  channel: 'Channel',
  none: 'None',
};

/** A widget ticket's category, as the cloud classified it when it was filed. */
export const CATEGORY_LABEL: Record<TicketCategory, string> = {
  bugfix: 'Bugfix',
  feature: 'Feature',
  improvement: 'Improvement',
  other: 'Other',
};

// ── Stage ───────────────────────────────────────────────────────────────────

const STAGE_LABEL: Record<Exclude<TicketStage, 'deployed'>, string> = {
  waiting: 'Waiting for an agent',
  working: 'Agent working',
  stalled: 'Agent stopped',
  review: 'In review',
  done: 'Done',
  merged: 'Merged, not deployed',
  cancelled: 'Cancelled',
};

/** Short form for a row's chip, where the group heading's longer phrase does not fit. */
const STAGE_CHIP: Record<Exclude<TicketStage, 'deployed'>, string> = {
  waiting: 'Waiting',
  working: 'Working',
  stalled: 'Stopped',
  review: 'In review',
  done: 'Done',
  merged: 'Merged',
  cancelled: 'Cancelled',
};

const STAGE_COLOR: Record<Exclude<TicketStage, 'deployed'>, string> = {
  waiting: 'text-slate-400',
  working: 'text-sky-300',
  stalled: 'text-amber-300',
  review: 'text-violet-300',
  done: 'text-emerald-300',
  merged: 'text-indigo-300',
  cancelled: 'text-slate-500',
};

function envOf(info: TicketStageInfo, environments: readonly DeployEnvLite[]): DeployEnvLite | undefined {
  return info.envId ? environments.find((e) => e.id === info.envId) : undefined;
}

/** "Live on staging" for a deployed ticket, else the stage's own heading. */
export function stageLabel(info: TicketStageInfo, environments: readonly DeployEnvLite[]): string {
  if (info.stage !== 'deployed') return STAGE_LABEL[info.stage];
  const env = envOf(info, environments);
  return env ? `Live on ${env.name}` : 'Deployed';
}

export function stageChipLabel(info: TicketStageInfo, environments: readonly DeployEnvLite[]): string {
  if (info.stage !== 'deployed') return STAGE_CHIP[info.stage];
  const env = envOf(info, environments);
  return env ? `On ${env.name}` : 'Deployed';
}

export const StageIcon: React.FC<{ info: TicketStageInfo; environments: readonly DeployEnvLite[]; className?: string }> = ({
  info, environments, className = 'h-3.5 w-3.5',
}) => {
  if (info.stage === 'deployed') {
    const color = envOf(info, environments)?.color || DEFAULT_DEPLOY_ENV_COLOR;
    return <Rocket className={`${className} shrink-0`} style={{ color }} aria-hidden />;
  }
  const cls = `${className} shrink-0 ${STAGE_COLOR[info.stage]}`;
  switch (info.stage) {
    case 'waiting': return <CircleDashed className={cls} aria-hidden />;
    case 'working': return <CircleDot className={cls} aria-hidden />;
    case 'stalled': return <PauseCircle className={cls} aria-hidden />;
    case 'review': return <Eye className={cls} aria-hidden />;
    case 'done': return <CheckCircle2 className={cls} aria-hidden />;
    case 'merged': return <GitMerge className={cls} aria-hidden />;
    case 'cancelled': return <CircleSlash className={cls} aria-hidden />;
  }
};

/** A row's stage, as a quiet chip: its icon and short name. */
export const StageChip: React.FC<{ info: TicketStageInfo; environments: readonly DeployEnvLite[] }> = ({ info, environments }) => (
  <span
    data-testid="ticket-stage"
    title={stageLabel(info, environments)}
    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium text-slate-300"
  >
    <StageIcon info={info} environments={environments} className="h-3 w-3" />
    {stageChipLabel(info, environments)}
  </span>
);

// ── Agent ───────────────────────────────────────────────────────────────────

export const AGENT_GROUP_LABEL: Record<TicketAgent, string> = {
  needs_you: 'Needs you',
  working: 'Agent working',
  idle: 'Agent idle',
  none: 'No agent',
};

const AGENT_PILL: Record<TicketAgent, { label: string; cls: string; icon: React.ReactNode }> = {
  working: {
    label: 'Working',
    cls: 'bg-sky-900/50 text-sky-200',
    icon: <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden />,
  },
  needs_you: {
    label: 'Needs you',
    cls: 'bg-amber-900/50 text-amber-200',
    icon: <Hand className="h-3 w-3" aria-hidden />,
  },
  idle: {
    label: 'Idle',
    cls: 'bg-slate-700/70 text-slate-300',
    icon: <Bot className="h-3 w-3" aria-hidden />,
  },
  none: {
    label: 'No agent',
    cls: 'text-slate-500 ring-1 ring-inset ring-slate-700',
    icon: null,
  },
};

/**
 * Whether an agent is on the ticket — the one thing the right edge of every row
 * answers. With an agent, it opens the job (`onClick`); without one, for someone
 * who may start it, it becomes "Start agent" under the pointer (`onStart`).
 */
export const AgentPill: React.FC<{ agent: TicketAgent; onClick?: () => void; onStart?: () => void }> = ({ agent, onClick, onStart }) => {
  const p = AGENT_PILL[agent];
  const cls = `inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-[11px] font-medium leading-none ${p.cls}`;
  if (agent === 'none' && onStart) {
    return (
      <button
        type="button"
        data-testid="ticket-agent"
        data-agent={agent}
        onClick={(e) => { e.stopPropagation(); onStart(); }}
        aria-label="Start agent"
        className={`group/pill ${cls} transition-colors hover:bg-blue-600 hover:text-white hover:ring-blue-600 focus-visible:bg-blue-600 focus-visible:text-white focus-visible:outline-none`}
      >
        <Play className="hidden h-3 w-3 group-hover/pill:inline" aria-hidden />
        <span className="group-hover/pill:hidden">{p.label}</span>
        <span className="hidden group-hover/pill:inline">Start agent</span>
      </button>
    );
  }
  if (onClick) {
    return (
      <button
        type="button"
        data-testid="ticket-agent"
        data-agent={agent}
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        className={`${cls} transition-[filter] hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-300`}
        title="Open the job"
      >
        {p.icon}{p.label}
      </button>
    );
  }
  return <span data-testid="ticket-agent" data-agent={agent} className={cls}>{p.icon}{p.label}</span>;
};

// ── Creator ─────────────────────────────────────────────────────────────────

export interface CreatorFacts {
  name: string;
  avatarUrl?: string | null;
}

/**
 * The heading / filter label for a creator key: "You", a colleague, a widget
 * reporter by the name they gave, "Public", "Automations". `nameOf` answers
 * for a person's key (`member:` or `app:`) — each id space looked up on its own.
 */
export function creatorLabel(key: string, viewerId: string | null | undefined, nameOf: (key: string) => string | undefined): string {
  if (key === 'public') return 'Public';
  if (key === 'automation') return 'Automations';
  if (key === 'unknown') return 'Unknown';
  if (creatorAppUserId(key)) return nameOf(key) || 'Widget user';
  const id = creatorMemberId(key);
  if (id && id === viewerId) return 'You';
  return (id && nameOf(key)) || 'Former member';
}

/** The glyph beside a creator who is not a member: the globe for anyone from the widget. */
export function creatorGlyphKind(key: string): 'public' | 'automation' | 'unknown' {
  if (key === 'public' || creatorAppUserId(key)) return 'public';
  return key === 'automation' ? 'automation' : 'unknown';
}

export const SourceGlyph: React.FC<{ kind: 'public' | 'automation' | 'unknown'; size?: 'xs' | 'sm' }> = ({ kind, size = 'xs' }) => {
  const box = size === 'xs' ? 'h-4 w-4' : 'h-5 w-5';
  const icon = size === 'xs' ? 'h-2.5 w-2.5' : 'h-3 w-3';
  const Icon = kind === 'public' ? Globe : kind === 'automation' ? Bot : User;
  return (
    <span className={`${box} inline-flex shrink-0 items-center justify-center rounded-full bg-slate-700 text-slate-300`} aria-hidden>
      <Icon className={icon} />
    </span>
  );
};
