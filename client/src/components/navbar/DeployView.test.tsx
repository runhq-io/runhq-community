// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type { DeployRecord, Project } from '@runhq/server-protocol';

// Only the two navigation singletons DeployView pokes at are stubbed. Everything
// this view actually reads state from — the deploy state machine
// (`useDeployPanel`), the "fix this" button rules (`useDeployTicketFiling`), the
// channel store it resolves the todo channel from, the job store whose New job
// dialog it opens, and the todo store — is the REAL module. Those are the
// things under test, and `useDeployTicketFiling` reaches the stores through
// @runhq/ui's own internal imports, which a mock of the '@runhq/ui' specifier
// would not intercept anyway: stubbing them here would have tested the stub.
vi.mock('@runhq/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui')>()),
  useAppStore: { getState: () => ({ setProjectSettingsSection: vi.fn() }) },
  useTabStore: { getState: () => ({ selectTab: vi.fn() }) },
}));
// TerminalViewport renders its live terminal id so re-attach is observable.
vi.mock('../TerminalViewport', () => ({
  TerminalViewport: ({ terminalId }: { terminalId: string }) => <div data-testid="terminal">{terminalId}</div>,
}));

import { useChannelStore, useJobStore, useTodoStore, type NewJobSeed } from '@runhq/ui';
import { DeployView } from './DeployView';
import { installViewportMatchMedia, type ViewportMatchMedia } from '@/test/viewportMatchMedia';

// DeployView mounts `useIsMobile` (its master-detail collapses to one pane at a
// time below `lg`), and jsdom ships no `matchMedia`. The default width keeps
// every test in this file on the wide, two-pane layout; the narrow behaviour
// has its own suite in DeployView.responsive.test.tsx.
let viewport: ViewportMatchMedia;
beforeEach(() => { viewport = installViewportMatchMedia(1280); });
afterEach(() => viewport.restore());

// Seeded into the real todo store so DeployView's filing path runs end to end.
const mockCreateTodo = vi.fn<(input: any) => Promise<string | null>>();
// What "View ticket" asks the host for: the ticket opened in the Jobs tool, on its job.
const mockOpenTicket = vi.fn<(todoId: string) => void>();
// The project's channels, as the real channel store holds them.
const channelsRef = { current: [{ id: 'chan_todo', type: 'todo' }] as Array<{ id: string; type: string }> };
const seedChannels = () => {
  useChannelStore.setState({
    channels: new Map(
      channelsRef.current.map((c) => [c.id, { ...c, name: c.id, projectId: 'p1' } as any]),
    ),
  });
};

const ENV = { id: 'e1', name: 'prod', branch: 'main', testCommand: 'npm test', command: 'deploy', onDeploySuccess: 'none' };
const project = (): Project => ({ id: 'p1', deployConfig: { environments: [ENV] } } as any);

const FAILED: DeployRecord = {
  id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
  startedAt: 1, finishedAt: 2, outcome: 'failure', exitCode: 1, phase: 'testing', testOutcome: 'failed',
  testLogTail: 'FAIL a.ts',
  testReport: { summary: '1 test failed', failingTests: [{ name: 'adds', file: 'a.ts', error: 'expected 2' }], parseConfidence: 'low' },
} as any;

let onUpdateHandler: ((e: { projectId: string; record: DeployRecord }) => void) | null = null;
// The server's "remember this ticket on the run" write.
const mockLinkTicket = vi.fn<(projectId: string, recordId: string, kind: string, todoId: string) => Promise<DeployRecord>>();

function installServer(
  history: DeployRecord[],
  pending: unknown = null,
  trigger: (...args: unknown[]) => Promise<DeployRecord> = vi.fn(),
) {
  onUpdateHandler = null;
  mockLinkTicket.mockReset();
  mockLinkTicket.mockImplementation(async (_p, recordId) => history.find((r) => r.id === recordId)!);
  (window as any).server = {
    deploy: {
      history: () => Promise.resolve(history),
      pending: () => Promise.resolve(pending),
      trigger,
      linkTicket: mockLinkTicket,
      onUpdate: (cb: any) => { onUpdateHandler = cb; return () => {}; },
    },
  };
}

// A finished record with a real test phase that failed (deploy blocked).
const failedTestRecord = (over: Partial<DeployRecord> = {}): DeployRecord => ({ ...FAILED, ...over } as DeployRecord);
// A finished success record; pass `testOutcome: 'skipped'` for a force/no-test run.
const successRecord = (over: Partial<DeployRecord> = {}): DeployRecord => ({
  id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
  startedAt: 1, finishedAt: 2, outcome: 'success', exitCode: 0, phase: 'deploying', logTail: 'built ok',
  ...over,
} as DeployRecord);
// A running deploy; override `phase` for the test vs. deploy phase.
const runningRecord = (over: Partial<DeployRecord> = {}): DeployRecord => ({
  id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
  startedAt: 1, outcome: 'running', terminalId: 'term1', phase: 'deploying',
  ...over,
} as DeployRecord);

const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

// The New job dialog the "Start job to fix …" buttons open (QuickTaskModal,
// mounted by ServerPage), read from the job store that drives it.
const newJobDialog = () => {
  const { quickTaskProjectId, quickTaskSeed } = useJobStore.getState();
  return quickTaskProjectId ? { projectId: quickTaskProjectId, seed: quickTaskSeed as NewJobSeed } : null;
};
const closeNewJobDialog = () => act(() => { useJobStore.getState().setQuickTaskProjectId(null); });
// What the dialog's Start does once it has filed the task.
const dialogFiles = (todoId: string) => act(() => { newJobDialog()!.seed.onTaskFiled!(todoId); });

