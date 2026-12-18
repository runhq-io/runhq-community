/**
 * ChatDockButton — the chat launcher: a labelled button in the top
 * bar's right slot, immediately LEFT of the account badge, on every page.
 *
 * Chat is always available and never a tool of one page, so its control lives
 * in the shell's bar rather than in any view. It used to float as a round
 * glyph over the workspace's top-right corner, which put an unlabelled circle
 * on top of whatever the page drew there — the Jobs tool's "+ New" button,
 * among others — and left the control unnamed unless you hovered it. It is a
 * bar item now: named in words, in the row that already holds the account, and
 * over nothing.
 *
 * Two counts ride inside the pill rather than clipping out of its corner:
 *
 *  - ACTIVE chats — a turn running, or automations armed (the chat is
 *    monitoring something and will act on its own). Idle and finished chats
 *    are not counted. Its dot pulses while any of them is working right now,
 *    and holds still while they are only waiting. The workspace is the
 *    authority on both (`chatActivityStore`), so the count is the turn lock
 *    and the armed rows themselves, not a guess from what this tab watched.
 *  - UNREAD messages across every chat the viewer can see (the room shown in
 *    the open panel counts as read — see `useChatUnreadCounts`).
 * `aria-pressed` reflects the panel, so the state is announced, not merely
 * drawn. The glyph does NOT become an ×: the panel carries its own close in
 * its header, and a launcher that turned into a second × put two of them on
 * screen at once. One close control, in the panel it closes; this stays the
 * way in.
 *
 * The word stays on a phone: naming the control IS the point of it, and the
 * bar has the room — the heading left of it is the flexible column and
 * truncates, this pill and the account badge never shrink.
 *
 * The keyboard equivalent is Ctrl+Shift+L (`Layout`), which goes further than
 * this button: it shows the panel AND puts the cursor in its composer. It must
 * therefore NOT be mounted inside the dock's host element — that element
 * answers "is the cursor in the chat?", and a focused launcher would make the
 * shortcut close the panel instead of opening it.
 */
import { Sparkles } from 'lucide-react';
import { useChatDockStore } from '@runhq/ui';
import { useChatSessions } from '@runhq/ui';

export function ChatDockButton() {
  // Outside any project the dock has no project: every room, grouped.
  const open = useChatDockStore((s) => s.open);
  const toggle = useChatDockStore((s) => s.toggle);
  const { unreadTotal, activeTotal, workingTotal } = useChatSessions();

  // `aria-pressed` carries open/closed and the label names what a press does;
  // the counts ride both states, because they are facts about the chats
  // rather than about this button. The tooltip also names the keyboard way in,
  // so the shortcut is discoverable from the button it mirrors rather than
  // only from the docs.
  const action = open ? 'Hide Help' : 'Help';
  const facts = [
    activeTotal > 0 ? activeLabel(activeTotal, workingTotal) : null,
    unreadTotal > 0 ? `${unreadTotal} unread` : null,
  ].filter(Boolean);
  const label = facts.length > 0 ? `${action} — ${facts.join(', ')}` : action;
  const title = `${label} (Ctrl+Shift+L)`;

  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={open}
      aria-label={label}
      title={title}
      data-testid="chat-dock-button"
      // A quiet bar button, like the account badge beside it; open, it is lit
      // the way a selected pane row is — a fill and the accent.
      className={`h-7 px-2.5 flex items-center gap-1.5 rounded-lg border text-xs font-medium transition-colors shrink-0 ${
        open
          ? 'bg-slate-700/80 border-blue-300/50 text-slate-100 hover:bg-slate-700'
          : 'bg-slate-800/60 border-slate-600 text-slate-200 hover:border-slate-500 hover:bg-slate-700/60 hover:text-slate-100'
      }`}
    >
      <Sparkles className="w-3.5 h-3.5 shrink-0 text-blue-300" aria-hidden="true" />
      <span>Help</span>
      {activeTotal > 0 && (
        <span
          aria-hidden="true"
          data-testid="chat-dock-active"
          data-working={workingTotal > 0 ? 'true' : undefined}
          className="h-4 pl-1 pr-1.5 bg-emerald-500/15 text-emerald-300 text-[11px] leading-none rounded-full flex items-center gap-1 font-semibold tabular-nums"
        >
          <span className={`w-1.5 h-1.5 rounded-full bg-emerald-300 ${workingTotal > 0 ? 'animate-pulse' : ''}`} />
          {capped(activeTotal)}
        </span>
      )}
      {/* The count stays while the panel is open. It counts the chats the
          viewer is NOT reading, so hiding it there would hide the one thing
          worth knowing mid-conversation — that someone wants them in another
          room — behind closing the panel to find out. */}
      {unreadTotal > 0 && (
        <span
          aria-hidden="true"
          data-testid="chat-dock-unread"
          className="min-w-[1rem] h-4 px-1 bg-blue-300 text-slate-950 text-[11px] leading-none rounded-full flex items-center justify-center font-semibold tabular-nums"
        >
          {capped(unreadTotal)}
        </span>
      )}
    </button>
  );
}

const capped = (n: number): string => (n > 99 ? '99+' : String(n));

/** "2 active chats", saying how many are working when not all of them are waiting. */
function activeLabel(active: number, working: number): string {
  const chats = `${active} active chat${active === 1 ? '' : 's'}`;
  return working > 0 ? `${chats} (${working} working)` : chats;
}
