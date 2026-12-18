// @vitest-environment jsdom
/**
 * Switching a job's coder — Claude Code ⇄ Codex.
 *
 * The report: "currently I have to start a new job if I want a new agent
 * like Codex instead of Claude Code (when Claude Code is rate limited)".
 * Confirming stops the running coder and continues the SAME job (worktree,
 * branch, chat) with the other one. The way in is the composer's coder chip
 * (ClaudeCodeViewport; its width rule is pinned in
 * ClaudeCodeViewport.composerWidth.test) — the job header's [⋯] menu no
 * longer repeats it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CODER_SWITCH_STARTS_FROM, type Job, type Todo } from '@runhq/server-protocol';
import { useConnectionStore, useAgentStore, useInstanceStore, useJobStore } from '@runhq/ui';
import { JobHeader, JobHeaderActions } from './JobView';
import { SwitchCoderModal } from './SwitchCoderModal';
import { openJobHeaderMenu } from '../test/jobHeaderMenu';

vi.mock('./JobPreviewControl', () => ({
  JobPreviewControl: () => null,
  jobPreviewAvailable: () => false,
}));
vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link: null,
    loading: false,
    fetchPrAudits: vi.fn(),
    mergePullRequest: vi.fn(),
    requestConflictResolution: vi.fn(),
    requestBaseSync: vi.fn(),
    requestAuditFix: vi.fn(),
  }),
}));
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: () => ({
    pr: null, markMerged: vi.fn(), mergedIntoBase: false, mergedIntoBaseAt: null, conflictsWithBase: false,
    ahead: 0, statusLoading: false, mergeControlsReady: true, refresh: vi.fn(), probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, loaded: true, refresh: vi.fn() }) }));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));
vi.mock('../stores/todoStore', () => ({
  useTodoStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ requestViewTask: vi.fn() }),
    { getState: () => ({ requestViewTask: vi.fn() }) },
  ),
}));

const baseJob = {
  id: 'job_1',
  projectId: 'proj_1',
  channelId: 'chan_1',
  name: 'make things clickable in chat',
  status: 'needs_help',
  statusSummary: 'Claude Code hit its usage limit',
  createdAt: Date.now() - 3600_000,
} as unknown as Job;

const todo = { id: 'todo_1', channelId: 'chan_1', title: 'make things clickable in chat', status: 'in_progress' } as unknown as Todo;

let appRoot: HTMLElement;
const switchCoder = vi.fn();

/** The dialog as the job's host mounts it: Claude Code → Codex unless said otherwise. */
const openDialog = (job: Job = baseJob, from: 'claude' | 'codex' = 'claude') => {
  const to = from === 'claude' ? 'codex' : 'claude';
  render(
    <SwitchCoderModal jobId={job.id} from={from} to={to} willStart={CODER_SWITCH_STARTS_FROM.has(job.status)} onClose={onClose} />,
    { container: appRoot },
  );
};
let onClose: ReturnType<typeof vi.fn>;

beforeEach(() => {
  appRoot = document.createElement('div');
  appRoot.id = 'root';
  document.body.appendChild(appRoot);
  switchCoder.mockReset();
  onClose = vi.fn();
  (window as unknown as { server: unknown }).server = { jobs: { switchCoder } };
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  useAgentStore.setState({ conversations: new Map() } as never);
  useJobStore.setState({ jobs: new Map([[baseJob.id, baseJob]]) } as never);
  useInstanceStore.getState().hydrate([], { chan_1: { label: 'terminal_1', kind: 'claude' } });
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
});
afterEach(() => { cleanup(); appRoot.remove(); useInstanceStore.getState().clearAll(); });

describe('the job header', () => {
  it('does not repeat the switch — the composer\'s coder chip is its way in', () => {
    render(
      <MemoryRouter>
        <JobHeader job={baseJob} onClose={() => {}} actions={<JobHeaderActions job={baseJob} todo={todo} channelId="chan_1" />} />
      </MemoryRouter>,
      { container: appRoot },
    );
    const menu = openJobHeaderMenu();
    expect(within(menu).queryByRole('button', { name: /Switch coder/ })).toBeNull();
  });
});