describe('DeployView — test failure panel', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    mockCreateTodo.mockReset();
    mockCreateTodo.mockResolvedValue('todo_1');
    mockOpenTicket.mockClear();
    channelsRef.current = [{ id: 'chan_todo', type: 'todo' }];
    seedChannels();
    useTodoStore.setState({ createTodo: mockCreateTodo as any, todos: new Map(), todoIndex: null });
    useJobStore.getState().setQuickTaskProjectId(null);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });

  it('renders the parsed report and opens the New job dialog pre-filled with the fix brief', async () => {
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    const panel = byId('deploy-test-failure-panel');
    expect(panel).toBeTruthy();
    expect(panel!.textContent).toContain('1 test failed');
    expect(panel!.textContent).toContain('adds');

    const btn = byId('deploy-fix-failures')!;
    expect(btn.textContent).toContain('Start job to fix failures');
    click(btn);
    const dialog = newJobDialog();
    expect(dialog).not.toBeNull();
    expect(dialog!.projectId).toBe('p1');
    expect(dialog!.seed.title).toMatch(/prod/);
    expect(dialog!.seed.description).toContain('adds');
  });

  it('starts the job through the New job dialog — it neither files a task itself nor opens the task viewer', async () => {
    // The reported bug: the click filed a task and opened it in the task
    // viewer to put an agent on it — an older, second way to start a job. The New
    // job dialog is the one way: it files the task when the person presses Start.
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-fix-failures')!);
    await tick();
    expect(newJobDialog()).not.toBeNull();
    expect(mockCreateTodo).not.toHaveBeenCalled();
    expect(mockOpenTicket).not.toHaveBeenCalled();
  });

  it('closing the dialog without starting leaves the button as it was', async () => {
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-fix-failures')!);
    closeNewJobDialog();
    await tick();
    expect(byId('deploy-fix-failures')!.textContent).toContain('Start job to fix failures');
    expect(mockLinkTicket).not.toHaveBeenCalled();
  });

  it('turns the button into a way back to the task the dialog filed, and never starts a second job', async () => {
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-fix-failures')!);
    dialogFiles('todo_1');
    closeNewJobDialog();
    await tick();

    const btn = byId('deploy-fix-failures')!;
    expect(btn.textContent).toContain('View ticket');
    click(btn);
    await tick();
    expect(mockOpenTicket).toHaveBeenCalledWith('todo_1');
    expect(newJobDialog()).toBeNull();
  });

  it('remembers the filed task on the run, so the next visit shows it', async () => {
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-fix-failures')!);
    dialogFiles('todo_1');
    await tick();
    expect(mockLinkTicket).toHaveBeenCalledWith('p1', 'd1', 'fix', 'todo_1');
  });

  it('links the task to the run it was started from, even after the operator moved on', async () => {
    installServer([FAILED, failedTestRecord({ id: 'd2' })]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-fix-failures')!);
    const { seed } = newJobDialog()!;
    closeNewJobDialog();
    click(byId('deploy-row-d2')!);
    await tick();
    act(() => { seed.onTaskFiled!('todo_d1'); });
    await tick();

    expect(mockLinkTicket).toHaveBeenCalledWith('p1', 'd1', 'fix', 'todo_d1');
    // The run on screen is not claimed by another run's task.
    expect(byId('deploy-fix-failures')!.textContent).toContain('Start job to fix failures');
  });

  it('opens the ticket a run already has instead of offering another job', async () => {
    // A later visit (reload, another device): the link lives on the record.
    installServer([failedTestRecord({ filedTickets: { fix: 'todo_old' } })]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    const btn = byId('deploy-fix-failures') as HTMLButtonElement;
    expect(btn.textContent).toContain('View ticket');
    expect(btn.disabled).toBe(false);
    // Only the button that filed it changes.
    expect(byId('deploy-improve-output')!.textContent).toContain('Improve test output');

    click(btn);
    await tick();
    expect(mockOpenTicket).toHaveBeenCalledWith('todo_old');
    expect(newJobDialog()).toBeNull();
  });

  it('keeps showing an archived ticket the task list has not loaded', async () => {
    // Archived tickets are left out of the lean task list — that is not deletion.
    useTodoStore.setState({ todos: new Map(), todoIndex: new Map() });
    installServer([failedTestRecord({ filedTickets: { fix: 'todo_archived' } })]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-fix-failures')!);
    await tick();
    expect(byId('deploy-fix-failures')!.textContent).toContain('View ticket');
    expect(mockOpenTicket).toHaveBeenCalledWith('todo_archived');
    expect(newJobDialog()).toBeNull();
  });

  it('offers a job again once the server forgets a deleted ticket', async () => {
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-fix-failures')!);
    dialogFiles('todo_1');
    closeNewJobDialog();
    await tick();
    // The server confirms the link...
    await act(async () => { onUpdateHandler!({ projectId: 'p1', record: failedTestRecord({ filedTickets: { fix: 'todo_1' } }) }); });
    await tick();
    expect(byId('deploy-fix-failures')!.textContent).toContain('View ticket');
    // ...then the ticket is deleted and the server clears it. The panel's own
    // memory of filing it must not mask that.
    await act(async () => { onUpdateHandler!({ projectId: 'p1', record: failedTestRecord({ filedTickets: {} }) }); });
    await tick();
    expect(byId('deploy-fix-failures')!.textContent).toContain('Start job to fix failures');
  });

  it('shows a ticket filed from another device as soon as the run update arrives', async () => {
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();
    expect(byId('deploy-fix-failures')!.textContent).toContain('Start job');

    await act(async () => { onUpdateHandler!({ projectId: 'p1', record: failedTestRecord({ filedTickets: { fix: 'todo_remote' } }) }); });
    await tick();
    expect(byId('deploy-fix-failures')!.textContent).toContain('View ticket');
  });

  it('files the improve-output job under its own button, not the fix button', async () => {
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-improve-output')!);
    expect(newJobDialog()!.seed.title).toBe('Improve test output for prod deploys');
    dialogFiles('todo_improve');
    closeNewJobDialog();
    await tick();
    expect(mockLinkTicket).toHaveBeenCalledWith('p1', 'd1', 'improve', 'todo_improve');

    expect(byId('deploy-fix-failures')!.textContent).toContain('Start job to fix failures');
    click(byId('deploy-improve-output')!);
    await tick();
    expect(mockOpenTicket).toHaveBeenCalledWith('todo_improve');
    expect(newJobDialog()).toBeNull();
  });

  it('emphasizes "improve test output" on low parse confidence', async () => {
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();
    expect(byId('deploy-improve-output')!.className).toMatch(/bg-amber/);
  });

  it('does not emphasize "improve test output" on high confidence', async () => {
    installServer([{ ...FAILED, testReport: { ...FAILED.testReport!, parseConfidence: 'high' } } as DeployRecord]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();
    expect(byId('deploy-improve-output')!.className).not.toMatch(/bg-amber/);
  });

  it('shows the analyzing state while the report is pending', async () => {
    installServer([{ ...FAILED, testReport: null, testReportPending: true } as DeployRecord]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();
    expect(byId('deploy-test-analyzing')).toBeTruthy();
  });

  it('starts the fix job even when this client holds no ticket list for the project', async () => {
    // The reported bug: both buttons were disabled with "This project has no
    // todo channel to file the ticket in" whenever this client's channel store
    // lacked the project's list, though the workspace had it. The ticket is
    // filed by project; the workspace picks the list.
    channelsRef.current = [{ id: 'chan_chat', type: 'chat' }];
    seedChannels();
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    const fix = byId('deploy-fix-failures') as HTMLButtonElement;
    const improve = byId('deploy-improve-output') as HTMLButtonElement;
    expect(fix.disabled).toBe(false);
    expect(improve.disabled).toBe(false);
    expect(container.innerHTML).not.toMatch(/todo channel/i);

    click(fix);
    expect(newJobDialog()?.projectId).toBe('p1');
    closeNewJobDialog();
    click(improve);
    expect(newJobDialog()?.seed.title).toMatch(/Improve test output/);
  });

  it('copies the failure details to the clipboard without filing a ticket', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-copy-failures')!);
    await tick();

    // Same content the fix ticket would carry — context line, parsed report, log tail.
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied).toContain('prod');
    expect(copied).toContain('1 test failed');
    expect(copied).toContain('adds');
    expect(copied).toContain('expected 2');
    expect(copied).toContain('FAIL a.ts');
    // Copy is an alternative to filing — no ticket gets created.
    expect(mockCreateTodo).not.toHaveBeenCalled();
    // Transient confirmation so the operator knows the copy landed.
    expect(byId('deploy-copy-failures')!.textContent).toContain('Copied');
  });

  it('keeps the copy button usable when this client holds no ticket list', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    channelsRef.current = [{ id: 'chan_chat', type: 'chat' }];
    seedChannels();
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    const copyBtn = byId('deploy-copy-failures') as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(false);
    click(copyBtn);
    await tick();
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it('shows no Copied confirmation when the clipboard is unavailable', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    installServer([FAILED]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-copy-failures')!);
    await tick();
    expect(byId('deploy-copy-failures')!.textContent).not.toContain('Copied');
  });

  it('re-attaches the terminal when a watched run switches phase (test → deploy)', async () => {
    const RUNNING: DeployRecord = {
      id: 'd2', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: 5, outcome: 'running', phase: 'testing', terminalId: 'term1', testOutcome: undefined,
    } as any;
    installServer([RUNNING]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin={false} onOpenTicket={mockOpenTicket} />); });
    await tick();
    expect(byId('terminal')!.textContent).toBe('term1');

    // Phase transition: same run, still running, new deploy-phase terminal.
    await act(async () => {
      onUpdateHandler?.({ projectId: 'p1', record: { ...RUNNING, phase: 'deploying', terminalId: 'term2', testOutcome: 'passed' } });
    });
    expect(byId('terminal')!.textContent).toBe('term2');
  });
});

