// @vitest-environment jsdom
/**
 * The automations panel: what an agent chat is waiting for.
 *
 * What is pinned here is what makes the panel worth opening — that every row
 * reads as a SENTENCE (a cron in words, a job by name), that the schedule form
 * writes the `runAt`/`cron` the protocol expects for each preset, that a cron
 * nobody can read is refused BEFORE it is armed, and that every mutation ends
 * in a refetch so the list never shows a state the server does not hold.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react';
import { useJobStore, useProjectStore, useTodoStore } from '@runhq/ui';
import type { ChatAutomation } from '@runhq/server-protocol';

const listChatAutomations = vi.fn();
const createChatAutomation = vi.fn();
const updateChatAutomation = vi.fn();
const deleteChatAutomation = vi.fn();
vi.mock('../../../api/chatAutomationsApi', () => ({
  listChatAutomations: (...a: unknown[]) => listChatAutomations(...a),
  createChatAutomation: (...a: unknown[]) => createChatAutomation(...a),
  updateChatAutomation: (...a: unknown[]) => updateChatAutomation(...a),
  deleteChatAutomation: (...a: unknown[]) => deleteChatAutomation(...a),
}));

import {
  ChatAutomationsPanel,
  useChatAutomations,
  buildScheduleSpec,
  defaultScheduleForm,
  scheduleSentence,
  triggerSentence,
  wallClockToEpoch,
  armedCount,
} from './ChatAutomationsPanel';

const automation = (over: Partial<ChatAutomation> & Pick<ChatAutomation, 'id' | 'kind'>): ChatAutomation => ({
  serverId: 'srv_1',
  channelId: 'c1',
  instruction: 'Merge it and deploy to staging.',
  createdBy: 'u_me',
  createdByName: 'Kai',
  enabled: true,
  trigger: null,
  schedule: null,
  lastFiredAt: null,
  fireCount: 0,
  lastError: null,
  createdAt: 1_700_000_000_000,
  updatedAt: null,
  ...over,
} as ChatAutomation);

const TRIGGER = automation({
  id: 'au_trigger',
  kind: 'trigger',
  createdAt: 2,
  trigger: { event: 'job.finished', scope: { jobId: 'job_42' }, match: {}, once: true },
});

const SCHEDULE = automation({
  id: 'au_schedule',
  kind: 'schedule',
  createdAt: 1,
  instruction: 'Post a summary of what shipped yesterday.',
  schedule: { cron: '0 9 * * *', timezone: 'Europe/Berlin' },
  lastFiredAt: Date.now() - 3 * 60 * 60 * 1000,
  fireCount: 4,
});

/** The panel as the dock mounts it: the dock owns the read, the panel draws it. */
function Harness({ channelId = 'c1', onClose = () => {} }: { channelId?: string; onClose?: () => void }) {
  const state = useChatAutomations(channelId);
  return (
    <div className="relative">
      <ChatAutomationsPanel channelId={channelId} chatName="deploy-staging" state={state} onClose={onClose} />
    </div>
  );
}

const renderPanel = (props: Parameters<typeof Harness>[0] = {}) => render(<Harness {...props} />);

/**
 * jsdom has no layout: `scrollHeight` and `clientHeight` are both 0, so a row
 * can never see its own instruction overflow. Stub the pair for a test that is
 * about what the row does with that measurement.
 */
function overflow(scrollHeight: number, clientHeight: number) {
  for (const [prop, value] of [['scrollHeight', scrollHeight], ['clientHeight', clientHeight]] as const) {
    Object.defineProperty(HTMLParagraphElement.prototype, prop, { configurable: true, value });
  }
}
function clearOverflow() {
  for (const prop of ['scrollHeight', 'clientHeight']) {
    delete (HTMLParagraphElement.prototype as unknown as Record<string, unknown>)[prop];
  }
}

/** Wait for the first list to have landed. */
const settled = () => waitFor(() => expect(screen.queryByText(/Loading automations/)).toBeNull());

