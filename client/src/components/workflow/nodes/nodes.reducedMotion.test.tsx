// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { AgentNode } from './AgentNode';
import { CanvasRuntimeProvider } from '../CanvasRuntimeContext';
import { useWorkflowStateStore } from '../../../stores/useWorkflowStateStore';

function withReducedMotion(reduced: boolean) {
  const orig = window.matchMedia;
  window.matchMedia = (q: string) => ({
    matches: q.includes('prefers-reduced-motion: reduce') && reduced,
    media: q,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  } as unknown as MediaQueryList);
  return () => { window.matchMedia = orig; };
}

const props = {
  id: 'n', type: 'agent', position: { x: 0, y: 0 },
  selected: false, dragging: false, isConnectable: true, zIndex: 0,
  positionAbsoluteX: 0, positionAbsoluteY: 0, deletable: true, draggable: true, selectable: true,
} as any;

describe('node reduced-motion treatment', () => {
  let restore: () => void;
  afterEach(() => { restore?.(); });

  it('appends wf-active-reduced-motion when prefers-reduced-motion: reduce and node is running', () => {
    restore = withReducedMotion(true);
    useWorkflowStateStore.getState().setNodeState('ch_rm', 'n', 'running');
    const { container } = render(
      <ReactFlowProvider>
        <CanvasRuntimeProvider channelId="ch_rm">
          <AgentNode {...props} data={{ instructions: 'x' }} />
        </CanvasRuntimeProvider>
      </ReactFlowProvider>,
    );
    // running + reduced-motion → both wf-active AND wf-active-reduced-motion
    expect(container.querySelector('.wf-active')).toBeTruthy();
    expect(container.querySelector('.wf-active-reduced-motion')).toBeTruthy();
  });

  it('omits wf-active-reduced-motion when no reduction preference (running)', () => {
    restore = withReducedMotion(false);
    useWorkflowStateStore.getState().setNodeState('ch_no_rm', 'n', 'running');
    const { container } = render(
      <ReactFlowProvider>
        <CanvasRuntimeProvider channelId="ch_no_rm">
          <AgentNode {...props} data={{ instructions: 'x' }} />
        </CanvasRuntimeProvider>
      </ReactFlowProvider>,
    );
    // running without reduced-motion → wf-active only, no -reduced-motion variant
    expect(container.querySelector('.wf-active')).toBeTruthy();
    expect(container.querySelector('.wf-active-reduced-motion')).toBeNull();
  });

  it('no wf-active classes at all when not running (idle), even with reduced-motion preference', () => {
    restore = withReducedMotion(true);
    useWorkflowStateStore.getState().setNodeState('ch_rm_idle', 'n', 'idle');
    const { container } = render(
      <ReactFlowProvider>
        <CanvasRuntimeProvider channelId="ch_rm_idle">
          <AgentNode {...props} data={{ instructions: 'x' }} />
        </CanvasRuntimeProvider>
      </ReactFlowProvider>,
    );
    expect(container.querySelector('.wf-active')).toBeNull();
    expect(container.querySelector('.wf-active-reduced-motion')).toBeNull();
  });
});
