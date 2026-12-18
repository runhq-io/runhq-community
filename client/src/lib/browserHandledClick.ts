import type { MouseEvent as ReactMouseEvent } from 'react';

/**
 * A click the BROWSER should handle itself rather than the app: cmd/ctrl (new
 * tab), shift (new window), alt (download), or any non-primary button.
 *
 * react-router's <Link> applies the same test internally, so any row that owns
 * its own `onClick` while carrying a real `href` must consult it and stand
 * down for these — otherwise a cmd+click would open the new tab AND yank the
 * current one along with it.
 *
 * One definition, shared by every surface that renders addressable rows (the
 * channel pane, the project picker and the server rail's Home square), because
 * three copies of it is three chances to fix the rule in only two of them.
 */
export function isBrowserHandledClick(e: ReactMouseEvent): boolean {
  return e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0;
}
