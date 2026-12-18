/**
 * Taking the coder's suggested next prompt on a touchscreen.
 *
 * A hardware keyboard takes it with Tab, as the terminal does. A phone has no
 * Tab, so the same suggestion is taken by swiping right across the empty
 * composer — the direction text is read in, "carry it on". Shared by the web
 * composer (touch events on the textarea) and the native app's TextInput, so
 * the gesture is the same wherever the chat is.
 */

/** How far right (CSS px / RN points) a swipe must travel to count. */
export const SUGGESTION_SWIPE_MIN_DX = 48;

/** A touch's start or end point. */
export interface SwipePoint {
  x: number;
  y: number;
}

/**
 * True when a touch from `start` to `end` is a swipe right: far enough, and
 * mostly sideways — a scroll of the conversation that starts on the composer
 * travels up or down and must never take the suggestion.
 */
export function isSuggestionSwipe(start: SwipePoint, end: SwipePoint): boolean {
  const dx = end.x - start.x;
  const dy = Math.abs(end.y - start.y);
  return dx >= SUGGESTION_SWIPE_MIN_DX && dy * 2 <= dx;
}
