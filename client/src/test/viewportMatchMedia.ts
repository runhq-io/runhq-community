/**
 * A `window.matchMedia` for jsdom that answers from an emulated viewport width.
 *
 * jsdom ships no `matchMedia` at all, so anything mounting `useIsMobile` (or
 * any other media-query hook) throws the moment its effect runs. The usual
 * workaround — a stub hard-wired to `matches: false` — makes every suite a
 * desktop suite: a responsive component's narrow branch then has no way to be
 * tested at all.
 *
 * This installs one that evaluates `min-width` / `max-width` queries honestly
 * against a width the test owns, and notifies live listeners when that width
 * changes — so one suite can render the same component wide and narrow, and
 * watch it cross the breakpoint. Features it doesn't model (`pointer: coarse`,
 * `hover: none`, …) simply never match, which is the right answer for a
 * viewport emulation: those describe the input device, not the window.
 */

const MAX_WIDTH = /\(\s*max-width:\s*(\d+(?:\.\d+)?)px\s*\)/;
const MIN_WIDTH = /\(\s*min-width:\s*(\d+(?:\.\d+)?)px\s*\)/;

/** Whether `query`'s width constraints hold at `width`. */
export function matchesAtWidth(query: string, width: number): boolean {
  const max = MAX_WIDTH.exec(query);
  const min = MIN_WIDTH.exec(query);
  // A query with no width feature is something this emulation doesn't model.
  if (!max && !min) return false;
  if (max && width > Number(max[1])) return false;
  if (min && width < Number(min[1])) return false;
  return true;
}

export interface ViewportMatchMedia {
  /** The emulated width, as `window.innerWidth` also reports it. */
  readonly width: number;
  /** Resize the viewport, firing `change` at every live listener. */
  setWidth(width: number): void;
  /** Put back whatever `matchMedia` / `innerWidth` were there before. */
  restore(): void;
}

/**
 * Install the emulation on `window`. Call {@link ViewportMatchMedia.restore} in
 * an `afterEach` — the globals are shared by every test in the file.
 */
export function installViewportMatchMedia(initialWidth = 1280): ViewportMatchMedia {
  const target = window as unknown as Record<string, unknown>;
  const hadMatchMedia = Object.prototype.hasOwnProperty.call(window, 'matchMedia');
  const previousMatchMedia = target.matchMedia;
  const previousInnerWidth = window.innerWidth;

  let width = initialWidth;
  // Every MediaQueryList handed out so far, so a resize can re-evaluate and
  // notify them. Tests are short-lived; nothing is evicted.
  const live: Array<{ query: string; matches: boolean; listeners: Set<(e: MediaQueryListEvent) => void> }> = [];

  const setInnerWidth = (value: number) => {
    Object.defineProperty(window, 'innerWidth', { value, configurable: true, writable: true });
  };
  setInnerWidth(width);

  target.matchMedia = (query: string) => {
    const entry = { query, matches: matchesAtWidth(query, width), listeners: new Set<(e: MediaQueryListEvent) => void>() };
    live.push(entry);
    const list = {
      get matches() { return entry.matches; },
      media: query,
      onchange: null,
      addEventListener: (type: string, fn: (e: MediaQueryListEvent) => void) => {
        if (type === 'change') entry.listeners.add(fn);
      },
      removeEventListener: (type: string, fn: (e: MediaQueryListEvent) => void) => {
        if (type === 'change') entry.listeners.delete(fn);
      },
      // The deprecated pair, for callers that still use it.
      addListener: (fn: (e: MediaQueryListEvent) => void) => entry.listeners.add(fn),
      removeListener: (fn: (e: MediaQueryListEvent) => void) => entry.listeners.delete(fn),
      dispatchEvent: () => false,
    };
    return list as unknown as MediaQueryList;
  };

  return {
    get width() { return width; },
    setWidth(next: number) {
      width = next;
      setInnerWidth(next);
      for (const entry of live) {
        const matches = matchesAtWidth(entry.query, width);
        if (matches === entry.matches) continue;
        entry.matches = matches;
        for (const fn of entry.listeners) fn({ matches, media: entry.query } as MediaQueryListEvent);
      }
    },
    restore() {
      if (hadMatchMedia) target.matchMedia = previousMatchMedia;
      else delete target.matchMedia;
      setInnerWidth(previousInnerWidth);
      live.length = 0;
    },
  };
}
