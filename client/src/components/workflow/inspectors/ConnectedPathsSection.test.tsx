// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ConnectedPathsSection, type ConnectedPath } from './ConnectedPathsSection';
import { NODE_DOT } from '../nodes/nodeStyles';

afterEach(() => cleanup());

const samplePaths: ConnectedPath[] = [
  { edgeId: 'e1', peerNodeId: 'a', peerLabel: 'End', peerType: 'end' },
  { edgeId: 'e2', peerNodeId: 't', peerLabel: 'Terminal', peerType: 'terminal' },
];

describe('ConnectedPathsSection', () => {
  it('renders empty state copy for the "in" direction', () => {
    const { getByText } = render(<ConnectedPathsSection direction="in" paths={[]} />);
    expect(getByText('Nothing feeds into this node yet.')).toBeTruthy();
  });

  it('renders empty state copy for the "out" direction', () => {
    const { getByText } = render(<ConnectedPathsSection direction="out" paths={[]} />);
    expect(getByText('Nothing runs after this node yet.')).toBeTruthy();
  });

  it('renders one row per path with arrow + label', () => {
    const { getByText, getAllByRole } = render(
      <ConnectedPathsSection direction="out" paths={samplePaths} />,
    );
    expect(getByText('Outgoing paths')).toBeTruthy();
    const rows = getAllByRole('button');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('→');
    expect(rows[0].textContent).toContain('End');
    expect(rows[1].textContent).toContain('Terminal');
  });

  it('applies the correct swatch color for each peer node type', () => {
    const { container } = render(
      <ConnectedPathsSection direction="out" paths={samplePaths} />,
    );
    const swatches = container.querySelectorAll('[data-testid="path-swatch"]');
    expect(swatches).toHaveLength(2);
    expect((swatches[0] as HTMLElement).className).toContain(NODE_DOT.end);
    expect((swatches[1] as HTMLElement).className).toContain(NODE_DOT.terminal);
    expect(NODE_DOT.end).not.toBe(NODE_DOT.terminal);
  });

  it('uses ← arrow for incoming direction', () => {
    const { getAllByRole, getByText } = render(
      <ConnectedPathsSection direction="in" paths={[samplePaths[0]]} />,
    );
    expect(getByText('Incoming paths')).toBeTruthy();
    expect(getAllByRole('button')[0].textContent).toContain('←');
  });

  it('calls onSelectNode with the peer node id when a row is clicked', () => {
    const onSelectNode = vi.fn();
    const { getAllByRole } = render(
      <ConnectedPathsSection direction="out" paths={samplePaths} onSelectNode={onSelectNode} />,
    );
    fireEvent.click(getAllByRole('button')[1]);
    expect(onSelectNode).toHaveBeenCalledWith('t');
  });

  it('renders a stale-peer row with disabled click and "(deleted node)" label', () => {
    const onSelectNode = vi.fn();
    const stalePaths: ConnectedPath[] = [
      { edgeId: 'e1', peerNodeId: 'gone', peerLabel: null, peerType: null },
    ];
    const { getByText, getByRole } = render(
      <ConnectedPathsSection direction="out" paths={stalePaths} onSelectNode={onSelectNode} />,
    );
    expect(getByText('(deleted node)')).toBeTruthy();
    fireEvent.click(getByRole('button'));
    expect(onSelectNode).not.toHaveBeenCalled();
    expect((getByRole('button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows an editable description input on each outgoing edge when source has 2+ edges', () => {
    const onDescriptionChange = vi.fn();
    const paths: ConnectedPath[] = [
      { edgeId: 'e1', peerNodeId: 'b', peerLabel: 'Build', peerType: 'terminal', description: 'success' },
      { edgeId: 'e2', peerNodeId: 'c', peerLabel: 'Cleanup', peerType: 'terminal', description: 'failure' },
    ];
    render(
      <ConnectedPathsSection
        direction="out"
        paths={paths}
        onDescriptionChange={onDescriptionChange}
      />,
    );
    const successInput = screen.getByDisplayValue('success');
    fireEvent.change(successInput, { target: { value: 'build green' } });
    expect(onDescriptionChange).toHaveBeenCalledWith('e1', 'build green');
  });

  it('does not show description editors when there is only one outgoing edge', () => {
    const onDescriptionChange = vi.fn();
    const paths: ConnectedPath[] = [
      { edgeId: 'e1', peerNodeId: 'b', peerLabel: 'Build', peerType: 'terminal' },
    ];
    render(
      <ConnectedPathsSection
        direction="out"
        paths={paths}
        onDescriptionChange={onDescriptionChange}
      />,
    );
    expect(screen.queryByPlaceholderText(/when does this path apply/i)).toBeNull();
  });

  it('does not show description editors for incoming direction even with 2+ edges', () => {
    const onDescriptionChange = vi.fn();
    const paths: ConnectedPath[] = [
      { edgeId: 'e1', peerNodeId: 'a', peerLabel: 'End', peerType: 'end', description: 'success' },
      { edgeId: 'e2', peerNodeId: 'b', peerLabel: 'Terminal', peerType: 'terminal', description: 'failure' },
    ];
    render(
      <ConnectedPathsSection
        direction="in"
        paths={paths}
        onDescriptionChange={onDescriptionChange}
      />,
    );
    expect(screen.queryByPlaceholderText(/when does this path apply/i)).toBeNull();
  });
});
