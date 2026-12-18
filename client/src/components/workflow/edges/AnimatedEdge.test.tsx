// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { AnimatedEdge, recordEdgeTraversal } from './AnimatedEdge';

const baseEdgeProps = {
  id: 'e1',
  source: 'a',
  target: 'b',
  sourceX: 0, sourceY: 0, targetX: 100, targetY: 0,
  sourcePosition: 'right', targetPosition: 'left',
  data: undefined,
  selected: false,
  animated: false,
  style: {},
  markerEnd: undefined,
  markerStart: undefined,
} as any;

describe('AnimatedEdge', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('applies wf-edge-traversed when recordEdgeTraversal fires for its edgeId', () => {
    const { container } = render(
      <ReactFlowProvider>
        <svg><AnimatedEdge {...baseEdgeProps} /></svg>
      </ReactFlowProvider>,
    );
    expect(container.querySelector('.wf-edge-traversed')).toBeNull();

    act(() => { recordEdgeTraversal('e1'); });
    expect(container.querySelector('.wf-edge-traversed')).toBeTruthy();
  });

  it('removes the class after EDGE_ANIMATION_MS', () => {
    const { container } = render(
      <ReactFlowProvider>
        <svg><AnimatedEdge {...baseEdgeProps} /></svg>
      </ReactFlowProvider>,
    );
    act(() => { recordEdgeTraversal('e1'); });
    expect(container.querySelector('.wf-edge-traversed')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(601); });
    expect(container.querySelector('.wf-edge-traversed')).toBeNull();
  });

  it('does not animate for unrelated edgeIds', () => {
    const { container } = render(
      <ReactFlowProvider>
        <svg><AnimatedEdge {...baseEdgeProps} id="e1" /></svg>
      </ReactFlowProvider>,
    );
    act(() => { recordEdgeTraversal('e2'); });
    expect(container.querySelector('.wf-edge-traversed')).toBeNull();
  });

  // Per the new contract: data.addedBy === 'agent' is NOT visualized.
  // An agent-authored edge renders identically to a human edge —
  // same style, no dashed stroke, no extra label DOM.
  it('agent-authored edge renders identically to a normal edge (no dashed stroke)', () => {
    const { container: cNormal } = render(
      <ReactFlowProvider>
        <svg><AnimatedEdge {...baseEdgeProps} data={undefined} /></svg>
      </ReactFlowProvider>,
    );
    const { container: cAgent } = render(
      <ReactFlowProvider>
        <svg><AnimatedEdge {...baseEdgeProps} data={{ addedBy: 'agent' }} /></svg>
      </ReactFlowProvider>,
    );

    const pathNormal = cNormal.querySelector('path');
    const pathAgent  = cAgent.querySelector('path');
    expect(pathNormal).toBeTruthy();
    expect(pathAgent).toBeTruthy();

    // Neither path gets a stroke-dasharray style
    expect((pathNormal!.getAttribute('style') ?? '')).not.toContain('stroke-dasharray');
    expect((pathAgent!.getAttribute('style') ?? '')).not.toContain('stroke-dasharray');
  });

  it('agent-authored edge has no [aria-label="agent-authored"] label in the DOM', () => {
    const { baseElement } = render(
      <ReactFlowProvider>
        <svg><AnimatedEdge {...baseEdgeProps} data={{ addedBy: 'agent' }} /></svg>
      </ReactFlowProvider>,
    );
    expect(baseElement.querySelector('[aria-label="agent-authored"]')).toBeNull();
  });

  it('does not render the badge for human-authored edges', () => {
    const { baseElement } = render(
      <ReactFlowProvider>
        <svg><AnimatedEdge {...baseEdgeProps} data={undefined} /></svg>
      </ReactFlowProvider>,
    );
    expect(baseElement.querySelector('[aria-label="agent-authored"]')).toBeNull();
  });
});