beforeEach(() => {
  listChatAutomations.mockReset().mockResolvedValue([TRIGGER, SCHEDULE]);
  createChatAutomation.mockReset().mockResolvedValue(automation({ id: 'au_new', kind: 'schedule' }));
  updateChatAutomation.mockReset().mockResolvedValue(automation({ id: 'au_trigger', kind: 'trigger' }));
  deleteChatAutomation.mockReset().mockResolvedValue({ deleted: true });
  useJobStore.setState({ jobs: new Map([['job_42', { id: 'job_42', name: 'fix login' } as never]]) } as never);
  useTodoStore.setState({ todos: new Map([['todo_7', { id: 'todo_7', title: 'Ship the invoice page' } as never]]) } as never);
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', name: 'Webapp' } as never]]) } as never);
});
afterEach(() => { cleanup(); clearOverflow(); });

describe('the list', () => {
  it('reads both kinds as sentences — a cron in words, a job by name — grouped triggers first', async () => {
    renderPanel();
    await settled();

    const triggers = screen.getByRole('region', { name: 'Triggers' });
    // The job is named, not its id, and the row says what it waits for.
    expect(within(triggers).getByText('When fix login finishes')).toBeTruthy();
    // Where triggers come from is said once, on the group — there is no form.
    expect(within(triggers).getByText(/Ask the agent to watch/)).toBeTruthy();

    const schedules = screen.getByRole('region', { name: 'Schedules' });
    // cronstrue, the zone it is read in — never a bare `0 9 * * *`.
    expect(within(schedules).getByText('At 09:00 AM, every day (Europe/Berlin)')).toBeTruthy();
    expect(screen.queryByText('0 9 * * *')).toBeNull();

    // Triggers before schedules, whatever order the server sent.
    const sections = screen.getAllByRole('region').map((s) => s.getAttribute('aria-label'));
    expect(sections.filter((s) => s === 'Triggers' || s === 'Schedules')).toEqual(['Triggers', 'Schedules']);

    // Each row carries its instruction, when it last fired and who armed it.
    const scheduleRow = screen.getByTestId('automation-au_schedule');
    expect(scheduleRow.textContent).toContain('Post a summary of what shipped yesterday.');
    expect(scheduleRow.textContent).toContain('Last fired 3h ago');
    expect(scheduleRow.textContent).toContain('4 times');
    expect(screen.getByTestId('automation-au_trigger').textContent).toContain('Never fired');
  });

  it('says where triggers come from even to a chat that has only schedules', async () => {
    listChatAutomations.mockResolvedValue([SCHEDULE]);
    renderPanel();
    await settled();
    // The note is the only place the other half of the feature is named.
    expect(within(screen.getByRole('region', { name: 'Triggers' })).getByText(/Ask the agent to watch/)).toBeTruthy();
    expect(screen.queryByTestId('automation-au_trigger')).toBeNull();
  });

  it('clamps an instruction that overflows, and expands it on request', async () => {
    // jsdom lays nothing out, so the overflow the row measures is stubbed:
    // what is under test is that the control follows the MEASUREMENT.
    overflow(100, 40);
    renderPanel();
    await settled();
    const row = screen.getByTestId('automation-au_trigger');
    const instruction = within(row).getByText('Merge it and deploy to staging.');
    expect(instruction.className).toContain('line-clamp-2');
    fireEvent.click(within(row).getByRole('button', { name: 'More' }));
    expect(within(row).getByText('Merge it and deploy to staging.').className).not.toContain('line-clamp-2');
    // Expanded, the way back is still offered.
    expect(within(row).getByRole('button', { name: 'Less' })).toBeTruthy();
  });

  it('offers no "More" on an instruction that already fits — a control that does nothing is worse than none', async () => {
    overflow(40, 40);
    renderPanel();
    await settled();
    expect(within(screen.getByTestId('automation-au_trigger')).queryByRole('button', { name: 'More' })).toBeNull();
  });

  it('says nothing is armed, and how to arm something', async () => {
    listChatAutomations.mockResolvedValue([]);
    renderPanel();
    await settled();
    expect(screen.getByTestId('chat-automations-empty').textContent).toBe(
      'Nothing yet. Ask the agent to watch something, or add a schedule.',
    );
  });

  it('shows the failure and offers the read again', async () => {
    listChatAutomations.mockRejectedValueOnce(new Error('not a member of this channel'));
    renderPanel();
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toContain('not a member of this channel');
    listChatAutomations.mockResolvedValue([SCHEDULE]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByTestId('automation-au_schedule')).toBeTruthy();
  });

  it('says so — rather than showing an empty list — when there is no workspace connection', async () => {
    // `null` from the transport means "not connected", never "none armed".
    listChatAutomations.mockResolvedValue(null);
    renderPanel();
    await screen.findByRole('alert');
    expect(screen.getByRole('alert').textContent).toContain('Not connected to this workspace.');
    expect(screen.queryByTestId('chat-automations-empty')).toBeNull();
  });
});

