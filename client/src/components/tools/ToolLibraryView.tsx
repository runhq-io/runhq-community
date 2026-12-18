/**
 * The TOOL LIBRARY — the page behind the "+" at the end of the tool strip.
 *
 * One flat list of every offered tool, in catalog order, each row a name, a
 * one-line description and a switch. No tabs, shelves or search: the catalog
 * is a dozen tools and fits on a screen, and every extra control was one more
 * thing to read before you could flip a switch. The order is stable on
 * purpose — toggling a tool never moves its row out from under the pointer.
 *
 * Presentational: what is enabled and the counts come in;
 * every change is a callback.
 */
import { useEffect, useMemo, useRef } from 'react';
import {
  OFFERED_TOOL_IDS,
  TOOLS,
  type ProjectToolCounts,
  type ToolId,
  type ToolRequirement,
} from '@runhq/ui';
import { TOOL_ICONS } from '../../tools/icons';
import { ToolActivityCount, ToolWaitingBadge } from '../shell/ToolCounts';
import { isBrowserHandledClick } from '../../lib/browserHandledClick';

export interface ToolLibraryViewProps {
  /** The tools with a tab in this project's strip, in the user's order. */
  enabled: readonly ToolId[];
  /** Per tool, its two numbers — the same map the strip and the pane read. */
  counts?: ProjectToolCounts;
  /** A tool's canonical URL, so a row is a real link; omitted when there is none to build. */
  hrefFor?: (tool: ToolId) => string;
  onOpen: (tool: ToolId) => void;
  /** Give a tool a tab / take it away. */
  onEnable: (tool: ToolId) => void;
  onDisable: (tool: ToolId) => void;
  /** Open the settings section a requirement names (its "Needs …" link). */
  onOpenRequirement: (requirement: ToolRequirement) => void;
  /**
   * Whether THIS project already has what a requirement names. Only a
   * `missing` or `unchecked` requirement is drawn: a met one is not a need,
   * and one still being read is not claimed missing before the answer is in.
   * Omitted: every requirement is `unchecked` (drawn).
   */
  requirementState?: (requirement: ToolRequirement) => ToolRequirementState;
  /**
   * Scroll to and outline one tool's row on arrival — what a deep link
   * (`…/tools?tool=revenue`, the chat agent's own) points at.
   */
  focusTool?: ToolId | null;
}

/**
 * A requirement as it stands for one project: `met` (it is set up), `missing`,
 * `checking` (the read is in flight) or `unchecked` (no live check for it).
 */
export type ToolRequirementState = 'met' | 'missing' | 'checking' | 'unchecked';

const UNCHECKED = (): ToolRequirementState => 'unchecked';

export function ToolLibraryView({
  enabled, counts, hrefFor,
  onOpen, onEnable, onDisable, onOpenRequirement, requirementState = UNCHECKED, focusTool,
}: ToolLibraryViewProps) {
  const enabledSet = useMemo(() => new Set(enabled), [enabled]);

  return (
    <div className="h-full overflow-y-auto">
      <div className="max-w-2xl mx-auto px-4 sm:px-6 py-6">
        <h1 className="text-lg font-semibold text-slate-100 mb-4">Tool library</h1>
        <ul className="divide-y divide-slate-800 rounded-lg border border-slate-800">
          {OFFERED_TOOL_IDS.map((id) => (
            <ToolRow
              key={id}
              id={id}
              enabled={enabledSet.has(id)}
              // The strip is never empty, so the last tool's switch is locked
              // on — the same rule the store itself enforces.
              lockedOn={enabledSet.has(id) && enabled.length <= 1}
              counts={counts}
              href={hrefFor?.(id)}
              focused={focusTool === id}
              onOpen={onOpen}
              onEnable={onEnable}
              onDisable={onDisable}
              onOpenRequirement={onOpenRequirement}
              requirementState={requirementState}
            />
          ))}
        </ul>
      </div>
    </div>
  );
}

