/**
 * What the agent CHANGED, under its reply — one chip per action
 * (✓ Sent your message to the coder · ✗ Deploy failed).
 *
 * Reads are deliberately not here. A turn routinely runs a dozen of them to
 * work out an answer, and a row of "Listed 26 jobs · Listed 40 tasks · Read
 * task …" says nothing about the project while burying the one line that
 * matters — the thing that actually happened. How the agent worked is already
 * shown in full by the turn trace above the reply; this strip is only for
 * effects on the user's world.
 *
 * A failed read is the exception: it is the honest reason an answer is thin
 * ("Could not read the widget setup"), so it stays.
 *
 * A chip whose action names the thing it acted on (`AssistantAction.target`)
 * is a LINK to it: "Created task “Fix login”" is how you open that task, and
 * "Opened the job" is how you get back to a job you have since navigated away
 * from. Reading what happened and going there are the same gesture. A chip
 * whose target no longer resolves — or one from before targets were recorded
 * — is the same chip without the link.
 */
import { Check, X } from 'lucide-react';
import type { AssistantAction } from '@runhq/server-protocol';
import { isReportableAction } from '@runhq/ui';
import { DestinationLink, useSurfaceDestination } from '../surfaceLink';


const CHIP_CLASS = 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] border';

/** The action's own tooltip — its summary, plus the error when it failed. */
function chipTitle(a: AssistantAction): string {
  return a.ok ? a.summary : `${a.summary}${a.error ? ` — ${a.error}` : ''}`;
}

function ActionChip({ action }: { action: AssistantAction }) {
  // A failed action changed nothing to go to, so only a successful one links.
  const destination = useSurfaceDestination(action.ok ? action.target : undefined, chipTitle(action));
  const tone = action.ok
    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
    : 'border-red-500/30 bg-red-500/10 text-red-200';
  const body = (
    <>
      {action.ok ? <Check className="w-3 h-3" /> : <X className="w-3 h-3" />}
      <span className="truncate max-w-[14rem]">{action.summary}</span>
    </>
  );
  if (!destination) {
    return <li title={chipTitle(action)} className={`${CHIP_CLASS} ${tone}`}>{body}</li>;
  }
  // The chip BOX becomes the link, so the whole thing is the click target;
  // the `li` keeps only the list semantics and the tooltip.
  return (
    <li title={chipTitle(action)} className="contents">
      <DestinationLink
        destination={destination}
        data-action-chip-link
        className={`${CHIP_CLASS} ${tone} hover:brightness-125 cursor-pointer`}
      >
        {body}
      </DestinationLink>
    </li>
  );
}

export function AssistantActionChips({ actions }: { actions: AssistantAction[] }) {
  const shown = actions.filter(isReportableAction);
  if (shown.length === 0) return null;
  return (
    <ul className="mt-1.5 flex flex-wrap gap-1" aria-label="What the agent did">
      {shown.map((a, i) => <ActionChip key={`${a.tool}-${i}`} action={a} />)}
    </ul>
  );
}