describe('DeployView — Tests / Deploy / Tickets tabs', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    mockCreateTodo.mockClear();
    channelsRef.current = [{ id: 'chan_todo', type: 'todo' }];
    seedChannels();
    useTodoStore.setState({ createTodo: mockCreateTodo as any, todos: new Map(), todoIndex: null });
    useJobStore.getState().setQuickTaskProjectId(null);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  // Smallest (deepest) element whose text matches — mirrors testing-library's getByText.
  const findByText = (re: RegExp): HTMLElement | null => {
    const matches = (Array.from(container.querySelectorAll('*')) as HTMLElement[])
      .filter((el) => re.test((el.textContent || '').trim()));
    matches.sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length);
    return matches[0] ?? null;
  };
  const findButton = (re: RegExp): HTMLButtonElement | null =>
    (Array.from(container.querySelectorAll('button')) as HTMLButtonElement[])
      .find((b) => re.test((b.textContent || '').trim())) ?? null;

  it('shows Tests and Deploy tabs for a test-gated failed deploy, with actions under Tests', async () => {
    installServer([failedTestRecord()]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();

    click(findButton(/^tests/i)!);
    await tick();
    expect(byId('deploy-fix-failures')).toBeTruthy();
    expect(byId('deploy-improve-output')).toBeTruthy();
  });

  it('serializes per environment: a run in one env does not disable Deploy for another', async () => {
    const twoEnv = { id: 'p1', deployConfig: { environments: [
      { id: 'e1', name: 'prod', branch: 'main', command: 'deploy' },
      { id: 'e2', name: 'staging', branch: 'develop', command: 'deploy' },
    ] } } as unknown as Project;
    // A deploy is running for e1 (prod); e1 is the default-selected env.
    installServer([runningRecord({ id: 'dprod', environmentId: 'e1', environmentName: 'prod' })]);
    await act(async () => { root.render(<DeployView project={twoEnv} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    // The live run opens first; the launcher is the pinned Deploy row.
    click(byId('deploy-row-pending')!);
    await tick();

    // Same env as the running deploy → the button queues behind it instead.
    expect(findButton(/^deploy to prod$/i)).toBeNull();
    expect((findButton(/^queue deploy to prod$/i) as HTMLButtonElement).disabled).toBe(false);
    expect(byId('deploy-launcher-running')).toBeTruthy();

    // Pick staging (a DIFFERENT env) → Deploy is enabled: a production run
    // must not block a staging deploy.
    const select = byId('deploy-env-select') as HTMLSelectElement;
    await act(async () => {
      select.value = 'e2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await tick();
    expect((findButton(/^deploy to staging$/i) as HTMLButtonElement).disabled).toBe(false);
  });

  it('queues a deploy behind the running one, with the ticked steps, and shows it with a Cancel', async () => {
    installServer([runningRecord({ id: 'drun' })]);
    const queued = { environmentId: 'e1', queuedAt: 5, queuedBy: { userId: 'u2', userName: 'Pat' }, skipTests: true, auditIds: [] };
    const queue = vi.fn(async () => ({ ...project(), queuedDeploys: [queued] }));
    const cancelQueued = vi.fn(async () => ({ ...project(), queuedDeploys: [] }));
    Object.assign((window as any).server.deploy, { queue, cancelQueued });
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-pending')!);
    await tick();

    // Untick Tests, then queue: the queued run skips them, exactly as ticked.
    click(byId('deploy-step-tests')!);
    await tick();
    click(findButton(/^queue deploy to prod$/i)!);
    await tick();
    expect(queue).toHaveBeenCalledWith('p1', 'e1', { skipTests: true, auditIds: [] });

    // The project now carries it: one per environment, so the button is spent.
    await act(async () => { root.render(<DeployView project={{ ...project(), queuedDeploys: [queued] }} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    expect(byId('deploy-launcher-queued')!.textContent).toMatch(/Queued.*Deploys next, when this one ends · Pat/);
    expect((findButton(/^deploy to prod queued$/i) as HTMLButtonElement).disabled).toBe(true);

    click(byId('deploy-queued-cancel')!);
    await tick();
    expect(cancelQueued).toHaveBeenCalledWith('p1', 'e1');
  });

  it('defaults to Deploy (the failure log) when tests passed but the deploy command failed', async () => {
    // Tests passed, then the deploy command itself failed — the operator needs the
    // deploy failure log, NOT the green "Tests passed" panel.
    installServer([successRecord({ outcome: 'failure', exitCode: 1, testOutcome: 'passed', phase: 'deploying', logTail: 'deploy exploded' })]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();

    // Lands on Deploy: the deploy failure log is visible, the Tests-passed panel is not.
    expect(findByText(/deploy exploded/)).toBeTruthy();
    expect(findByText(/tests passed/i)).toBeNull();
    // The Tests tab is still offered (there WAS a test phase), just not the default.
    expect(findButton(/^tests/i)).toBeTruthy();
  });

  it('offers "Improve test output" on a passed run whose tests printed too much, and says why', async () => {
    installServer([successRecord({ testOutcome: 'passed', testOutputLines: 1284, testLogTail: 'PASS a' })]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();
    click(findButton(/^tests/i)!);
    await tick();

    expect(findByText(/Tests passed/)).toBeTruthy();
    expect(byId('deploy-test-output-note')!.textContent).toContain('It printed 1,284 lines');
    expect(byId('deploy-improve-output')!.className).toMatch(/bg-amber/);
  });

  it('offers nothing to improve on a passed run with short output', async () => {
    installServer([successRecord({ testOutcome: 'passed', testOutputLines: 12, testLogTail: '12 passed' })]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();
    click(findButton(/^tests/i)!);
    await tick();

    expect(findByText(/Tests passed/)).toBeTruthy();
    expect(byId('deploy-test-output-note')).toBeNull();
    expect(byId('deploy-improve-output')).toBeNull();
  });

  it('keeps the test output of a run stopped during its tests', async () => {
    // Stop pressed mid-test: no verdict, but the server kept what had printed.
    const stopped = failedTestRecord({
      outcome: 'cancelled', exitCode: 130, testOutcome: undefined,
      testReport: {
        summary: '1 test had failed before the run was stopped.',
        failingTests: [{ name: 'AdminDarkModeTest', error: 'expected dark' }],
        parseConfidence: 'high',
      },
      testLogTail: 'FAIL Tests\\Unit\\AdminDarkModeTest',
    });
    installServer([stopped]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();

    // Lands on Tests, which shows the output instead of "No test results captured".
    expect(byId('deploy-tests-halted-panel')).toBeTruthy();
    expect(findByText(/Tests stopped/)).toBeTruthy();
    expect(container.textContent).toContain('FAIL Tests\\Unit\\AdminDarkModeTest');
    expect(container.textContent).not.toContain('No test results captured');
    // The failures it printed can be turned into a job right here.
    await act(async () => { byId('deploy-fix-failures')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await tick();
    const brief = newJobDialog()!.seed.description;
    expect(brief).toContain('was stopped partway');
    expect(brief).toContain('FAIL Tests\\Unit\\AdminDarkModeTest');
    expect(byId('deploy-copy-failures')).toBeTruthy();

    // Deploy says why it is empty and points back at the output.
    click(findButton(/^deploy$/i)!);
    await tick();
    expect(findByText(/Stopped during tests/)).toBeTruthy();
    click(findButton(/view test output/i)!);
    await tick();
    expect(byId('deploy-tests-halted-panel')).toBeTruthy();
  });

  it('offers no fix job for a run stopped before anything failed', async () => {
    // The reported case: Stop pressed while the suite was still installing.
    const stopped = failedTestRecord({
      outcome: 'cancelled', exitCode: 130, testOutcome: undefined,
      testReport: { summary: 'No tests had failed before the run was stopped.', failingTests: [], parseConfidence: 'high' },
      testLogTail: '[test-all] install: pnpm install --frozen-lockfile',
    });
    installServer([stopped]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();

    expect(findByText(/Tests stopped/)).toBeTruthy();
    expect(container.textContent).toContain('[test-all] install');
    expect(byId('deploy-tests-halted-summary')!.textContent).toContain('No tests had failed');
    expect(byId('deploy-fix-failures')).toBeNull();
    expect(byId('deploy-copy-failures')).toBeNull();
  });

  it('checks a stopped run for failures before offering a fix job', async () => {
    const stopped = failedTestRecord({
      outcome: 'cancelled', exitCode: 130, testOutcome: undefined, testReport: undefined, testReportPending: true,
      testLogTail: 'FAIL Tests\\Unit\\AdminDarkModeTest',
    });
    installServer([stopped]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();

    expect(byId('deploy-test-analyzing')!.textContent).toContain('Checking for failures');
    expect(byId('deploy-fix-failures')).toBeNull();
  });

  it('hides the Tests tab for a run with no test phase (testOutcome skipped)', async () => {
    installServer([successRecord({ testOutcome: 'skipped' })]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();

    expect(findButton(/^tests/i)).toBeNull();
    expect(findButton(/^deploy$/i)).toBeTruthy();
  });

  it('shows the staged preview on a running deploy Tickets tab', async () => {
    installServer([runningRecord({ phase: 'deploying' })], {
      environmentId: 'e1', environmentName: 'prod', branch: 'main', commitSha: 'a',
      tickets: [{ canonicalTaskId: 'c1', todoId: 't1', title: 'Ship feature X' }],
    });
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();

    click(findButton(/^tickets/i)!);
    await tick();
    expect(findByText(/Ship feature X/)).toBeTruthy();
    expect(findByText(/currently deploying/i)).toBeTruthy();
  });

  it('shows a phase indicator while running', async () => {
    installServer([runningRecord({ phase: 'testing' })]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    expect(findByText(/running tests/i)).toBeTruthy();
  });

  it('unticks an audit the running deploy has not reached, and ticks it back', async () => {
    const audit = (over: object) => ({ auditId: 'daud_sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes', outcome: 'queued', ...over });
    const running = runningRecord({ phase: 'testing', audits: [audit({})] as any });
    installServer([running]);
    const setAuditSkipped = vi.fn(async (_p: string, _r: string, _a: string, skipped: boolean) =>
      ({ ...running, audits: [audit(skipped ? { outcome: 'skipped', skippedBy: { userId: 'u1', userName: 'Ana' } } : {})] }) as DeployRecord);
    (window as any).server.deploy.setAuditSkipped = setAuditSkipped;
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    const box = () => byId('deploy-run-audit-toggle-daud_sec') as HTMLInputElement;
    expect(box().checked).toBe(true);
    click(box());
    await tick();
    expect(setAuditSkipped).toHaveBeenLastCalledWith('p1', 'd1', 'daud_sec', true);
    expect(box().checked).toBe(false);
    click(box());
    await tick();
    expect(setAuditSkipped).toHaveBeenLastCalledWith('p1', 'd1', 'daud_sec', false);
    expect(box().checked).toBe(true);

    // Once the audit has started there is nothing to untick.
    await act(async () => { onUpdateHandler!({ projectId: 'p1', record: { ...running, phase: 'auditing', audits: [audit({ outcome: 'running' })] } as DeployRecord }); });
    expect(byId('deploy-run-audit-toggles')).toBeNull();
  });
});

describe('DeployView — deploy command failure', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    mockCreateTodo.mockReset();
    mockCreateTodo.mockResolvedValue('todo_1');
    mockOpenTicket.mockClear();
    channelsRef.current = [{ id: 'chan_todo', type: 'todo' }];
    seedChannels();
    useTodoStore.setState({ createTodo: mockCreateTodo as any, todos: new Map(), todoIndex: null });
    useJobStore.getState().setQuickTaskProjectId(null);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });

  // The reported run: tests passed, then the deploy script refused to run.
  const DEPLOY_FAILED = successRecord({
    outcome: 'failure', exitCode: 1, testOutcome: 'passed', phase: 'deploying',
    command: 'bash infra/runhq-deploy.sh',
    logTail: "ERROR: checked out 'HEAD', but the 'production' environment deploys 'main'.",
  });

  const open = async (rec: DeployRecord) => {
    installServer([rec]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-row-d1')!);
    await tick();
  };

  it('says why the deploy failed right under "Deploy failed"', async () => {
    await open({ ...DEPLOY_FAILED, deployFailureSummary: 'The deploy script refused to ship HEAD: production deploys main.' });
    expect(byId('deploy-failure-summary')!.textContent).toBe('The deploy script refused to ship HEAD: production deploys main.');
    expect(byId('deploy-failure-summarizing')).toBeNull();
  });

  it('shows the summary is coming while it is being made', async () => {
    await open({ ...DEPLOY_FAILED, deployFailureSummaryPending: true });
    expect(byId('deploy-failure-summarizing')!.textContent).toContain('Summarizing why it failed');
    expect(byId('deploy-failure-summary')).toBeNull();
  });

  it('opens the New job dialog with the deploy output, and links the task it files', async () => {
    await open(DEPLOY_FAILED);
    const panel = byId('deploy-command-failure-panel');
    expect(panel).toBeTruthy();
    expect(panel!.textContent).toContain("checked out 'HEAD'");

    const btn = byId('deploy-fix-deploy')!;
    expect(btn.textContent).toContain('Start job to fix deploy');
    click(btn);
    await tick();
    const dialog = newJobDialog()!;
    expect(dialog.projectId).toBe('p1');
    expect(dialog.seed.title).toBe('Fix failed deploy to prod');
    expect(dialog.seed.description).toContain('Command: `bash infra/runhq-deploy.sh`');
    expect(dialog.seed.description).toContain("checked out 'HEAD'");
    expect(mockCreateTodo).not.toHaveBeenCalled();
    expect(mockOpenTicket).not.toHaveBeenCalled();

    dialogFiles('todo_1');
    closeNewJobDialog();
    await tick();
    expect(mockLinkTicket).toHaveBeenCalledWith('p1', 'd1', 'deploy', 'todo_1');
    expect(byId('deploy-fix-deploy')!.textContent).toContain('View ticket');
  });

  it('shows the ticket already filed for a failed deploy instead of offering another', async () => {
    await open({ ...DEPLOY_FAILED, filedTickets: { deploy: 'todo_old' } });

    const btn = byId('deploy-fix-deploy')!;
    expect(btn.textContent).toContain('View ticket');
    expect(btn.textContent).not.toContain('Start job');
    click(btn);
    await tick();
    expect(mockOpenTicket).toHaveBeenCalledWith('todo_old');
    expect(newJobDialog()).toBeNull();
  });

  it('copies the deploy failure write-up without filing', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open(DEPLOY_FAILED);
    click(byId('deploy-copy-deploy-failure')!);
    await tick();
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("checked out 'HEAD'"));
    expect(mockCreateTodo).not.toHaveBeenCalled();
    expect(byId('deploy-copy-deploy-failure')!.textContent).toContain('Copied');
  });

  it('offers nothing for an interrupted run or a successful one — just the log', async () => {
    await open(DEPLOY_FAILED);
    act(() => root.unmount());
    root = createRoot(container);
    await open(successRecord({ outcome: 'failure', exitCode: null, interrupted: true, logTail: '[deploy interrupted — server session ended]' }));
    expect(byId('deploy-command-failure-panel')).toBeNull();
    expect(byId('deploy-fix-deploy')).toBeNull();
    expect(container.textContent).toContain('deploy interrupted');

    act(() => root.unmount());
    root = createRoot(container);
    await open(successRecord());
    expect(byId('deploy-fix-deploy')).toBeNull();
  });
});

describe('DeployView — the launcher runs exactly what is ticked', () => {
  let container: HTMLDivElement;
  let root: Root;
  let triggerMock: Mock<(...args: unknown[]) => Promise<DeployRecord>>;
  beforeEach(() => {
    triggerMock = vi.fn().mockResolvedValue(runningRecord({ id: 'd1', phase: 'testing' }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  const AUDIT = {
    id: 'daud_sec', name: 'Security', kind: 'security', instructions: 'look for holes',
    skillUrl: 'https://github.com/cloudflare/security-audit-skill', scope: 'changes', blockAt: 'high', enabled: true,
  } as const;
  const OFF_AUDIT = { ...AUDIT, id: 'daud_perf', name: 'Performance', kind: 'performance', blockAt: null, enabled: false } as const;

  it('opens on the launcher: the environment dropdown lives in it, no header bar or force-deploy menu', async () => {
    installServer([], null, triggerMock);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    expect(byId('deploy-launcher')).toBeTruthy();
    // The one select is the launcher's environment dropdown — no header bar above it.
    expect(container.querySelectorAll('select')).toHaveLength(1);
    expect(byId('deploy-launcher')!.contains(byId('deploy-env-select'))).toBe(true);
    expect(byId('deploy-force-menu')).toBeNull();
    expect((byId('deploy-step-tests') as HTMLInputElement).checked).toBe(true);
    expect(byId('deploy-step-deploy')?.textContent).toContain('deploy');
  });

  it('deploys with tests and the default audits', async () => {
    const withAudits = { ...project(), deployConfig: { environments: [ENV], audits: [AUDIT, OFF_AUDIT] } } as unknown as Project;
    installServer([], null, triggerMock);
    await act(async () => { root.render(<DeployView project={withAudits} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    expect((byId('deploy-step-audit-daud_sec') as HTMLInputElement).checked).toBe(true);
    expect((byId('deploy-step-audit-daud_perf') as HTMLInputElement).checked).toBe(false);
    click(byId('deploy-trigger')!);
    await tick();
    expect(triggerMock).toHaveBeenCalledWith('p1', 'e1', { skipTests: false, auditIds: ['daud_sec'] });
  });

  it('skips the tests and runs the other audit when the ticks say so', async () => {
    const withAudits = { ...project(), deployConfig: { environments: [ENV], audits: [AUDIT, OFF_AUDIT] } } as unknown as Project;
    installServer([], null, triggerMock);
    await act(async () => { root.render(<DeployView project={withAudits} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-step-tests')!);
    click(byId('deploy-step-audit-daud_sec')!);
    click(byId('deploy-step-audit-daud_perf')!);
    await tick();
    expect(container.textContent).toContain('Skipped — the deploy runs without testing');
    click(byId('deploy-trigger')!);
    await tick();
    expect(triggerMock).toHaveBeenCalledWith('p1', 'e1', { skipTests: true, auditIds: ['daud_perf'] });
  });

  it('leaves an audit cooling down unticked, says for how long, and runs it when ticked', async () => {
    const passedAt = Date.now() - 18 * 3_600_000;
    const passed = {
      id: 'd0', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: passedAt - 60_000, finishedAt: passedAt, outcome: 'success', exitCode: 0, commitSha: 'abc',
      audits: [{ auditId: 'daud_sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes', outcome: 'passed', finishedAt: passedAt }],
    } as unknown as DeployRecord;
    const cooling = { ...project(), deployConfig: { environments: [ENV], audits: [{ ...AUDIT, cooldownHours: 72 }] } } as unknown as Project;
    installServer([passed], null, triggerMock);
    await act(async () => { root.render(<DeployView project={cooling} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    expect((byId('deploy-step-audit-daud_sec') as HTMLInputElement).checked).toBe(false);
    expect(byId('deploy-step-audit-cooldown-daud_sec')?.textContent).toBe('Cooling down · passed 18h ago, due in 2d 6h');
    click(byId('deploy-step-audit-daud_sec')!);
    await tick();
    click(byId('deploy-trigger')!);
    await tick();
    expect(triggerMock).toHaveBeenCalledWith('p1', 'e1', { skipTests: false, auditIds: ['daud_sec'] });
  });

  it('deploys again from an audit that could not run, with the steps that run had', async () => {
    const stuck = {
      id: 'd9', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: 1, finishedAt: 2, outcome: 'failure', phase: 'auditing', testOutcome: 'passed',
      audits: [{
        auditId: 'daud_sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes', outcome: 'error',
        startedAt: 1, finishedAt: 2, error: 'claude failed: Failed to authenticate', signInNeeded: 'claude',
      }],
    } as unknown as DeployRecord;
    const withAudits = { ...project(), deployConfig: { environments: [ENV], audits: [AUDIT, OFF_AUDIT] } } as unknown as Project;
    installServer([stuck], null, triggerMock);
    await act(async () => { root.render(<DeployView project={withAudits} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(byId('deploy-row-d9')!);
    await tick();
    expect(byId('deploy-audit-sign-in-daud_sec')?.textContent).toContain('Sign in to Claude');
    click(byId('deploy-audit-redeploy-daud_sec')!);
    await tick();
    expect(triggerMock).toHaveBeenCalledWith('p1', 'e1', { skipTests: false, auditIds: ['daud_sec'] });
  });

  it('offers no Tests step when the env has no test command, and only its own audits', async () => {
    const envNoTest = { ...ENV, testCommand: undefined };
    const scoped = { ...AUDIT, environmentIds: ['e_other'] };
    const projectNoTest = { id: 'p1', deployConfig: { environments: [envNoTest], audits: [scoped] } } as unknown as Project;
    installServer([], null, triggerMock);
    await act(async () => { root.render(<DeployView project={projectNoTest} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    expect(byId('deploy-step-tests')).toBeNull();
    expect(byId('deploy-step-audit-daud_sec')).toBeNull();
    click(byId('deploy-trigger')!);
    await tick();
    expect(triggerMock).toHaveBeenCalledWith('p1', 'e1', { skipTests: false, auditIds: [] });
  });
});

describe('DeployView — stale trigger() response race (F2)', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  const findButton = (re: RegExp): HTMLButtonElement | null =>
    (Array.from(container.querySelectorAll('button')) as HTMLButtonElement[])
      .find((b) => re.test((b.textContent || '').trim())) ?? null;

  it('does not let a slow trigger() POST response clobber a newer WS-delivered phase', async () => {
    // The POST never resolves until we say so — simulating a slow `trigger()`
    // request that a fast live WS update can outrace.
    let resolveTrigger: (rec: DeployRecord) => void = () => {};
    const deferredTrigger = vi.fn(() => new Promise<DeployRecord>((res) => { resolveTrigger = res; }));
    installServer([], null, deferredTrigger);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    // Kick off the deploy — `trigger()` is now in flight (deferred).
    click(findButton(/^deploy to prod$/i)!);
    await tick();
    expect(deferredTrigger).toHaveBeenCalled();

    // The WS delivers a NEWER phase for the same deploy (a fast test command
    // finished and the deploy phase already started) before the POST resolves.
    const newerRecord: DeployRecord = {
      id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: 10, outcome: 'running', phase: 'deploying', terminalId: 'term2',
    } as any;
    await act(async () => { onUpdateHandler?.({ projectId: 'p1', record: newerRecord }); });

    // NOW the slow POST resolves with the ORIGINAL, now-stale record.
    const staleRecord: DeployRecord = {
      id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: 10, outcome: 'running', phase: 'testing', terminalId: 'term1',
    } as any;
    await act(async () => { resolveTrigger(staleRecord); });
    await tick();

    // The stale POST reply must NOT have flipped the detail tab back to Tests:
    // the WS already advanced the record to the deploy phase and put the tab on
    // Deploy, so the live deploy terminal (term2) must be what's rendered — not
    // the Tests "Waiting for the test phase…" panel.
    expect(byId('terminal')?.textContent).toBe('term2');
    expect(container.textContent).not.toContain('Waiting for the test phase');

    // And it stays correct after explicitly (re)selecting the Deploy tab: the
    // deploy-phase terminal (term2, from the newer WS update) still renders —
    // the stale POST reply never clobbered history back to term1.
    click(findButton(/^deploy( live)?$/i)!);
    await tick();
    expect(byId('terminal')?.textContent).toBe('term2');
  });

  it('is reliable when the WS update and the stale POST land in the SAME tick', async () => {
    // The hardest variant: the WS `onUpdate` and the slow `trigger()` resolution
    // happen inside ONE `act(...)`, with NO effect-flush/rerender between them.
    // This is what a passive-effect `historyRef` mirror misses — the effect that
    // syncs the ref runs only after commit, so onDeploy's presence check would
    // read a pre-update ref and clobber the newer WS state. `commitHistory`
    // assigns the mirror synchronously in the updater, closing that window.
    let resolveTrigger: (rec: DeployRecord) => void = () => {};
    const deferredTrigger = vi.fn(() => new Promise<DeployRecord>((res) => { resolveTrigger = res; }));
    installServer([], null, deferredTrigger);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();

    click(findButton(/^deploy to prod$/i)!);
    await tick();
    expect(deferredTrigger).toHaveBeenCalled();

    const newerRecord: DeployRecord = {
      id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: 10, outcome: 'running', phase: 'deploying', terminalId: 'term2',
    } as any;
    const staleRecord: DeployRecord = {
      id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: 10, outcome: 'running', phase: 'testing', terminalId: 'term1',
    } as any;

    // SAME TICK: emit the newer WS update, then immediately resolve the stale
    // POST — no intervening `act`/flush boundary between the two.
    await act(async () => {
      onUpdateHandler?.({ projectId: 'p1', record: newerRecord });
      resolveTrigger(staleRecord);
      await Promise.resolve();
    });
    await tick();

    // The newer WS record must win: deploy-phase terminal term2 renders and the
    // tab did not flip to the Tests "Waiting…" panel.
    expect(byId('terminal')?.textContent).toBe('term2');
    expect(container.textContent).not.toContain('Waiting for the test phase');
  });

  it('reads a synchronously-fresh historyRef within one tick (commitHistory invariant)', async () => {
    // Deterministic proof that `historyRef` is fresh at read time WITHIN a tick,
    // which is what the F2 completion depends on. Two WS updates are dispatched
    // BACK-TO-BACK in a single `act(...)` with NO await/flush between them:
    //   1. the watched deploy A finishes (success),
    //   2. a brand-new deploy B starts running.
    // Update #2's handler decides whether to adopt B by reading the CURRENTLY
    // selected record (A) out of `historyRef`. With `commitHistory` assigning the
    // mirror synchronously inside the updater, update #2 sees A as already
    // finished and adopts B → the live terminal follows to B (termB). With a
    // PASSIVE-effect mirror the sync effect hasn't run between the two calls, so
    // A still looks `running`, B is NOT adopted, and the terminal stays on the
    // now-finished A (no live terminal). This distinction does NOT depend on
    // any effect-flush timing, so it fails deterministically if the mirror is
    // reverted to a passive effect.
    const A: DeployRecord = {
      id: 'dA', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: 10, outcome: 'running', phase: 'deploying', terminalId: 'termA',
    } as any;
    installServer([A], null, vi.fn());
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    // Mount selects the in-flight deploy A and shows its live terminal.
    expect(byId('terminal')?.textContent).toBe('termA');

    const Afinished: DeployRecord = { ...A, outcome: 'success', exitCode: 0, terminalId: null, finishedAt: 20 } as any;
    const B: DeployRecord = {
      id: 'dB', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main', command: 'deploy',
      startedAt: 30, outcome: 'running', phase: 'deploying', terminalId: 'termB',
    } as any;

    // Same tick, no await between the two updates → no effect flush in between.
    await act(async () => {
      onUpdateHandler?.({ projectId: 'p1', record: Afinished });
      onUpdateHandler?.({ projectId: 'p1', record: B });
    });
    await tick();

    // B was adopted (A read as finished from the fresh ref) → terminal is termB.
    expect(byId('terminal')?.textContent).toBe('termB');
  });
});

/** A refused deploy (bad config, missing folder, a run already going) shows its reason. */
describe('DeployView — refused deploy', () => {
  let container: HTMLDivElement;
  let root: Root;
  let triggerMock: Mock<(...args: unknown[]) => Promise<DeployRecord>>;

  beforeEach(() => {
    triggerMock = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });

  it("shows the server's message", async () => {
    triggerMock.mockRejectedValue(new Error('Project folder does not exist on disk'));
    installServer([], null, triggerMock);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    click(byId('deploy-trigger')!);
    await tick();

    expect(container.textContent).toContain('Project folder does not exist on disk');
  });
});

describe('DeployView — a run waiting for input', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    useJobStore.getState().setQuickTaskProjectId(null);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const WAIT = { since: 2, prompt: 'Your database may not be available during the migration, continue? › (Y/n)', process: 'node' };

  it('says the run is waiting, with the question over its terminal, until it is answered', async () => {
    const run = runningRecord({ id: 'd9', phase: 'deploying', terminalId: 'term7' });
    installServer([run]);
    await act(async () => { root.render(<DeployView project={project()} isAdmin onOpenTicket={mockOpenTicket} />); });
    await tick();
    expect(byId('deploy-input-wait-bar')).toBeNull();
    expect(byId('deploy-phase-indicator')!.textContent).toContain('Deploying');

    await act(async () => { onUpdateHandler?.({ projectId: 'p1', record: { ...run, waitingForInput: WAIT } }); });
    expect(byId('deploy-phase-indicator')!.textContent).toContain('Waiting for input');
    expect(byId(`deploy-row-d9`)!.textContent).toContain('Waiting for input');
    const bar = byId('deploy-input-wait-bar')!;
    expect(bar.textContent).toContain(WAIT.prompt);
    // The question sits over the live terminal — the one place to answer it.
    expect(byId('terminal')!.textContent).toBe('term7');

    await act(async () => { onUpdateHandler?.({ projectId: 'p1', record: { ...run, waitingForInput: null } }); });
    expect(byId('deploy-input-wait-bar')).toBeNull();
    expect(byId('deploy-phase-indicator')!.textContent).toContain('Deploying');
    expect(byId(`deploy-row-d9`)!.textContent).toContain('Running');
  });
});
