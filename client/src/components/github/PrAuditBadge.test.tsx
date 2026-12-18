// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useJobStore } from '@runhq/ui';
import type { Job, JobStatus, PrAudit } from '@runhq/server-protocol';
import { PrAuditBadge, PrAuditStatus } from './PrAuditBadge';
import { FIX_DISPATCH_GRACE_MS } from './auditFixActivity';

// The real modal mounts a TerminalViewport (xterm + WebGL + the live WS
// bridge), none of which exists under jsdom. What these tests are about is the
// BADGE's decision — whether a running audit offers a terminal and which one —
// so the modal is stubbed down to the props it would be handed.
vi.mock('./PrAuditTerminalModal', () => ({
  PrAuditTerminalModal: ({ sessionId, onClose }: { sessionId: string; onClose: () => void }) => (
    <div data-testid="audit-terminal">
      {sessionId}
      <button type="button" onClick={onClose}>close</button>
    </div>
  ),
}));

const audit = (over: Partial<PrAudit> = {}): PrAudit => ({
  id: 'a1',
  projectId: 'p1',
  prNumber: 7,
  status: 'completed',
  verdict: 'pass',
  summary: 'Looks good.',
  issues: [],
  error: null,
  trigger: 'auto',
  jobId: null,
  headRef: 'feat/x',
  model: 'claude-sonnet-4-6',
  createdAt: 1,
  // Dispatch time, not a fixture constant: the badge measures the fix-dispatch
  // grace against it, and an epoch-1970 stamp would read every fix as stopped.
  updatedAt: Date.now(),
  ...over,
});

// The badge's liveness reading is a join against the live job store — the whole
// point of the change — so these tests drive the REAL store rather than stubbing
// the join out and asserting nothing.
beforeEach(() => {
  useJobStore.setState({ jobs: new Map() });
});

const seedJob = (id: string, status: JobStatus): void => {
  useJobStore.setState({ jobs: new Map([[id, { id, status } as Job]]) });
};

describe('PrAuditStatus — backfilling a fix job the job list never held', () => {
  it('asks the store for the fix job when it is not in the map', async () => {
    // An idle job is auto-archived, and list hydration excludes archived jobs —
    // so after a reload the very job a 'fixing' audit names can be missing.
    // Without this the reading is stuck at 'dispatched' forever and the user
    // never learns the session stopped.
    const ensureJob = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ jobs: new Map(), ensureJob } as never);
    render(<PrAuditStatus audit={audit({
      status: 'fixing', verdict: 'fail', jobId: 'job_archived',
      issues: [{ severity: 'major', title: 'x', detail: 'y' }],
    })} />);
    await waitFor(() => expect(ensureJob).toHaveBeenCalledWith('job_archived'));
  });

  it('does not ask for a job it already has', () => {
    const ensureJob = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ jobs: new Map([['job_1', { id: 'job_1', status: 'working' } as Job]]), ensureJob } as never);
    render(<PrAuditStatus audit={audit({
      status: 'fixing', verdict: 'fail', jobId: 'job_1',
      issues: [{ severity: 'major', title: 'x', detail: 'y' }],
    })} />);
    expect(ensureJob).not.toHaveBeenCalled();
  });

  it('does not go looking for a job when the audit is not a fix round', () => {
    const ensureJob = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ jobs: new Map(), ensureJob } as never);
    render(<PrAuditStatus audit={audit({ verdict: 'pass', jobId: 'job_1' })} />);
    expect(ensureJob).not.toHaveBeenCalled();
  });
});

