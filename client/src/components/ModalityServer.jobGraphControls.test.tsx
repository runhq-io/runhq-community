// @vitest-environment jsdom
/**
 * The job's Run button and workflow-graph toggle used to live in the agent
 * chat pane's header. That pane is gone; the pair moved to the tool tab bar
 * (`JobGraphControls`, leading it — see ModalityServer.tabBarLayout.test.tsx),
 * which is the header of the very pane the graph overlays.
 *
 * This is the successor to ToolAgentChat.chatHeaderRun.test.tsx — same
 * contract, new host: Run fires only when it is actually runnable, and the
 * toggle always fires and reports its pressed state.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { JobGraphControls } from './ModalityServer';

afterEach(() => cleanup());

describe('JobGraphControls', () => {
  it('fires onRunWorkflow when Run is pressed', () => {
    const onRunWorkflow = vi.fn();
    render(
      <JobGraphControls graphVisible={false} onToggleGraph={() => {}} onRunWorkflow={onRunWorkflow} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Run workflow' }));
    expect(onRunWorkflow).toHaveBeenCalledTimes(1);
  });

  it('offers no Run button at all when the graph published no trigger', () => {
    render(<JobGraphControls graphVisible={false} onToggleGraph={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Run workflow' })).toBeNull();
    // The graph toggle is still there — it does not depend on a trigger.
    expect(screen.getByRole('button', { name: 'Show workflow graph' })).toBeTruthy();
  });

  it('disables Run and explains why when a disabled reason is given', () => {
    const onRunWorkflow = vi.fn();
    render(
      <JobGraphControls
        graphVisible={false}
        onToggleGraph={() => {}}
        onRunWorkflow={onRunWorkflow}
        runWorkflowDisabledReason="Can't run: trigger node is not connected"
      />,
    );
    const run = screen.getByRole('button', { name: 'Run workflow' });
    expect(run).toHaveProperty('disabled', true);
    expect(run.getAttribute('title')).toBe("Can't run: trigger node is not connected");
    fireEvent.click(run);
    expect(onRunWorkflow).not.toHaveBeenCalled();
  });

  it('disables Run while a run is already in flight', () => {
    const onRunWorkflow = vi.fn();
    render(
      <JobGraphControls
        graphVisible={false}
        onToggleGraph={() => {}}
        onRunWorkflow={onRunWorkflow}
        runWorkflowBusy
      />,
    );
    const run = screen.getByRole('button', { name: 'Run workflow' });
    expect(run.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByText('Running…')).toBeTruthy();
    fireEvent.click(run);
    expect(onRunWorkflow).not.toHaveBeenCalled();
  });

  it('reads "Resume" once a press would resume the coder\'s conversation, and fires the same handler', () => {
    const onRunWorkflow = vi.fn();
    const { rerender } = render(
      <JobGraphControls graphVisible={false} onToggleGraph={() => {}} onRunWorkflow={onRunWorkflow} runWorkflowResumes={false} />,
    );
    // Not yet: the coder has nothing to resume.
    expect(screen.getByRole('button', { name: 'Run workflow' }).textContent).toBe('Run');

    rerender(
      <JobGraphControls graphVisible={false} onToggleGraph={() => {}} onRunWorkflow={onRunWorkflow} runWorkflowResumes />,
    );
    const resume = screen.getByRole('button', { name: 'Resume workflow' });
    expect(resume.textContent).toBe('Resume');
    expect(resume.getAttribute('title')).toContain('Resume');
    expect(screen.queryByRole('button', { name: 'Run workflow' })).toBeNull();
    fireEvent.click(resume);
    expect(onRunWorkflow).toHaveBeenCalledTimes(1);
  });

  it('says "Run" while the answer is still unknown — Resume is a promise, not a guess', () => {
    render(<JobGraphControls graphVisible={false} onToggleGraph={() => {}} onRunWorkflow={() => {}} />);
    expect(screen.getByRole('button', { name: 'Run workflow' }).textContent).toBe('Run');
  });

  it('shows the in-flight state over the verb either way', () => {
    render(
      <JobGraphControls graphVisible={false} onToggleGraph={() => {}} onRunWorkflow={() => {}} runWorkflowBusy runWorkflowResumes />,
    );
    expect(screen.getByText('Running…')).toBeTruthy();
  });

  it('surfaces a failed run in the tab bar (the canvas banner is off screen)', () => {
    render(
      <JobGraphControls
        graphVisible={false}
        onToggleGraph={() => {}}
        onRunWorkflow={() => {}}
        runWorkflowError="no trigger"
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('no trigger');
  });

  it('toggles the graph and reports its pressed state', () => {
    const onToggleGraph = vi.fn();
    const { rerender } = render(
      <JobGraphControls graphVisible={false} onToggleGraph={onToggleGraph} onRunWorkflow={() => {}} />,
    );
    const toggle = screen.getByRole('button', { name: 'Show workflow graph' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(onToggleGraph).toHaveBeenCalledTimes(1);

    rerender(
      <JobGraphControls graphVisible onToggleGraph={onToggleGraph} onRunWorkflow={() => {}} />,
    );
    const pressed = screen.getByRole('button', { name: 'Hide workflow graph' });
    expect(pressed.getAttribute('aria-pressed')).toBe('true');
  });
});
