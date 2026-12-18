/**
 * Anchors — the elements the assistant's `navigate` tool can point at.
 *
 * A page marks a field or control with `{...anchorProps('stripe-key')}`; the
 * ids come from the protocol (`ASSISTANT_ANCHORS`), so the navigate schema
 * and `resolveAssistantNavigation` refuse an anchor no page renders, and the
 * attribute here is typed to the same list — a typo fails to compile rather
 * than silently highlighting nothing.
 *
 * `focusAnchor` is the other half: after the shell has pushed the URL, it
 * scrolls the element into view, puts keyboard focus on it and rings it for a
 * moment, so "I opened the Stripe settings for you" comes with the key field
 * lit up — the user's eye lands where they need to type.
 */
import type { AssistantAnchorId } from '@runhq/server-protocol';

export const ASSISTANT_ANCHOR_ATTRIBUTE = 'data-assistant-anchor';

/** Class the highlight adds; styled in `client/src/index.css`. */
export const ASSISTANT_FOCUS_RING_CLASS = 'assistant-focus-ring';

/** How long the ring stays — long enough to catch the eye, short enough not to look like an error. */
export const ASSISTANT_FOCUS_RING_MS = 2500;

/** Spread onto the element the assistant may highlight: `<input {...anchorProps('stripe-key')} />`. */
export function anchorProps(id: AssistantAnchorId): { [ASSISTANT_ANCHOR_ATTRIBUTE]: AssistantAnchorId } {
  return { [ASSISTANT_ANCHOR_ATTRIBUTE]: id };
}

/** What can take keyboard focus without being made focusable first. */
const FOCUSABLE_SELECTOR = 'input, textarea, select, button, [tabindex]';

export interface FocusAnchorOptions {
  /** How many times to look for the element before giving up. */
  attempts?: number;
  /** Milliseconds between looks. */
  intervalMs?: number;
}

function findAnchor(id: AssistantAnchorId): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[${ASSISTANT_ANCHOR_ATTRIBUTE}="${id}"]`);
}

/**
 * Poll for the anchor: `navigate` has only just pushed the URL, so the page
 * that carries the element may still be rendering (route change, lazy chunk,
 * data the section fetches before it shows its form). One look would miss it
 * nearly every time; a bounded poll finds it as soon as it exists.
 */
function waitForAnchor(id: AssistantAnchorId, attempts: number, intervalMs: number): Promise<HTMLElement | null> {
  return new Promise((resolve) => {
    let remaining = attempts;
    const look = () => {
      const el = findAnchor(id);
      remaining -= 1;
      if (el || remaining <= 0) { resolve(el); return; }
      setTimeout(look, intervalMs);
    };
    look();
  });
}

/** The element that takes focus: the anchor itself, else its first focusable control. */
function focusTargetOf(el: HTMLElement): HTMLElement | null {
  return el.matches(FOCUSABLE_SELECTOR) ? el : el.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
}

function highlight(el: HTMLElement): void {
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  focusTargetOf(el)?.focus({ preventScroll: true });
  el.classList.add(ASSISTANT_FOCUS_RING_CLASS);
  setTimeout(() => el.classList.remove(ASSISTANT_FOCUS_RING_CLASS), ASSISTANT_FOCUS_RING_MS);
}

/**
/**
 * Announce which anchor is being looked for, so a view that keeps several
 * SECTIONS behind a strip can mount the one that owns it.
 *
 * The poll above finds an element that is on the page or about to be. It cannot
 * find one inside a section the user is not looking at — the Marketing tab
 * opens on Acquisition, so "take me to your posting destinations" would sit
 * there for two seconds and quietly give up. A sectioned view subscribes here
 * and switches; the poll then finds the element on one of its later attempts,
 * which is exactly what the poll exists for.
 *
 * Deliberately a plain module-level subscription rather than a store: it is
 * request-scoped UI plumbing with no state worth persisting, nothing outside
 * this pair of functions reads it, and putting it in `appStore` would make it
 * look like something a view could consult later.
 */
type AnchorListener = (id: AssistantAnchorId) => void;
const anchorListeners = new Set<AnchorListener>();

/** Subscribe; returns the unsubscribe, so an effect can return it directly. */
export function onAnchorRequested(listener: AnchorListener): () => void {
  anchorListeners.add(listener);
  return () => { anchorListeners.delete(listener); };
}

/**
 * Scroll to, focus and briefly ring the anchor once it is on the page.
 * Resolves `true` when it was highlighted, `false` when it never appeared or
 * could not be highlighted — and never rejects: the navigation that asked for
 * this has already happened, and a missing field must not turn a successful
 * "opened the page" into a failed tool call.
 */
export async function focusAnchor(id: AssistantAnchorId, { attempts = 20, intervalMs = 100 }: FocusAnchorOptions = {}): Promise<boolean> {
  if (typeof document === 'undefined') return false;
  try {
    // Before the first look: a listener may need to mount the element, and the
    // poll is what absorbs the render that follows. One listener throwing must
    // not lose the highlight for everyone else.
    for (const listener of anchorListeners) {
      try { listener(id); } catch { /* a view that cannot switch is not a failed navigation */ }
    }
    const el = await waitForAnchor(id, attempts, intervalMs);
    if (!el) return false;
    highlight(el);
    return true;
  } catch {
    return false;
  }
}