describe('PrAuditStatus (compact chip indicator)', () => {
  it('renders nothing without an audit and without a pending auto-audit', () => {
    const { container } = render(<PrAuditStatus audit={undefined} pending={false} />);
    expect(container.firstChild).toBeNull();
  });

  it('shows an auto-audit pending hint when one is expected', () => {
    render(<PrAuditStatus audit={undefined} pending />);
    expect(screen.getByText('Auto-audit')).toBeTruthy();
  });

  it('shows an API audit as running, with nothing to click', () => {
    const { container } = render(<PrAuditStatus audit={audit({ status: 'running', verdict: null, summary: null })} />);
    // The Claude API engine is an HTTP call — there is no terminal behind it, so
    // the pill must not imply one is there to open.
    expect(screen.getByText('Auditing…')).toBeTruthy();
    expect(container.querySelector('button')).toBeNull();
  });

  it('offers the terminal when a coder CLI is running the review', () => {
    render(<PrAuditStatus audit={audit({
      status: 'running', verdict: null, summary: null,
      model: 'claude-cli:claude-sonnet-4-6', terminalSessionId: 'terminal-3', terminalAgentId: 'pr-audit:p1',
    })} />);
    // Same words as the API audit — the state being reported is the same. Only
    // the affordance differs, so that is what this asserts.
    expect(screen.getByText('Auditing…')).toBeTruthy();

    expect(screen.queryByTestId('audit-terminal')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('audit-terminal').textContent).toContain('terminal-3');
  });

  it('closes the terminal by itself when the audit settles and the session dies', () => {
    const running = audit({ status: 'running', verdict: null, summary: null, terminalSessionId: 'terminal-3' });
    const { rerender } = render(<PrAuditStatus audit={running} />);
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('audit-terminal')).toBeTruthy();

    // The PTY is destroyed the instant the CLI exits, which is the same instant
    // the verdict lands — leaving the modal open would show a dead session.
    rerender(<PrAuditStatus audit={audit({ verdict: 'pass' })} />);
    expect(screen.queryByTestId('audit-terminal')).toBeNull();
  });

  it('shows the passed state as an icon only (no label), with the full text in the tooltip', () => {
    const { container } = render(<PrAuditStatus audit={audit({ summary: null })} />);
    // The redundant "Audit passed" label is hidden — the shield-check icon carries it.
    expect(screen.queryByText('Audit passed')).toBeNull();
    expect(container.querySelector('svg')).toBeTruthy();
    expect(container.querySelector('[title="Audit passed"]')).toBeTruthy();
  });

  it('shows the issue count when the verdict fails', () => {
    render(<PrAuditStatus audit={audit({ verdict: 'fail', issues: [
      { severity: 'major', title: 'x', detail: 'y' },
      { severity: 'minor', title: 'z', detail: 'w' },
    ] })} />);
    expect(screen.getByText('2 issues')).toBeTruthy();
  });

  it('singularizes a single issue', () => {
    render(<PrAuditStatus audit={audit({ verdict: 'fail', issues: [
      { severity: 'critical', title: 'x', detail: 'y' },
    ] })} />);
    expect(screen.getByText('1 issue')).toBeTruthy();
  });

  it('reports a dispatched fix as SENT, not as work in progress, when no live job backs it', () => {
    // `status: 'fixing'` is a durable "we handed these findings to a coder" flag
    // with no heartbeat behind it. With no job in the store to corroborate it,
    // the badge must not claim the agent is working — that is the exact claim
    // that kept spinning at users whose coder session had already stopped.
    const { container } = render(<PrAuditStatus audit={audit({ status: 'fixing', verdict: 'fail', jobId: 'job_1', issues: [
      { severity: 'major', title: 'x', detail: 'y' },
    ] })} />);
    expect(screen.getByText('Fix sent')).toBeTruthy();
    expect(screen.queryByText('Fixing…')).toBeNull();
    expect(container.querySelector('[title*="re-runs when it finishes"]')).toBeTruthy();
  });

  it('claims "Fixing…" only while the dispatched job is genuinely running', () => {
    seedJob('job_1', 'working');
    render(<PrAuditStatus audit={audit({ status: 'fixing', verdict: 'fail', jobId: 'job_1', issues: [
      { severity: 'major', title: 'x', detail: 'y' },
    ] })} />);
    expect(screen.getByText('Fixing…')).toBeTruthy();
  });

  it('reads a job waiting on the user as not running, without waiting out the grace', () => {
    // The server leaves this round alone on purpose (it hasn't ended — it is
    // blocked on the user), so a spinner here would sit forever. It reads the
    // same as any other resting job: nothing is working the findings. And it
    // gets no dispatch grace — needs_help means the coder ran and stopped,
    // never that it hasn't spoken yet, so `updatedAt` is deliberately NOW.
    seedJob('job_1', 'needs_help');
    const { container } = render(<PrAuditStatus audit={audit({
      status: 'fixing', verdict: 'fail', jobId: 'job_1', updatedAt: Date.now(),
      issues: [{ severity: 'major', title: 'x', detail: 'y' }],
    })} />);
    expect(screen.getByText('Fix sent')).toBeTruthy();
    expect(container.querySelector("[title*=\"isn't running right now\"]")).toBeTruthy();
  });

  it('says the session is not running once a stopped coder is past the dispatch grace', () => {
    seedJob('job_1', 'idle');
    const { container } = render(<PrAuditStatus audit={audit({
      status: 'fixing', verdict: 'fail', jobId: 'job_1',
      updatedAt: Date.now() - FIX_DISPATCH_GRACE_MS - 1,
      issues: [{ severity: 'major', title: 'x', detail: 'y' }],
    })} />);
    expect(screen.getByText('Fix sent')).toBeTruthy();
    expect(container.querySelector("[title*=\"isn't running right now\"]")).toBeTruthy();
  });

  it('does not accuse a freshly dispatched fix of being stopped', () => {
    // JobActivityMonitor parks a reopened job at 'idle' within one 3s tick,
    // before the coder has produced any output — a healthy fix, not a dead one.
    seedJob('job_1', 'idle');
    const { container } = render(<PrAuditStatus audit={audit({
      status: 'fixing', verdict: 'fail', jobId: 'job_1', updatedAt: Date.now(),
      issues: [{ severity: 'major', title: 'x', detail: 'y' }],
    })} />);
    expect(container.querySelector("[title*=\"isn't running right now\"]")).toBeNull();
    expect(container.querySelector('[title*="re-runs when it finishes"]')).toBeTruthy();
  });
});

