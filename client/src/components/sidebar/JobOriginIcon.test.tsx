// @vitest-environment jsdom
/**
 * Any tool may start a job, so the mark must draw for every tool the catalog
 * has — not just the ones that start jobs today. `TOOL_ICONS` and `TOOLS` are
 * exhaustive `Record<ToolId, …>`s, so the compiler already refuses a tool
 * without an icon or label; this pins that every one actually renders.
 */
import { describe, it, expect, afterEach } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { TOOL_IDS, TOOLS } from '@runhq/server-protocol';
import { JobOriginIcon } from './JobOriginIcon';

describe('JobOriginIcon', () => {
  let container: HTMLDivElement;
  let root: Root;
  const render = (el: React.ReactElement) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root.render(el); });
  };
  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
  });

  it.each([...TOOL_IDS])('draws %s\'s icon, named for the tool', (tool) => {
    render(<JobOriginIcon origin={tool} />);
    const icon = container.querySelector('[data-testid="job-origin-icon"]');
    expect(icon?.getAttribute('data-origin')).toBe(tool);
    expect(icon?.getAttribute('aria-label')).toBe(`Started from ${TOOLS[tool].label}`);
  });

  it('draws nothing for a person\'s own job', () => {
    render(<JobOriginIcon origin={null} />);
    expect(container.innerHTML).toBe('');
  });
});