describe('enable, disable and delete', () => {
  it('toggles on the server and re-reads the list rather than guessing', async () => {
    renderPanel();
    await settled();
    expect(listChatAutomations).toHaveBeenCalledTimes(1);
    const row = screen.getByTestId('automation-au_trigger');
    const toggle = within(row).getByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    listChatAutomations.mockResolvedValue([{ ...TRIGGER, enabled: false }, SCHEDULE]);
    fireEvent.click(toggle);
    await waitFor(() => expect(updateChatAutomation).toHaveBeenCalledWith('au_trigger', { enabled: false }));
    await waitFor(() => expect(listChatAutomations).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(within(screen.getByTestId('automation-au_trigger')).getByRole('switch').getAttribute('aria-checked')).toBe('false'),
    );

    // …and back on again.
    listChatAutomations.mockResolvedValue([TRIGGER, SCHEDULE]);
    fireEvent.click(within(screen.getByTestId('automation-au_trigger')).getByRole('switch'));
    await waitFor(() => expect(updateChatAutomation).toHaveBeenLastCalledWith('au_trigger', { enabled: true }));
  });

  it('takes two presses to delete, then re-reads the list', async () => {
    renderPanel();
    await settled();
    const row = () => screen.getByTestId('automation-au_schedule');
    fireEvent.click(within(row()).getByRole('button', { name: 'Delete' }));
    expect(deleteChatAutomation).not.toHaveBeenCalled();

    listChatAutomations.mockResolvedValue([TRIGGER]);
    fireEvent.click(within(row()).getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(deleteChatAutomation).toHaveBeenCalledWith('au_schedule'));
    await waitFor(() => expect(screen.queryByTestId('automation-au_schedule')).toBeNull());
  });

  it('says why a refused mutation did not happen, and leaves the row alone', async () => {
    updateChatAutomation.mockRejectedValueOnce(new Error('the automation is gone'));
    renderPanel();
    await settled();
    fireEvent.click(within(screen.getByTestId('automation-au_trigger')).getByRole('switch'));
    await screen.findByText('the automation is gone');
    expect(screen.getByTestId('automation-au_trigger').getAttribute('data-enabled')).toBe('true');
  });
});

