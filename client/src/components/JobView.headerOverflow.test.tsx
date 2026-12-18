// @vitest-environment jsdom
/**
 * The job header is ONE ROW again.
 *
 * It used to lay out the whole cluster — task status, branch, refresh, PR
 * audit, merge state, View Task, API cost, Preview — side by side. Below
 * ~850px of HEADER width (a 1470px desktop leaves the job pane ~560px once
 * the jobs list, the project sidebar and the chat dock have taken theirs)
 * that wrapped onto a second row, and a fat cluster onto a third: a third of
 * the pane's height spent on controls above the chat.
 *
 * A job header answers two questions — what is this task's status, and can
 * this work land — so the task status and the merge status keep their chips
 * and everything else moved behind [⋯].
 *
 * The menu HOSTS the real controls (the audit chip with its findings popover,
 * the preview start/stop control) rather than stand-ins for them, so nothing
 * lost a behaviour on the way in. Failures are the deliberate exception: they
 * stay on the row, where they are read.
 *
 * Then the menu itself got pruned ("I never use view pull request or view
 * commits … those can just go inside the details"): it holds what you do to
 * the JOB — Details, the coder pane's other view, Pin, Archive, End/Delete.
 * A job with a task sends its work rows (pull request, commits, merge-status
 * refresh, PR audit, preview) to Details, the task's own [⋯]. Rename is the
 * title's double-click; Switch coder is the composer's coder chip.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore, useAgentStore, useCoderPaneControlStore } from '@runhq/ui';
import { JobHeader, JobHeaderActions } from './JobView';
import { openJobHeaderMenu, jobHeaderMenuTrigger } from '../test/jobHeaderMenu';
import { buildTabPath } from '../pages/serverPath';
import { resetShareOriginForTests } from '../lib/shareLink';
import { mintJobSharePath } from '../utils/jobLink';

// Whether this job has anything to preview — flipped by the last test.
let previewAvailable = true;
vi.mock('../utils/jobLink', async (orig) => ({
  ...(await orig<typeof import('../utils/jobLink')>()),
  mintJobSharePath: vi.fn(),
}));
vi.mock('./JobPreviewControl', () => ({
  JobPreviewControl: () => <button type="button">Preview</button>,
  jobPreviewAvailable: () => previewAvailable,
}));
vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link: { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink,
    loading: false,
    fetchPrAudits: vi.fn(),
    mergePullRequest: vi.fn(),
    requestConflictResolution: vi.fn(),
    requestBaseSync: vi.fn(),
    requestAuditFix: vi.fn(),
  }),
}));
// This job's pull request — mutable, because "does it have one, and in what
// state" is the gate on half of what the menu offers.
let currentPr: { number: number; state: string; isDraft: boolean; url: string } | null = null;
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: () => ({
    pr: currentPr,
    markMerged: vi.fn(),
    mergedIntoBase: false,
    mergedIntoBaseAt: null,
    conflictsWithBase: false,
    ahead: 3,
    statusLoading: false,
    mergeControlsReady: true,
    refresh: vi.fn(),
    probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({
  usePrAudit: () => ({ audit: { id: 'a1', status: 'running', prNumber: 23 }, loaded: true, refresh: vi.fn() }),
}));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));

const requestViewTask = vi.fn();
vi.mock('../stores/todoStore', () => ({
  useTodoStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ requestViewTask }),
    { getState: () => ({ requestViewTask }) },
  ),
}));

const job = {
  id: 'job_1',
  projectId: 'proj_1',
  name: 'make things clickable in chat',
  status: 'running',
  gitBranch: 'ticket-e0000014',
  createdAt: Date.now() - 4 * 3600_000,
} as unknown as Job;

const todo = {
  id: 'todo_1',
  title: 'make things clickable in chat',
  channelId: 'chan_1',
  status: 'in_progress',
} as unknown as Todo;

/**
 * The app's own root. The menu's dismissal rule distinguishes a press inside
 * the app from one in an overlay layer above it (anything portalled outside
 * `#root`), so the tests have to render where the app renders.
 */
