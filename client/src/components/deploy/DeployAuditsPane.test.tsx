// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { DeployAuditRun, DeployRecord } from '@runhq/server-protocol';

const canSignIn = vi.hoisted(() => ({ value: true }));
vi.mock('@runhq/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui')>()),
  useHasPermission: () => canSignIn.value,
}));
vi.mock('../TerminalViewport', () => ({ TerminalViewport: () => null }));
vi.mock('../ClaudeLoginPanel', () => ({ ClaudeLoginPanel: () => <div data-testid="claude-login-panel" /> }));
vi.mock('../CodexLoginPanel', () => ({ CodexLoginPanel: () => <div data-testid="codex-login-panel" /> }));

import { DeployAuditsPane } from './DeployAuditsPane';

const AUDIT = (over: Partial<DeployAuditRun> = {}): DeployAuditRun => ({
  auditId: 'daud_sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes',
  outcome: 'error', startedAt: 1, finishedAt: 2, error: 'claude failed: Failed to authenticate', ...over,
});
const RECORD = (audit: DeployAuditRun): DeployRecord => ({
  id: 'drun_1', projectId: 'p1', environmentId: 'stg', environmentName: 'staging', branch: 'main',
  outcome: 'failure', startedAt: 0, finishedAt: 3, audits: [audit],
} as unknown as DeployRecord);

const renderPane = (audit: DeployAuditRun, onRedeploy?: (r: DeployRecord) => void) =>
  render(
    <DeployAuditsPane record={RECORD(audit)} isActive now={10} filedTickets={{}} onStartFixJob={vi.fn()} onRedeploy={onRedeploy} />,
  );

afterEach(() => { cleanup(); canSignIn.value = true; });