describe('adding a schedule', () => {
  const openForm = async () => {
    renderPanel();
    await settled();
    fireEvent.click(screen.getByRole('button', { name: /Add a schedule/ }));
    // Every schedule is armed in a named zone; the tests pin it so the
    // arithmetic is the same wherever they run.
    fireEvent.change(screen.getByLabelText('Timezone'), { target: { value: 'UTC' } });
  };
  const body = () => createChatAutomation.mock.calls[0]![1] as Record<string, unknown>;

  it('writes a daily cron in the chosen zone', async () => {
    await openForm();
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'daily' } });
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '09:00' } });
    fireEvent.change(screen.getByLabelText('Tell the agent'), { target: { value: 'Post the digest' } });
    // What is about to be armed, read back before it is.
    expect(screen.getByTestId('automation-preview').textContent).toBe('At 09:00 AM, every day (UTC)');
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    await waitFor(() => expect(createChatAutomation).toHaveBeenCalled());
    expect(createChatAutomation.mock.calls[0]![0]).toBe('c1');
    expect(body()).toEqual({
      kind: 'schedule',
      instruction: 'Post the digest',
      schedule: { cron: '0 9 * * *', timezone: 'UTC' },
    });
  });

  it('writes a weekly cron with the day the person picked, inside the window they gave', async () => {
    await openForm();
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'weekly' } });
    fireEvent.change(screen.getByLabelText('Day of the week'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '18:30' } });
    fireEvent.change(screen.getByLabelText('Start (optional)'), { target: { value: '2099-10-01' } });
    fireEvent.change(screen.getByLabelText('End (optional)'), { target: { value: '2099-10-31' } });
    fireEvent.change(screen.getByLabelText('Tell the agent'), { target: { value: 'Weekly review' } });
    expect(screen.getByTestId('automation-preview').textContent).toContain('At 06:30 PM, only on Wednesday');
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    await waitFor(() => expect(createChatAutomation).toHaveBeenCalled());
    expect(body().schedule).toEqual({
      cron: '30 18 * * 3',
      timezone: 'UTC',
      startsAt: Date.UTC(2099, 9, 1, 0, 0, 0, 0),
      // Through the END of the last day: "until the 31st" includes the 31st.
      endsAt: Date.UTC(2099, 9, 31, 23, 59, 59, 999),
    });
  });

  it('writes a one-shot as an absolute instant, with no cron and no zone', async () => {
    await openForm();
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'once' } });
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2099-03-01' } });
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '09:00' } });
    fireEvent.change(screen.getByLabelText('Tell the agent'), { target: { value: 'Check the migration' } });
    // A one-shot has no window to live inside.
    expect(screen.queryByLabelText('Start (optional)')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    await waitFor(() => expect(createChatAutomation).toHaveBeenCalled());
    expect(body().schedule).toEqual({ runAt: Date.UTC(2099, 2, 1, 9, 0, 0, 0) });
  });

  it('refuses a moment that has already passed', async () => {
    await openForm();
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'once' } });
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2001-03-01' } });
    fireEvent.change(screen.getByLabelText('Tell the agent'), { target: { value: 'Too late' } });
    expect(screen.getByTestId('automation-problem').textContent).toBe('That moment has already passed.');
    expect((screen.getByRole('button', { name: 'Save schedule' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('refuses a cron nobody can read, and accepts one that reads', async () => {
    await openForm();
    fireEvent.change(screen.getByLabelText('Repeat'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('Tell the agent'), { target: { value: 'Every morning please' } });
    const save = () => screen.getByRole('button', { name: 'Save schedule' }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Cron expression'), { target: { value: 'every morning' } });
    expect(screen.getByTestId('automation-problem').textContent).toBe('That is not a five-field cron expression.');
    expect(save().disabled).toBe(true);
    // Shaped like a cron, but no month 99 exists.
    fireEvent.change(screen.getByLabelText('Cron expression'), { target: { value: '0 9 99 * *' } });
    expect(screen.getByTestId('automation-problem').textContent).toBe('That cron expression could not be read.');
    expect(save().disabled).toBe(true);
    expect(createChatAutomation).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Cron expression'), { target: { value: '0 9 * * 1-5' } });
    expect(screen.getByTestId('automation-preview').textContent).toBe('At 09:00 AM, Monday through Friday (UTC)');
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await waitFor(() => expect(createChatAutomation).toHaveBeenCalled());
    expect(body().schedule).toEqual({ cron: '0 9 * * 1-5', timezone: 'UTC' });
  });

  it('will not arm a schedule with nothing to tell the agent', async () => {
    await openForm();
    expect((screen.getByRole('button', { name: 'Save schedule' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('re-reads the list once the schedule is armed, and closes the form', async () => {
    await openForm();
    fireEvent.change(screen.getByLabelText('Tell the agent'), { target: { value: 'Post the digest' } });
    listChatAutomations.mockResolvedValue([TRIGGER, SCHEDULE, automation({ id: 'au_new', kind: 'schedule', schedule: { cron: '0 9 * * *' } })]);
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Add a schedule' })).toBeNull());
    await waitFor(() => expect(screen.getByTestId('automation-au_new')).toBeTruthy());
  });

  it('says why the server refused, and keeps what was typed', async () => {
    createChatAutomation.mockRejectedValueOnce(new Error('cron is too frequent'));
    await openForm();
    fireEvent.change(screen.getByLabelText('Tell the agent'), { target: { value: 'Post the digest' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    await screen.findByText('cron is too frequent');
    expect((screen.getByLabelText('Tell the agent') as HTMLTextAreaElement).value).toBe('Post the digest');
  });
});

describe('the words', () => {
  it('names a job, a task, a PR, a project — and falls back to a short id', () => {
    const names = { job: () => 'fix login', task: () => 'Ship the invoice page', project: () => 'Webapp' };
    expect(triggerSentence({ event: 'job.finished', scope: { jobId: 'j' }, match: {}, once: true }, names))
      .toBe('When fix login finishes');
    expect(triggerSentence({ event: 'job.needs_help', scope: { jobId: 'j' }, match: {}, once: false }, names))
      .toBe('When fix login needs help — every time');
    expect(triggerSentence({ event: 'task.status', scope: { taskId: 't' }, match: { statuses: ['in_progress', 'done'] }, once: true }, names))
      .toBe('When Ship the invoice page becomes in progress or done');
    expect(triggerSentence({ event: 'pr.merged', scope: { projectId: 'p1', prNumber: 12 }, match: {}, once: true }, names))
      .toBe('When PR #12 merges');
    expect(triggerSentence({ event: 'deploy.finished', scope: { projectId: 'p1' }, match: { environmentIds: ['staging'], failedOnly: true }, once: true }, names))
      .toBe('When a deploy in Webapp to staging finishes, and it failed');
    // A project-scoped standing trigger is the "anything here" form.
    expect(triggerSentence({ event: 'job.finished', scope: { projectId: 'p1' }, match: { failedOnly: true }, once: false }, names))
      .toBe('When any job in Webapp finishes, and it failed — every time');
    // No name known: a short id, never the whole thing.
    expect(triggerSentence({ event: 'job.finished', scope: { jobId: 'job_0123456789abcdef' }, match: {}, once: true }, {}))
      .toBe('When job job_0123… finishes');
  });

  it('reads a schedule as a cron sentence, a zone and a window', () => {
    expect(scheduleSentence({ cron: '0 9 * * *', timezone: 'UTC' })).toBe('At 09:00 AM, every day (UTC)');
    const withWindow = scheduleSentence({
      cron: '0 9 * * *',
      timezone: 'UTC',
      startsAt: Date.UTC(2099, 9, 1),
      endsAt: Date.UTC(2099, 9, 31),
    });
    expect(withWindow).toContain('At 09:00 AM, every day (UTC), from ');
    expect(withWindow).toContain('until ');
    // A one-shot says which way it faces in time.
    const soon = Date.now() + 60_000;
    expect(scheduleSentence({ runAt: soon })).toMatch(/^Once, on /);
    expect(scheduleSentence({ runAt: Date.now() - 60_000 })).toMatch(/^Once — was due /);
  });
});

describe('the arithmetic', () => {
  it('reads a wall clock in the zone it was written in, across a DST change', () => {
    // Berlin is UTC+1 in winter and UTC+2 in summer; the same 09:00 is two
    // different instants, which is exactly why a cron carries its zone.
    expect(wallClockToEpoch({ year: 2026, month: 1, day: 15, hour: 9 }, 'Europe/Berlin')).toBe(Date.UTC(2026, 0, 15, 8));
    expect(wallClockToEpoch({ year: 2026, month: 7, day: 15, hour: 9 }, 'Europe/Berlin')).toBe(Date.UTC(2026, 6, 15, 7));
    expect(wallClockToEpoch({ year: 2026, month: 7, day: 15, hour: 9 }, 'UTC')).toBe(Date.UTC(2026, 6, 15, 9));
  });

  it('refuses a window that ends before it starts, or one already closed', () => {
    const base = { ...defaultScheduleForm('UTC'), preset: 'daily' as const, timezone: 'UTC' };
    expect(buildScheduleSpec({ ...base, startDate: '2099-10-10', endDate: '2099-10-01' }).problem)
      .toBe('The window ends before it starts.');
    expect(buildScheduleSpec({ ...base, endDate: '2001-01-01' }).problem).toBe('That window has already closed.');
    expect(buildScheduleSpec(base).schedule).toEqual({ cron: '0 9 * * *', timezone: 'UTC' });
  });

  it('defaults a one-shot to a day that is still ahead of the person', () => {
    const now = Date.UTC(2026, 0, 31, 23, 0);
    expect(defaultScheduleForm('UTC', now).date).toBe('2026-02-01');
  });

  it('counts what is actually waiting — a disabled automation is not', () => {
    expect(armedCount([TRIGGER, SCHEDULE])).toBe(2);
    expect(armedCount([{ ...TRIGGER, enabled: false }, SCHEDULE])).toBe(1);
  });
});
