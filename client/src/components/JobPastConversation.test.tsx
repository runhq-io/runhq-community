// @vitest-environment jsdom
/**
 * An ended job's pane: the conversation it had, read from its transcript.
 *
 * The reported bug: a member opened her own job — its session ended by the
 * deployed-jobs sweep — and the pane was blank: no conversation, no Resume,
 * nothing saying why. The chat view attaches to the job's coder terminal and
 * an ended job has none. Now the pane reads the job's transcript and draws it
 * with the live chat's own viewport, read-only, with the session's state and
 * Resume where the composer would be.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import type { Job } from '@runhq/server-protocol';
import { useAuthStore, useConnectionStore } from '@runhq/ui';
import { IDBFactory } from 'fake-indexeddb';
import i18n from '../i18n';
import { JobPastConversation } from './JobPastConversation';

const job = {
  id: 'job_1',
  serverId: 'srv_1',
  projectId: 'proj_1',
  channelId: 'ch_1',
  name: 'H-2. 메인 BEST 패키지 TOP2·TOP3',
  status: 'completed',
  startedByUserId: 'u_joyce',
  ownerUserId: 'u_joyce',
  archivedAt: 1793850000000,
  createdAt: 1,
} as unknown as Job;

const transcript = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'Show TOP2 and TOP3 in the BEST package row' }] } },
  { type: 'assistant', uuid: 'a1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Done — both now render under TOP1.' }] } },
  { type: 'runhq:history', trimmed: false },
];

let jobs: { transcript: ReturnType<typeof vi.fn>; transcriptArchive: ReturnType<typeof vi.fn> };

/** Signed in as `me`, a plain member: no administrator, no `manage_jobs`. */
function asMember(me: string) {
  useConnectionStore.setState({ isOwner: false, isLocalDev: false, myPermissions: {} } as never);
  useAuthStore.setState({ user: { id: me } } as never);
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  globalThis.indexedDB = new IDBFactory();
  sessionStorage.clear();
  jobs = {
    transcript: vi.fn().mockResolvedValue({ success: true, coder: 'claude', sessionId: 'cs-1', events: transcript }),
    transcriptArchive: vi.fn().mockResolvedValue({ success: false, unavailable: true }),
  };
  (window as unknown as { server: unknown }).server = { jobs };
});
afterEach(() => cleanup());

const run = { resumes: true, onRun: vi.fn(), busy: false };

describe('JobPastConversation', () => {
  it('shows the ended job’s conversation, read from its transcript', async () => {
    asMember('u_joyce');
    render(<JobPastConversation job={job} run={run} />);

    await waitFor(() => expect(screen.getByText('Show TOP2 and TOP3 in the BEST package row')).toBeTruthy());
    expect(screen.getByText(/both now render under TOP1/)).toBeTruthy();
    expect(jobs.transcript).toHaveBeenCalledWith('job_1');
    expect(screen.getByTestId('job-session-ended').textContent).toContain('session has ended');
  });

  it('offers Resume to the member whose job it is, with no role granting it', async () => {
    asMember('u_joyce');
    render(<JobPastConversation job={job} run={run} />);

    const resume = await screen.findByRole('button', { name: /resume/i });
    fireEvent.click(resume);
    expect(run.onRun).toHaveBeenCalled();
  });

  it('does not offer Resume to a teammate who may only read it', async () => {
    asMember('u_teammate');
    render(<JobPastConversation job={job} run={run} />);

    await waitFor(() => expect(screen.getByText(/both now render under TOP1/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /resume/i })).toBeNull();
  });

  it('says why, instead of a blank pane, when the viewer may not open the job', async () => {
    asMember('u_teammate');
    jobs.transcript.mockResolvedValue({ success: false, refused: true, error: 'Permission denied' });
    render(<JobPastConversation job={job} run={run} />);

    const refused = await screen.findByTestId('job-content-refused');
    expect(refused.textContent).toContain('See everyone’s jobs');
  });

  it('says there is no conversation on file, with Resume still there', async () => {
    asMember('u_joyce');
    jobs.transcript.mockResolvedValue({ success: true, coder: null, sessionId: null, events: [] });
    render(<JobPastConversation job={job} run={run} />);

    expect((await screen.findByTestId('job-no-conversation')).textContent).toContain('No conversation on file');
    expect(screen.getByRole('button', { name: /resume/i })).toBeTruthy();
  });

  it('speaks the member’s language (the Globex team reads Korean)', async () => {
    await i18n.changeLanguage('ko');
    asMember('u_joyce');
    render(<JobPastConversation job={job} run={run} />);

    await waitFor(() => expect(screen.getByTestId('job-session-ended').textContent).toContain('이 작업의 세션이 종료되었습니다.'));
    expect(screen.getByRole('button', { name: /재개/ })).toBeTruthy();
  });

  it('labels a press that would start the coder Run, in the member’s language', async () => {
    await i18n.changeLanguage('ko');
    asMember('u_joyce');
    render(<JobPastConversation job={job} run={{ ...run, resumes: false }} />);

    expect(await screen.findByRole('button', { name: /실행/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /재개/ })).toBeNull();
  });
});
