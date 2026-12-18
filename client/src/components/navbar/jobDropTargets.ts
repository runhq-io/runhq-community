/**
 * The DOM marks a finger's drag in the Jobs sidebar finds its way by.
 *
 * A touch has no `dragover`: the sidebar hit-tests under the finger
 * (`document.elementFromPoint`) and reads where it landed from attributes the
 * rows and owner groups carry. Those attribute names are strings on both
 * sides — written as JSX props, read back through `dataset` — so they live
 * here, once: the writers spread `jobRowTarget` / `jobGroupTarget`, the
 * readers call `readJobRowTarget` / `readJobGroupTarget`, and nothing else
 * spells an attribute name. One scheme for both: `data-job-row-*` on a row,
 * `data-job-group-*` on a group.
 */

/** A row under the finger: which job, in which group, at which position. */
export interface JobRowTarget {
  jobId: string;
  groupKey: string;
  index: number;
}

/** An owner group under the finger (its header or padding, not a row). */
export interface JobGroupTarget {
  groupKey: string;
  /** How many rows it holds — the slot at its end. */
  count: number;
}

const ROW = 'data-job-row';
const ROW_GROUP = 'data-job-row-group';
const ROW_INDEX = 'data-job-row-index';
const GROUP = 'data-job-group';
const GROUP_COUNT = 'data-job-group-count';

/** A whole-number attribute, or null when it is missing or not one (`Number(null)` is 0). */
function intAttr(el: Element, name: string): number | null {
  const raw = el.getAttribute(name);
  const n = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isInteger(n) ? n : null;
}

/** The attributes a job row's element carries. */
export function jobRowTarget(t: JobRowTarget): Record<string, string | number> {
  return { [ROW]: t.jobId, [ROW_GROUP]: t.groupKey, [ROW_INDEX]: t.index };
}

/** The attributes an owner group's element carries. */
export function jobGroupTarget(t: JobGroupTarget): Record<string, string | number> {
  return { [GROUP]: t.groupKey, [GROUP_COUNT]: t.count };
}

/** The row `el` is in, or null when it is in none. */
export function readJobRowTarget(el: Element | null | undefined): (JobRowTarget & { element: HTMLElement }) | null {
  const row = el?.closest<HTMLElement>(`[${ROW}]`);
  if (!row) return null;
  const jobId = row.getAttribute(ROW);
  const groupKey = row.getAttribute(ROW_GROUP);
  const index = intAttr(row, ROW_INDEX);
  if (!jobId || !groupKey || index == null) return null;
  return { jobId, groupKey, index, element: row };
}

/** The owner group `el` is in, or null when it is in none. */
export function readJobGroupTarget(el: Element | null | undefined): JobGroupTarget | null {
  const group = el?.closest<HTMLElement>(`[${GROUP}]`);
  if (!group) return null;
  const groupKey = group.getAttribute(GROUP);
  const count = intAttr(group, GROUP_COUNT);
  if (!groupKey || count == null) return null;
  return { groupKey, count };
}
