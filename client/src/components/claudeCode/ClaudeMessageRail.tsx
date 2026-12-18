/**
 * The Formatted view's jump rail: one tick per message the person sent in
 * the whole conversation — read in or not yet — pinned to the pane's left
 * edge. The tick of the message being read is lit; hovering (or focusing) a
 * tick previews that message and the start of the coder's reply to it;
 * clicking one goes there.
 *
 * The rail knows nothing about scrolling, layout or loading — the viewport
 * measures which message is being read, reads in what is not drawn yet and
 * performs the jump. This component draws the list it is handed
 * (`messageRailOf`) and reports the pick by its place in it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { ImageIcon } from 'lucide-react';
import type { ClaudeRailMark } from '@runhq/ui';

/**
 * Every tick is the same length; only the one under the pointer grows, to
 * mark which message the preview beside it belongs to.
 */
const TICK_WIDTH = 10;
/**
 * The hovered tick's length. With the rail's 4px inset it ends at 18px —
 * inside the pane's 20px gutter, so even on a pane the column fills it
 * never touches an avatar.
 */
const HOVER_WIDTH = 14;

/** The message's first line, for the tick's accessible name. */
function headline(mark: ClaudeRailMark): string {
  const first = mark.prompt.split('\n').find((line) => line.trim())?.trim();
  if (first) return first;
  return mark.images === 1 ? 'Image' : `${mark.images} images`;
}

interface ClaudeMessageRailProps {
  marks: ClaudeRailMark[];
  /** Index into `marks` of the message being read; -1 for none. */
  active: number;
  /** Go to `marks[index]`. */
  onJump: (index: number) => void;
}

export const ClaudeMessageRail: React.FC<ClaudeMessageRailProps> = ({ marks, active, onJump }) => {
  const frameRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** The previewed message and where, in the frame, its tick sits. */
  const [preview, setPreview] = useState<{ index: number; y: number } | null>(null);

  // A long conversation's rail scrolls on its own; keep the lit tick in it.
  useEffect(() => {
    const list = listRef.current;
    const tick = list?.children[active] as HTMLElement | undefined;
    if (!list || !tick) return;
    if (tick.offsetTop < list.scrollTop) list.scrollTop = tick.offsetTop;
    else if (tick.offsetTop + tick.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = tick.offsetTop + tick.offsetHeight - list.clientHeight;
    }
  }, [active, marks.length]);

  // The index can shrink under an open preview (a reconnect re-reads it).
  const shown = preview && marks[preview.index] ? { ...preview, mark: marks[preview.index] } : null;

  const show = (index: number, tick: HTMLElement) => {
    const frame = frameRef.current;
    if (!frame) return;
    const f = frame.getBoundingClientRect();
    const t = tick.getBoundingClientRect();
    setPreview({ index, y: t.top + t.height / 2 - f.top });
  };

  return (
    <div ref={frameRef} className="pointer-events-none absolute inset-y-0 left-0 z-10 flex items-center">
      <nav
        aria-label="Your messages"
        className="pointer-events-auto flex max-h-full flex-col py-4"
        onMouseLeave={() => setPreview(null)}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPreview(null); }}
      >
        {/* Sized for the gutter a pane the reading column fills has (see
            `HOVER_WIDTH`); from 56rem the column leaves ~6rem of margin beside
            it, and the rail grows into it so it reads at a glance. */}
        <div
          ref={listRef}
          className="flex min-h-0 flex-col overflow-y-auto py-1 pl-1 pr-3 [--rail-scale:1] [@container(min-width:56rem)]:pl-3 [@container(min-width:56rem)]:[--rail-scale:1.6] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {marks.map((mark, i) => {
            const lit = i === active;
            const hovered = shown?.index === i;
            return (
              <button
                key={mark.key}
                type="button"
                aria-label={`Jump to your message: ${headline(mark)}`}
                aria-current={lit ? 'location' : undefined}
                onClick={() => onJump(i)}
                onMouseEnter={(e) => show(i, e.currentTarget)}
                onFocus={(e) => show(i, e.currentTarget)}
                className="group flex h-2.5 shrink-0 items-center rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-violet-400"
              >
                <span
                  className={`block h-[2px] rounded-full transition-[width,background-color] duration-150 ${
                    lit ? 'bg-slate-100' : hovered ? 'bg-slate-300' : 'bg-slate-600 group-hover:bg-slate-400'
                  }`}
                  style={{ width: `calc(${hovered ? HOVER_WIDTH : TICK_WIDTH}px * var(--rail-scale))` }}
                />
              </button>
            );
          })}
        </div>
      </nav>

      {shown && (
        <div
          role="tooltip"
          className="pointer-events-none absolute left-7 [@container(min-width:56rem)]:left-12 w-72 max-w-[calc(100cqw-3rem)] -translate-y-1/2 rounded-xl border border-slate-700/80 bg-slate-800/95 px-3.5 py-2.5 shadow-xl shadow-black/40 backdrop-blur-sm"
          style={{ top: `clamp(3.5rem, ${shown.y}px, calc(100% - 3.5rem))` }}
        >
          {shown.mark.images > 0 && (
            <div className={`flex items-center gap-1.5 text-[12px] text-slate-400 ${shown.mark.prompt ? 'mb-1' : ''}`}>
              <ImageIcon className="h-3.5 w-3.5 shrink-0" />
              {shown.mark.images === 1 ? 'Image' : `${shown.mark.images} images`}
            </div>
          )}
          {/* The message as it was typed — its line breaks kept — then the
              start of the reply; the rest is what the jump is for. */}
          {shown.mark.prompt && (
            <div className={`${shown.mark.reply ? 'line-clamp-2' : 'line-clamp-4'} whitespace-pre-line break-words text-[13px] font-medium leading-[1.5] text-slate-100`}>
              {shown.mark.prompt}
            </div>
          )}
          {shown.mark.reply && (
            <div className={`line-clamp-3 whitespace-pre-line break-words text-[13px] leading-[1.5] text-slate-400 ${shown.mark.prompt || shown.mark.images > 0 ? 'mt-1' : ''}`}>
              {shown.mark.reply}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