describe('confirming the switch', () => {
  it('spells out what happens, then asks the server for the SAME job on the other coder', async () => {
    switchCoder.mockResolvedValue({
      job: { ...baseJob, status: 'idle', statusSummary: 'Switching to Codex…' },
      from: 'claude', to: 'codex', coder: { kind: 'codex', resumes: false }, started: true, runId: 'run_1', stopped: ['claude'],
    });
    openDialog();

    const dialog = screen.getByTestId('switch-coder-dialog');
    expect(within(dialog).getByRole('heading', { name: 'Switch this job to Codex?' })).toBeTruthy();
    // Not a handover of the conversation — said before the person agrees.
    expect(dialog.textContent).toMatch(/Claude Code will be stopped/);
    expect(dialog.textContent).toMatch(/same worktree/);
    expect(dialog.textContent).toMatch(/cannot read Claude Code's conversation/);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch to Codex' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(switchCoder).toHaveBeenCalledWith('job_1', 'codex');
    // The store row carries the answer straight away (the broadcast confirms it).
    expect(useJobStore.getState().jobs.get('job_1')?.status).toBe('idle');
  });

  it('keeps the dialog open with the server\'s reason when the switch is refused', async () => {
    switchCoder.mockResolvedValue({ error: 'Codex is not signed in on this server', code: 'not_logged_in' });
    openDialog();
    fireEvent.click(within(screen.getByTestId('switch-coder-dialog')).getByRole('button', { name: 'Switch to Codex' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Codex is not signed in on this server');
    expect(screen.getByTestId('switch-coder-dialog')).toBeTruthy();
    // Nothing changed on the job.
    expect(useJobStore.getState().jobs.get('job_1')?.status).toBe('needs_help');
  });

  it('tells a finished job\'s owner the new coder waits for the next Run or message', () => {
    openDialog({ ...baseJob, status: 'completed', statusSummary: 'Task complete' } as Job);
    expect(screen.getByTestId('switch-coder-dialog').textContent).toMatch(/next time this job is run or messaged/);
  });

  it('…and a queued job\'s owner the same — the server does not start a queued job either', () => {
    openDialog({ ...baseJob, status: 'queued', statusSummary: 'Waiting for room' } as Job);
    const dialog = screen.getByTestId('switch-coder-dialog');
    expect(dialog.textContent).toMatch(/next time this job is run or messaged/);
    expect(dialog.textContent).not.toMatch(/starts on the task/);
  });

  it('says so when the switch went through but nothing started, instead of closing as if it had', async () => {
    switchCoder.mockResolvedValue({
      job: { ...baseJob, status: 'idle', statusSummary: 'Switched to Codex — press Run to start it' },
      from: 'claude', to: 'codex', coder: { kind: 'codex', resumes: false }, started: false, runId: null, stopped: ['claude'],
    });
    openDialog();
    fireEvent.click(within(screen.getByTestId('switch-coder-dialog')).getByRole('button', { name: 'Switch to Codex' }));

    expect((await screen.findByRole('status')).textContent).toMatch(/not running yet/);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('warns that the coder launch command is reset', () => {
    openDialog();
    expect(screen.getByTestId('switch-coder-dialog').textContent).toMatch(/launch command is reset to Codex/);
  });

  it('Enter on the Cancel button cancels — it does not switch', () => {
    openDialog();
    const cancel = within(screen.getByTestId('switch-coder-dialog')).getByRole('button', { name: 'Cancel' });
    cancel.focus();
    fireEvent.keyDown(cancel, { key: 'Enter' });
    // A real Enter on a focused button is a click; the dialog must not have
    // intercepted it on the way up and fired the switch.
    fireEvent.click(cancel);
    expect(switchCoder).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('cancels without asking the server', () => {
    openDialog();
    fireEvent.click(within(screen.getByTestId('switch-coder-dialog')).getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(switchCoder).not.toHaveBeenCalled();
  });
});
