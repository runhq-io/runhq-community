// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, fireEvent, cleanup, act } from '@testing-library/react';
import { useState } from 'react';
import { CanvasContextMenu, type CanvasContextMenuPosition } from './CanvasContextMenu';

vi.mock('@xyflow/react', () => ({
  useReactFlow: () => ({
    screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x, y }),
  }),
}));

beforeAll(() => {
  // @ts-ignore
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
});

afterEach(() => cleanup());

function Harness() {
  const [pos, setPos] = useState<CanvasContextMenuPosition | null>(null);
  return (
    <div>
      <button data-testid="open" onClick={() => setPos({ x: 100, y: 100 })}>open</button>
      <div data-testid="outside" style={{ width: 200, height: 200 }}>outside</div>
      <CanvasContextMenu
        position={pos}
        onClose={() => setPos(null)}
        onAddNode={() => {}}
      />
    </div>
  );
}

describe('CanvasContextMenu close behavior', () => {
  it('closes when mousedown happens outside the menu', async () => {
    const { getByTestId, queryByRole } = render(<Harness />);

    expect(queryByRole('menu', { name: 'Add node' })).toBeNull();
    act(() => { fireEvent.click(getByTestId('open')); });
    expect(queryByRole('menu', { name: 'Add node' })).not.toBeNull();

    // Click outside the menu
    act(() => { fireEvent.mouseDown(getByTestId('outside')); });

    expect(queryByRole('menu', { name: 'Add node' })).toBeNull();
  });

  // Reproduces the regression: xyflow's d3-zoom installs a mousedown
  // handler on the canvas pane that calls event.stopImmediatePropagation()
  // (see d3-zoom/src/zoom.js -> nopropagation). Any bubble-phase listener
  // attached after that node will never receive the event. We simulate this
  // by attaching an early bubble-phase listener that stops propagation, and
  // assert the menu still closes.
  it('closes even when a descendant calls stopImmediatePropagation on bubble', async () => {
    const { getByTestId, queryByRole } = render(<Harness />);

    // Wrap the outside element with a node that swallows mousedown on bubble,
    // mirroring d3-zoom's behavior on the React Flow pane.
    const outside = getByTestId('outside');
    outside.addEventListener('mousedown', (e) => {
      e.stopImmediatePropagation();
    });

    act(() => { fireEvent.click(getByTestId('open')); });
    expect(queryByRole('menu', { name: 'Add node' })).not.toBeNull();

    act(() => { fireEvent.mouseDown(outside); });

    expect(queryByRole('menu', { name: 'Add node' })).toBeNull();
  });
});