describe('PrAuditBadge fixing state (Pull Requests tab)', () => {
  it('reports the handoff and still opens the report on click', () => {
    const onOpen = vi.fn();
    render(<PrAuditBadge audit={audit({ status: 'fixing', verdict: 'fail', jobId: 'job_1', issues: [
      { severity: 'major', title: 'x', detail: 'y' },
    ] })} onOpen={onOpen} />);
    fireEvent.click(screen.getByText('Fix sent'));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('upgrades to "Fixing…" when the dispatched job is running — same words as every other surface', () => {
    seedJob('job_1', 'working');
    render(<PrAuditBadge audit={audit({ status: 'fixing', verdict: 'fail', jobId: 'job_1', issues: [
      { severity: 'major', title: 'x', detail: 'y' },
    ] })} onOpen={() => {}} />);
    expect(screen.getByText('Fixing…')).toBeTruthy();
  });
});

describe('PrAuditBadge auto-audit pending (Pull Requests tab)', () => {
  it('replaces the plain "Audit" button with an auto-audit pending affordance when a review is coming', () => {
    render(<PrAuditBadge audit={undefined} onOpen={() => {}} onRun={() => {}} autoAuditPending />);
    expect(screen.getByText('Auto-audit')).toBeTruthy();
  });

  it('pulses only while the review is genuinely pending', () => {
    const { container } = render(<PrAuditBadge audit={undefined} onOpen={() => {}} onRun={() => {}} autoAuditPending />);
    expect(container.querySelector('.animate-pulse')).toBeTruthy();
  });

  it('the pending affordance still triggers a manual run on click', () => {
    const onRun = vi.fn();
    render(<PrAuditBadge audit={undefined} onOpen={() => {}} onRun={onRun} autoAuditPending />);
    fireEvent.click(screen.getByText('Auto-audit'));
    expect(onRun).toHaveBeenCalledOnce();
  });

  // Clicking the pending badge used to fail the `autoAuditEnabled && !starting`
  // guard and drop through to the GREY manual button, so a click flashed
  // blue → grey → blue. It now holds the blue pill and swaps pulse for spinner.
  it('holds the blue pending pill (no colour jump) while a manual run starts', () => {
    const { container } = render(
      <PrAuditBadge audit={undefined} onOpen={() => {}} onRun={() => {}} autoAuditPending starting />,
    );
    expect(screen.getByText('Auto-audit')).toBeTruthy();
    expect(screen.queryByText('Audit')).toBeNull();
    expect(container.querySelector('.animate-pulse')).toBeNull();
    expect(container.querySelector('.animate-spin')).toBeTruthy();
  });

  it('falls back to the manual "Audit" button when no auto-audit is coming', () => {
    render(<PrAuditBadge audit={undefined} onOpen={() => {}} onRun={() => {}} />);
    expect(screen.getByText('Audit')).toBeTruthy();
    expect(screen.queryByText('Auto-audit')).toBeNull();
  });
});