let appRoot: HTMLElement;

/** Where a menu row navigated to — the rows that open a tab are deep links. */
function Where() {
  const loc = useLocation();
  return <span data-testid="where">{`${loc.pathname}${loc.search}`}</span>;
}

/** `withTask: false` renders a job started without a task — it has no Details. */
const renderHeader = ({ withTask = true }: { withTask?: boolean } = {}) =>
  render(
    <MemoryRouter>
      <Where />
      <JobHeader
        job={job}
        onClose={() => {}}
        statusSlot={<button type="button" title="Update job status">In Progress</button>}
        actions={<JobHeaderActions job={job} todo={withTask ? todo : undefined} channelId="chan_1" />}
      />
    </MemoryRouter>,
    { container: appRoot },
  );
const renderTaskless = () => renderHeader({ withTask: false });

beforeEach(() => {
  appRoot = document.createElement('div');
  appRoot.id = 'root';
  document.body.appendChild(appRoot);
  previewAvailable = true;
  currentPr = { number: 23, state: 'open', isDraft: false, url: 'https://github.com/acme/app/pull/23' };
  requestViewTask.mockClear();
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  useAgentStore.setState({ conversations: new Map() } as never);
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
});
afterEach(() => { cleanup(); appRoot.remove(); });

describe('JobHeader — the row carries the status, the merge status and [⋯]', () => {
  it('keeps the secondary controls off the row entirely', () => {
    renderHeader();
    const row = screen.getByTestId('job-header-chips');

    // On the row: the two answers the header exists to give.
    expect(within(row).getByTitle('Update job status')).toBeTruthy();
    expect(within(row).getByRole('button', { name: /^merge$/i })).toBeTruthy();
    expect(within(row).getByTestId('job-header-menu-trigger')).toBeTruthy();

    // Not on the row: everything that used to make it two.
    expect(within(row).queryByRole('button', { name: /refresh merge status/i })).toBeNull();
    expect(within(row).queryByRole('button', { name: /details/i })).toBeNull();
    expect(within(row).queryByRole('button', { name: /^preview$/i })).toBeNull();
    expect(within(row).queryByTitle(/View commits on/)).toBeNull();
  });

  it('sends a task job\'s work rows to Details, first in the menu', () => {
    renderHeader();
    const menu = openJobHeaderMenu();

    const rows = within(menu).getAllByRole('button');
    expect(rows[0].textContent).toBe('Details');
    // All of these are in Details' own [⋯] (TodoDetailPanel).
    expect(within(menu).queryByRole('button', { name: /refresh merge status/i })).toBeNull();
    expect(within(menu).queryByRole('button', { name: /view commits on/i })).toBeNull();
    expect(within(menu).queryByRole('button', { name: /view pull request/i })).toBeNull();
    expect(within(menu).queryByText('PR audit')).toBeNull();
    expect(within(menu).queryByRole('button', { name: /^preview$/i })).toBeNull();
  });

  it('does not repeat Rename — the title renames on double-click', () => {
    const mayManage = { lifecycle: { endSession: () => {}, deleteJob: () => {} } };
    render(
      <MemoryRouter>
        <JobHeader job={job} onClose={() => {}} actions={<JobHeaderActions job={job} todo={todo} channelId="chan_1" {...mayManage} />} />
      </MemoryRouter>,
      { container: appRoot },
    );
    const menu = openJobHeaderMenu();
    expect(within(menu).getByRole('button', { name: 'Pin' })).toBeTruthy();
    expect(within(menu).queryByRole('button', { name: 'Rename' })).toBeNull();
  });

  it('keeps the work rows on a job with no task — there is no Details to hold them', () => {
    renderTaskless();
    const menu = openJobHeaderMenu();

    expect(within(menu).queryByRole('button', { name: /details/i })).toBeNull();
    expect(within(menu).getByRole('button', { name: /refresh merge status/i })).toBeTruthy();
    expect(within(menu).getByRole('button', { name: 'View commits on ticket-e0000014' })).toBeTruthy();
    // The real controls, not stand-ins: the audit chip and the preview
    // control themselves, each under a label saying what it is about. The
    // audit chip is live — it says the audit is running, as it would on the
    // row — and the preview control is the very component the task panel
    // mounts.
    expect(within(menu).getByText('PR audit')).toBeTruthy();
    expect(within(menu).getByText('Auditing…')).toBeTruthy();
    expect(within(menu).getByRole('button', { name: /^preview$/i })).toBeTruthy();
  });

  /**
   * The branch is the one piece of free-form text in this cluster. On the row
   * it could only ever be an unlabelled glyph (spelled out, `ticket-e0000002`
   * in mono cost ~120px and was the single biggest reason the row ran out of
   * width); a menu row has room to name it.
   */
  describe('the coder pane\'s other view', () => {
    const publish = (over: Record<string, unknown> = {}) => {
      const show = vi.fn();
      useCoderPaneControlStore.getState().publish('job_1', { view: 'chat', chatDisabled: false, terminalDisabled: false, blocker: null, show, ...over });
      return show;
    };
    afterEach(() => useCoderPaneControlStore.setState({ panes: {} }));

    it('offers the terminal from Formatted', () => {
      const show = publish();
      renderHeader();
      fireEvent.click(within(openJobHeaderMenu()).getByRole('button', { name: 'Show terminal' }));
      expect(show).toHaveBeenCalledWith('terminal');
    });

    it('offers Formatted back from the terminal', () => {
      const show = publish({ view: 'terminal' });
      renderHeader();
      fireEvent.click(within(openJobHeaderMenu()).getByRole('button', { name: 'Show formatted' }));
      expect(show).toHaveBeenCalledWith('chat');
    });

    it('says why Formatted cannot be opened', () => {
      publish({ view: 'terminal', chatDisabled: true, blocker: 'Free the shell first' });
      renderHeader();
      const row = within(openJobHeaderMenu()).getByRole('button', { name: 'Show formatted' }) as HTMLButtonElement;
      expect(row.disabled).toBe(true);
      expect(row.title).toBe('Free the shell first');
    });

    it('is not offered on a job with no coder pane', () => {
      renderHeader();
      expect(within(openJobHeaderMenu()).queryByRole('button', { name: /^show (terminal|formatted)$/i })).toBeNull();
    });
  });

  /**
   * The job header offers a share link. The link is the short /job/<token>
   * the cloud mints for the job (<the app>/job/<some unique string>), not the job's
   * long /server/…/project/…/jobs/… address. In RunHQ desktop the page lives
   * at app://runhq, which opens nowhere else, so the link is built on the web
   * app's address the desktop reports.
   */
  describe('Share link', () => {
    let writeText: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      resetShareOriginForTests();
      writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      vi.mocked(mintJobSharePath).mockReset().mockResolvedValue('/job/AbCdEf1234');
    });
    afterEach(() => {
      delete (window as { runhqDesktop?: unknown }).runhqDesktop;
      resetShareOriginForTests();
    });
    const jobPath = '/job/AbCdEf1234';

    it('copies the job\'s own link and says so, with the menu still open', async () => {
      renderHeader();
      fireEvent.click(within(openJobHeaderMenu()).getByRole('button', { name: 'Share link' }));
      expect(await screen.findByRole('button', { name: 'Link copied' })).toBeTruthy();
      expect(writeText).toHaveBeenCalledWith(`${window.location.origin}${jobPath}`);
      expect(mintJobSharePath).toHaveBeenCalledWith(
        { serverId: 'srv_1', projectId: 'proj_1', jobId: 'job_1' },
        expect.objectContaining({ apiUrl: expect.any(String) }),
      );
    });

    it('copies nothing and says so when the cloud cannot mint the link', async () => {
      vi.mocked(mintJobSharePath).mockResolvedValue(null);
      renderHeader();
      fireEvent.click(within(openJobHeaderMenu()).getByRole('button', { name: 'Share link' }));
      expect(await screen.findByRole('button', { name: "Couldn't copy link" })).toBeTruthy();
      expect(writeText).not.toHaveBeenCalled();
    });

    it('is offered on a job with no task too', () => {
      renderTaskless();
      expect(within(openJobHeaderMenu()).getByRole('button', { name: 'Share link' })).toBeTruthy();
    });

    it('in desktop, builds the link on the web app\'s address, not app://runhq', async () => {
      (window as { runhqDesktop?: unknown }).runhqDesktop = {
        kind: 'electron',
        appInfo: async () => ({ version: '0.3.0', platform: 'darwin', arch: 'arm64', webAppUrl: 'https://app.example.com' }),
      };
      renderHeader();
      fireEvent.click(within(openJobHeaderMenu()).getByRole('button', { name: 'Share link' }));
      expect(await screen.findByRole('button', { name: 'Link copied' })).toBeTruthy();
      expect(writeText).toHaveBeenCalledWith(`https://app.example.com${jobPath}`);
    });

    it('in a desktop build that does not know the web address, copies nothing and says so', async () => {
      (window as { runhqDesktop?: unknown }).runhqDesktop = {
        kind: 'electron',
        appInfo: async () => ({ version: '0.2.50', platform: 'darwin', arch: 'arm64' }),
      };
      renderHeader();
      fireEvent.click(within(openJobHeaderMenu()).getByRole('button', { name: 'Share link' }));
      expect(await screen.findByRole('button', { name: "Couldn't copy link" })).toBeTruthy();
      expect(writeText).not.toHaveBeenCalled();
    });
  });

  it('names the branch in full, now that there is room for it', () => {
    renderTaskless();
    const menu = openJobHeaderMenu();
    expect(within(menu).getByText('View commits on ticket-e0000014')).toBeTruthy();
  });

  /**
   * The header row lost its PR pill when it became one row (it said "Merged"
   * a second time beside the task status), and with it the only way from a job
   * to its pull request's diff. On a task's job it is in Details; on a job with no task, here,
   * beside the branch, named the same way: what you will see, by number.
   */
  it('offers the pull request by number, beside the branch', () => {
    renderTaskless();
    const menu = openJobHeaderMenu();
    expect(within(menu).getByRole('button', { name: 'View pull request #23' })).toBeTruthy();
  });

  /**
   * In-app, like every other "View …" row here: the project's Git tab on its
   * Pull Requests sub-tab, deep-linked to THIS PR's diff — the same
   * destination the audit chip's popover opens, not a hop out to github.com
   * (the Merge popover is where the GitHub link lives).
   */
  it('opens that PR in the in-app Pull Requests tab', () => {
    renderTaskless();
    const menu = openJobHeaderMenu();

    fireEvent.click(within(menu).getByRole('button', { name: 'View pull request #23' }));

    expect(screen.getByTestId('where').textContent).toBe(
      `${buildTabPath('srv_1', 'proj_1', 'commits')}?pr=23`,
    );
    expect(screen.queryByTestId('job-header-menu')).toBeNull();
  });

  /**
   * THE REGRESSION CASE: a job whose PR is already merged
   * ("Deployed → production", "Already merged"), which is exactly when there
   * is no Merge button left to reach the PR through. The row is about the
   * pull request's existence, not its state.
   */
  it('still offers it once the PR has merged', () => {
    currentPr = { number: 23, state: 'merged', isDraft: false, url: 'https://github.com/acme/app/pull/23' };
    renderTaskless();
    expect(within(openJobHeaderMenu()).getByRole('button', { name: 'View pull request #23' })).toBeTruthy();
  });

  it('says nothing about a pull request on a branch that has none', () => {
    currentPr = null;
    renderTaskless();
    const menu = openJobHeaderMenu();
    expect(within(menu).queryByRole('button', { name: /view pull request/i })).toBeNull();
    // …and the rest of the menu is untouched.
    expect(within(menu).getByRole('button', { name: 'View commits on ticket-e0000014' })).toBeTruthy();
  });

  it('runs a menu action and closes the menu', () => {
    renderHeader();
    const menu = openJobHeaderMenu();

    fireEvent.click(within(menu).getByRole('button', { name: /details/i }));

    expect(requestViewTask).toHaveBeenCalledWith('todo_1');
    expect(screen.queryByTestId('job-header-menu')).toBeNull();
  });

  it('closes on Escape without running anything, and gives focus back', () => {
    renderHeader();
    openJobHeaderMenu();

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByTestId('job-header-menu')).toBeNull();
    expect(requestViewTask).not.toHaveBeenCalled();
    // The panel is portalled to <body>, so focus left inside it would land on
    // <body> and a keyboard user would lose their place in the header.
    expect(document.activeElement).toBe(screen.getByTestId('job-header-menu-trigger'));
  });

  /**
   * Tab never reaches a panel portalled to the end of <body>, so opening the
   * menu has to move focus into it — otherwise the keyboard path dead-ends at
   * a menu it cannot enter.
   */
  it('moves focus into the menu on open', () => {
    renderHeader();
    const menu = openJobHeaderMenu();

    expect(menu.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(within(menu).getByRole('button', { name: 'Details' }));
  });

  /**
   * A press in a popover one of the menu's own rows opened — portalled to
   * <body>, painted above the panel — is not a press outside the menu:
   * dismissing there would unmount the control between mousedown and click
   * and the click would never land.
   */
  it('survives a press inside a popover its own row opened', () => {
    renderHeader();
    openJobHeaderMenu();

    const overlay = document.createElement('div');
    document.body.appendChild(overlay);
    fireEvent.mouseDown(overlay);
    expect(screen.queryByTestId('job-header-menu')).not.toBeNull();

    // …while a press back in the app closes it as usual.
    fireEvent.mouseDown(appRoot);
    expect(screen.queryByTestId('job-header-menu')).toBeNull();
    overlay.remove();
  });

  /**
   * The API cost is a reading, not a control — it never earned a permanent
   * chip on the row, and it is only worth a menu row once there is a cost.
   */
  it('says nothing about the API cost while there is none', () => {
    renderHeader();
    expect(within(openJobHeaderMenu()).queryByText('API cost')).toBeNull();
  });

  it('reports the API cost in the menu once the job has run up one', () => {
    useAgentStore.setState({
      conversations: new Map([['chan_1', [{ costCents: 123 }, { costCents: 77 }]]]),
    } as never);
    renderHeader();

    const menu = openJobHeaderMenu();
    expect(within(menu).getByText('API cost')).toBeTruthy();
    expect(within(menu).getByText('$2.00')).toBeTruthy();
  });

  /**
   * A [⋯] that opens an empty panel is worse than no [⋯] at all: a job with
   * no branch, no task channel and no preview has nothing to put in it.
   */
  it('offers no [⋯] when there would be nothing in it', () => {
    previewAvailable = false;
    render(
      <MemoryRouter>
        <JobHeader
          job={{ ...job, gitBranch: null } as unknown as Job}
          onClose={() => {}}
          actions={
            <JobHeaderActions
              job={{ ...job, gitBranch: null, projectId: null, previewUrl: null } as unknown as Job}
              todo={{ ...todo, channelId: null } as unknown as Todo}
            />
          }
        />
      </MemoryRouter>,
    );
    expect(jobHeaderMenuTrigger()).toBeNull();
  });
});