interface ToolRowProps {
  id: ToolId;
  enabled: boolean;
  /** The last enabled tool: the strip is never empty, so it cannot be removed. */
  lockedOn: boolean;
  counts?: ProjectToolCounts;
  href?: string;
  focused: boolean;
  onOpen: (tool: ToolId) => void;
  onEnable: (tool: ToolId) => void;
  onDisable: (tool: ToolId) => void;
  onOpenRequirement: (requirement: ToolRequirement) => void;
  requirementState: (requirement: ToolRequirement) => ToolRequirementState;
}

/**
 * One tool: the row itself OPENS it (so you can look before you add it), and
 * the switch sits outside that link. What a tool needs is
 * shown only while it is off, and only what this project does not already
 * have: once it is on, the tool's own page says what is missing.
 */
function ToolRow({
  id, enabled, lockedOn, counts, href, focused,
  onOpen, onEnable, onDisable, onOpenRequirement, requirementState,
}: ToolRowProps) {
  const tool = TOOLS[id];
  const Icon = TOOL_ICONS[id];
  const toolCount = counts?.[id];
  const ref = useRef<HTMLLIElement>(null);

  // A deep link lands on a row: bring it into view once, when it arrives.
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [focused]);

  const body = (
    <>
      <Icon className="w-4 h-4 shrink-0 text-slate-400" aria-hidden />
      <span className="min-w-0">
        <span className="flex items-center gap-2 min-w-0">
          {/* The count is part of the name, at the name's size — see
              `ToolActivityCount`, which sets no size of its own. */}
          <span className={`text-sm font-medium truncate ${enabled ? 'text-slate-100' : 'text-slate-300'}`}>
            {tool.label}
            <ToolActivityCount tool={id} count={toolCount?.active ?? 0} testId={`tool-card-activity-${id}`} />
          </span>
          {tool.status === 'beta' && (
            <span className="shrink-0 px-1.5 py-px rounded text-[10px] font-semibold uppercase tracking-wide bg-slate-700 text-slate-300">
              Beta
            </span>
          )}
          <ToolWaitingBadge tool={id} count={toolCount?.waiting ?? 0} compact testId={`tool-card-waiting-${id}`} />
        </span>
        <span className="block text-xs text-slate-500 truncate">{tool.description}</span>
      </span>
    </>
  );
  const bodyClass = 'flex flex-1 min-w-0 items-center gap-3 py-2.5 pl-3 text-left';

  return (
    <li
      ref={ref}
      data-testid={`tool-card-${id}`}
      data-enabled={enabled ? 'true' : 'false'}
      className={`flex items-center gap-2 pr-3 transition-colors hover:bg-slate-800/40 ${
        focused ? 'outline outline-1 outline-blue-500 -outline-offset-1' : ''
      }`}
    >
      {href ? (
        <a
          href={href}
          onClick={(e) => {
            if (isBrowserHandledClick(e)) return;
            e.preventDefault();
            onOpen(id);
          }}
          className={bodyClass}
          data-testid={`tool-open-${id}`}
        >
          {body}
        </a>
      ) : (
        <button type="button" onClick={() => onOpen(id)} className={bodyClass} data-testid={`tool-open-${id}`}>
          {body}
        </button>
      )}

      {!enabled && tool.requires?.filter((requirement) => {
        const state = requirementState(requirement);
        return state === 'missing' || state === 'unchecked';
      }).map((requirement) => (
        <button
          key={requirement.section}
          type="button"
          onClick={() => onOpenRequirement(requirement)}
          className="shrink-0 text-[11px] text-amber-300/80 hover:text-amber-200 transition-colors"
          data-testid={`tool-requires-${id}`}
        >
          Needs {requirement.what}
        </button>
      ))}

      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={`${tool.label} in the tool bar`}
        title={lockedOn ? 'One tool always keeps a tab' : undefined}
        disabled={lockedOn}
        onClick={() => (enabled ? onDisable(id) : onEnable(id))}
        data-testid={`tool-toggle-${id}`}
        className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-50 ${enabled ? 'bg-blue-300' : 'bg-slate-700'}`}
      >
        <span className={`block h-4 w-4 rounded-full transition-transform ${enabled ? 'translate-x-[18px] bg-slate-900' : 'translate-x-[2px] bg-slate-400'}`} />
      </button>
    </li>
  );
}
