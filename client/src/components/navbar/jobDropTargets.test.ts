// @vitest-environment jsdom
/**
 * The drop-target marks are written and read in one place; what is written
 * must read back, and a row must not be mistaken for its group or vice versa.
 */
import { describe, it, expect } from 'vitest';
import { jobGroupTarget, jobRowTarget, readJobGroupTarget, readJobRowTarget } from './jobDropTargets';

function el(tag: string, attrs: Record<string, string | number>): HTMLElement {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

describe('jobDropTargets', () => {
  it('reads back the row and the group a point inside a row is in', () => {
    const group = el('li', jobGroupTarget({ groupKey: 'u-1', count: 3 }));
    const row = el('li', jobRowTarget({ jobId: 'job-7', groupKey: 'u-1', index: 2 }));
    const link = document.createElement('a');
    row.appendChild(link);
    group.appendChild(row);

    expect(readJobRowTarget(link)).toEqual({ jobId: 'job-7', groupKey: 'u-1', index: 2, element: row });
    expect(readJobGroupTarget(link)).toEqual({ groupKey: 'u-1', count: 3 });
  });

  it('a group header is in a group but in no row', () => {
    const group = el('li', jobGroupTarget({ groupKey: 'system', count: 0 }));
    const header = document.createElement('button');
    group.appendChild(header);
    expect(readJobRowTarget(header)).toBeNull();
    expect(readJobGroupTarget(header)).toEqual({ groupKey: 'system', count: 0 });
  });

  it('a mark missing its position is no target, not position 0', () => {
    const row = el('li', { 'data-job-row': 'job-1', 'data-job-row-group': 'u-1' });
    expect(readJobRowTarget(row)).toBeNull();
  });
});