describe('DeployAuditsPane — an audit that could not run', () => {
  it('offers to sign in the coder it needed, in place, and to deploy again', () => {
    const onRedeploy = vi.fn();
    renderPane(AUDIT({ signInNeeded: 'claude' }), onRedeploy);

    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Claude' }));
    expect(screen.getByRole('dialog', { name: 'Sign in to Claude' })).toBeTruthy();
    expect(screen.getByTestId('claude-login-panel')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Deploy again' }));
    expect(onRedeploy).toHaveBeenCalledWith(expect.objectContaining({ id: 'drun_1' }));
  });

  it('names the coder that needs signing in', () => {
    renderPane(AUDIT({ signInNeeded: 'codex' }), vi.fn());
    expect(screen.getByRole('button', { name: 'Sign in to Codex' })).toBeTruthy();
  });

  it('offers only deploying again when sign-in is not the cause, or the viewer may not sign in', () => {
    renderPane(AUDIT({ error: 'claude timed out after 1800s', signInNeeded: null }), vi.fn());
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Deploy again' })).toBeTruthy();
    cleanup();

    canSignIn.value = false;
    renderPane(AUDIT({ signInNeeded: 'claude' }), vi.fn());
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull();
  });

  it('offers no deploy without a way to start one, and nothing on an audit that answered', () => {
    renderPane(AUDIT({ signInNeeded: 'claude' }));
    expect(screen.queryByRole('button', { name: 'Deploy again' })).toBeNull();
    cleanup();

    renderPane(AUDIT({ outcome: 'passed', error: null, signInNeeded: null }), vi.fn());
    expect(screen.queryByRole('button', { name: /Sign in|Deploy again/ })).toBeNull();
  });
});

const JOB_RECORD = (audit: DeployAuditRun, over: Partial<DeployRecord> = {}): DeployRecord => ({
  id: 'drun_2', projectId: 'p1', environmentId: 'prod', environmentName: 'production', branch: 'main',
  outcome: 'running', phase: 'auditing', terminalId: 'term_deploy', startedAt: 0, audits: [audit], ...over,
} as unknown as DeployRecord);

describe('DeployAuditsPane — an audit that did not review everything', () => {
  it('says what was not reviewed and never "No findings."', () => {
    renderPane(AUDIT({
      outcome: 'incomplete', error: null, summary: 'Reviewed the API routes.',
      coverage: { complete: false, notReviewed: 'client/ and server/src/services — out of time' },
    }));
    expect(screen.getByTestId('deploy-audit-outcome-daud_sec').textContent).toBe('Incomplete');
    expect(screen.getByTestId('deploy-audit-not-reviewed-daud_sec').textContent)
      .toBe('Not reviewed: client/ and server/src/services — out of time');
    expect(screen.queryByText('No findings.')).toBeNull();
  });

  it('a gating one offers to deploy again; a report-only one, which stopped nothing, does not', () => {
    const onRedeploy = vi.fn();
    const incomplete = AUDIT({ outcome: 'incomplete', error: null, coverage: { complete: false, notReviewed: 'package-lock.json advisories' } });
    renderPane(incomplete, onRedeploy);
    fireEvent.click(screen.getByRole('button', { name: 'Deploy again' }));
    expect(onRedeploy).toHaveBeenCalledTimes(1);
    cleanup();
    renderPane({ ...incomplete, blockAt: null }, onRedeploy);
    expect(screen.queryByRole('button', { name: 'Deploy again' })).toBeNull();
  });

  it('keeps "No findings." for a pass, with no coverage line', () => {
    renderPane(AUDIT({ outcome: 'passed', error: null, coverage: { complete: true, notReviewed: null } }));
    expect(screen.getByText('No findings.')).toBeTruthy();
    expect(screen.queryByTestId('deploy-audit-not-reviewed-daud_sec')).toBeNull();
  });
});

describe('DeployAuditsPane — an audit done by a job', () => {
  const running = AUDIT({ scope: 'project', outcome: 'running', finishedAt: null, error: null, jobId: 'job_42', terminalId: null });

  it('while it runs: a card with the job status and Open job, never a terminal', () => {
    const onOpenJob = vi.fn();
    render(
      <DeployAuditsPane record={JOB_RECORD(running)} isActive now={61_001} filedTickets={{}} onStartFixJob={vi.fn()} onOpenJob={onOpenJob} />,
    );
    expect(screen.queryByTestId('deploy-audits-live')).toBeNull();
    expect(screen.getByTestId('deploy-audits-pane')).toBeTruthy();
    expect(screen.getByTestId('deploy-audit-job-status-daud_sec').textContent)
      .toBe('Auditing in a job · the deploy waits for its report');
    fireEvent.click(screen.getByRole('button', { name: 'Open job' }));
    expect(onOpenJob).toHaveBeenCalledWith('job_42');
  });

  it('says when the job reviews the deploy\'s changes rather than the whole project', () => {
    render(
      <DeployAuditsPane
        record={JOB_RECORD({ ...running, scope: 'changes', jobChanges: { fromSha: 'a', toSha: 'b' } })}
        isActive now={10} filedTickets={{}} onStartFixJob={vi.fn()} onOpenJob={vi.fn()}
      />,
    );
    expect(screen.getByTestId('deploy-audit-job-status-daud_sec').textContent)
      .toBe('Reviewing the changes in a job · the deploy waits for its report');
  });

  it('says the deploy does not wait for a report-only one', () => {
    render(
      <DeployAuditsPane
        record={JOB_RECORD({ ...running, blockAt: null }, { outcome: 'success', phase: undefined, terminalId: null, finishedAt: 5 })}
        isActive now={10} filedTickets={{}} onStartFixJob={vi.fn()} onOpenJob={vi.fn()}
      />,
    );
    expect(screen.getByTestId('deploy-audit-job-status-daud_sec').textContent)
      .toBe('Auditing in a job · the deploy does not wait');
  });

  it('lists a running job beside a live inline audit with its own Open job', () => {
    const inline = AUDIT({ auditId: 'daud_perf', name: 'Performance', outcome: 'running', finishedAt: null, error: null, terminalId: 'term_deploy' });
    const onOpenJob = vi.fn();
    render(
      <DeployAuditsPane
        record={JOB_RECORD({ ...running, blockAt: null }, { audits: [{ ...running, blockAt: null }, inline] } as Partial<DeployRecord>)}
        isActive now={10} filedTickets={{}} onStartFixJob={vi.fn()} onOpenJob={onOpenJob}
      />,
    );
    expect(screen.getByTestId('deploy-audits-live')).toBeTruthy();
    fireEvent.click(screen.getByTestId('deploy-audit-open-job-daud_sec'));
    expect(onOpenJob).toHaveBeenCalledWith('job_42');
    expect(screen.queryByTestId('deploy-audit-open-job-daud_perf')).toBeNull();
  });

  it('once reported after the deploy ended: the result, a note saying so, and Open job still there', () => {
    render(
      <DeployAuditsPane
        record={JOB_RECORD(
          { ...running, blockAt: null, outcome: 'passed', finishedAt: 9_000, reportedAt: 9_000, coverage: { complete: true, notReviewed: null } },
          { outcome: 'success', phase: undefined, terminalId: null, finishedAt: 4_000 },
        )}
        isActive now={10_000} filedTickets={{}} onStartFixJob={vi.fn()} onOpenJob={vi.fn()}
      />,
    );
    expect(screen.getByTestId('deploy-audit-reported-late-daud_sec').textContent).toBe('Reported after this deploy ended');
    expect(screen.queryByTestId('deploy-audit-job-status-daud_sec')).toBeNull();
    expect(screen.getByRole('button', { name: 'Open job' })).toBeTruthy();
    expect(screen.getByText('No findings.')).toBeTruthy();
  });

  it('no late note when the deploy waited for the report', () => {
    render(
      <DeployAuditsPane
        record={JOB_RECORD(
          { ...running, outcome: 'passed', finishedAt: 3_000, reportedAt: 3_000 },
          { outcome: 'success', phase: undefined, terminalId: null, finishedAt: 4_000 },
        )}
        isActive now={10_000} filedTickets={{}} onStartFixJob={vi.fn()} onOpenJob={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('deploy-audit-reported-late-daud_sec')).toBeNull();
  });
});
