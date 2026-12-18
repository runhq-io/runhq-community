/**
 * What a tool says about itself, wherever it is listed — the pane's project
 * rows, the top bar's tool strip and the tool library's cards:
 *
 *   "Jobs (3 working) ②"   ← the quiet parenthetical, then the count pill
 *
 * Two marks, deliberately different, because they are different kinds of
 * fact. `ToolActivityCount` is a parenthetical in the row's own dimmer text:
 * what is RUNNING, which the eye can skip. `ToolWaitingBadge` is the pill:
 * work that is finished and waiting on a person — the one notification
 * counter left in the shell, and the only place red is still spent.
 *
 * Their predecessor put that pill on four tools at once and summed it onto
 * a fifth row, which is the pile this replaced. Both components
 * read the wording from the tool catalog (`toolActivityCount`,
 * `toolWaitingTitle`), so a tool that declares no phrasing renders nothing
 * however it is called: one counter stays one counter without every surface
 * knowing which tool it is.
 */
import { Keyboard, Loader } from 'lucide-react';
import { toolActivityCount, toolWaitingTitle, type ToolId, type ToolRunState } from '@runhq/ui';
import { COUNT_PILL_TONE } from './shellStyles';

/**
 * Something of this tool's is running right now that has no number to it —
 * a deploy in flight. The same spinning `Loader` and sky the Deploy tab's own
 * "Running" badge uses, so the mark outside the tab reads as the one inside
 * it. A run stopped on a question in its terminal wears the Deploy tab's
 * amber "Waiting for input" keyboard instead: it is not working, it is
 * waiting for you. Nothing when there is no state.
 */
export function ToolRunningMark({ state, testId }: { state?: ToolRunState | null; testId?: string }) {
  if (!state) return null;
  return (
    <span
      data-testid={testId}
      data-waiting-for-input={state.waitingForInput ? 'true' : undefined}
      title={state.title}
      className={`shrink-0 flex items-center ${state.waitingForInput ? 'text-amber-300' : 'text-sky-300'}`}
    >
      {state.waitingForInput ? (
        <Keyboard className="w-3.5 h-3.5" aria-hidden />
      ) : (
        <Loader className="w-3 h-3 animate-spin motion-reduce:animate-none" aria-hidden />
      )}
      <span className="sr-only">{` (${state.title})`}</span>
    </span>
  );
}

/**
 * Sets NO font size of its own, deliberately: it is part of the name beside
 * it, so it must be that name's type, not a second opinion about it. Every
 * call site therefore places it INSIDE the element that carries the text
 * size — the pane row's 13px label span, the strip's `text-xs` tab, the
 * library card's `text-sm` line — and the only thing said here is the
 * colour.
 *
 * (It rendered a size bigger than its own row for exactly as long as it sat
 * OUTSIDE that span and inherited the container's default instead.)
 */
export function ToolActivityCount({
  tool,
  count,
  active,
  testId,
}: {
  tool: ToolId;
  count: number;
  /** On the selected row the text steps up with the row's own. */
  active?: boolean;
  testId?: string;
}) {
  const activity = toolActivityCount(tool, count);
  if (!activity) return null;
  return (
    <span data-testid={testId} title={activity.title} className={active ? 'text-slate-400' : 'text-slate-500'}>
      {' '}{activity.text}
    </span>
  );
}

/**
 * The count pill: how many of this tool's things are waiting on a person.
 *
 * Renders nothing at zero — a row with nothing waiting shows no pill, not a
 * "0" — and nothing at all for a tool that declares no waiting phrasing. It
 * looks the same on the selected row: selection is a quiet fill now, not a
 * solid accent the red would fight. The strip's tabs ask for `compact`: a
 * row-sized pill would be taller than its tab.
 */
export function ToolWaitingBadge({
  tool,
  count,
  compact = false,
  testId,
}: {
  tool: ToolId;
  count: number;
  compact?: boolean;
  testId?: string;
}) {
  const title = toolWaitingTitle(tool, count);
  if (!title) return null;
  const size = compact
    ? 'min-w-[1rem] h-4 px-1 text-[10px]'
    : 'min-w-[1.25rem] h-5 px-1.5 text-[11px]';
  return (
    <span
      data-testid={testId}
      title={title}
      aria-hidden
      className={`shrink-0 ${size} flex items-center justify-center rounded-full ${COUNT_PILL_TONE} font-semibold tabular-nums`}
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}
