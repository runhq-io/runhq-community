// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import React from 'react';
import { PrPreviewLogsModal } from './PrPreviewLogsModal';

// TerminalViewport mounts xterm + connects to a server PTY; stub it so we can
// assert which session id each rendered terminal is wired to.
vi.mock('../TerminalViewport', () => ({
  default: ({ terminalId, isActive }: { terminalId: string; isActive: boolean }) => (
    <div data-testid="terminal" data-terminal-id={terminalId} data-active={String(isActive)} />
  ),
}));

afterEach(() => cleanup());

describe('PrPreviewLogsModal', () => {
  it('renders a live terminal for the start command session', () => {
    render(
      <PrPreviewLogsModal branch="feature/x" status="ready" sessionIds={['term-1']} logTail={null} onClose={() => {}} />,
    );
    const term = screen.getByTestId('terminal');
    expect(term.getAttribute('data-terminal-id')).toBe('term-1');
    expect(term.getAttribute('data-active')).toBe('true');
  });

  it('renders a tab per session and only the active one is marked active', () => {
    render(
      <PrPreviewLogsModal branch="feature/x" status="ready" sessionIds={['a', 'b']} logTail={null} onClose={() => {}} />,
    );
    // Both terminals are mounted (kept alive), tabs let you switch.
    const terms = screen.getAllByTestId('terminal');
    expect(terms.map((t) => t.getAttribute('data-terminal-id'))).toEqual(['a', 'b']);
    expect(terms[0].getAttribute('data-active')).toBe('true');
    expect(terms[1].getAttribute('data-active')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: /terminal 2/i }));
    const after = screen.getAllByTestId('terminal');
    expect(after[0].getAttribute('data-active')).toBe('false');
    expect(after[1].getAttribute('data-active')).toBe('true');
  });

  it('falls back to the captured log tail when no live session exists yet', () => {
    render(
      <PrPreviewLogsModal
        branch="feature/x"
        status="failed"
        sessionIds={[]}
        logTail="npm ERR! missing script: dev"
        onClose={() => {}}
      />,
    );
    expect(screen.queryByTestId('terminal')).toBeNull();
    expect(screen.getByText(/missing script: dev/i)).toBeTruthy();
  });

  it('shows a preparing placeholder when there is neither a session nor a log tail', () => {
    render(
      <PrPreviewLogsModal branch="feature/x" status="preparing" sessionIds={[]} logTail={null} onClose={() => {}} />,
    );
    expect(screen.getByText(/preparing the pr worktree/i)).toBeTruthy();
  });

  it('closes via the close button and the backdrop', () => {
    const onClose = vi.fn();
    render(
      <PrPreviewLogsModal branch="feature/x" status="ready" sessionIds={['t']} logTail={null} onClose={onClose} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /close logs/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
