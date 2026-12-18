// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { CanvasA11yLiveRegion } from './CanvasA11yLiveRegion';
import { CanvasRuntimeProvider } from '../CanvasRuntimeContext';
import { useWorkflowStateStore } from '../../../stores/useWorkflowStateStore';
import '../../../i18n/index';

describe('CanvasA11yLiveRegion', () => {
  beforeEach(() => {
    useWorkflowStateStore.setState({ byChannel: new Map(), lastSeen: new Map() } as any);
  });

  it('renders a polite ARIA live region', () => {
    const { container } = render(
      <CanvasRuntimeProvider channelId="ch_a">
        <CanvasA11yLiveRegion />
      </CanvasRuntimeProvider>,
    );
    const region = container.querySelector('[role="status"][aria-live="polite"]');
    expect(region).toBeTruthy();
    expect(region!.classList.contains('sr-only')).toBe(true);
  });

  it('announces state transitions with the resolved nodeLabel', () => {
    const { container, rerender } = render(
      <CanvasRuntimeProvider channelId="ch_a">
        <CanvasA11yLiveRegion labelOf={(id) => `Node ${id}`} />
      </CanvasRuntimeProvider>,
    );
    act(() => {
      useWorkflowStateStore.getState().setNodeState('ch_a', 'n1', 'running');
    });
    rerender(
      <CanvasRuntimeProvider channelId="ch_a">
        <CanvasA11yLiveRegion labelOf={(id) => `Node ${id}`} />
      </CanvasRuntimeProvider>,
    );
    const region = container.querySelector('[role="status"]')!;
    expect(region.textContent).toContain('Node n1');
    expect(region.textContent).toContain('running');
  });
});
