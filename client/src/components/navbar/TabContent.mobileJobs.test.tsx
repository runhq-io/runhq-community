// @vitest-environment jsdom
/**
 * The jobs pane on a narrow viewport is a master-detail flow, Discord-style:
 * the list owns the full width until a job is picked, then the job owns it,
 * and a back control in the job's header returns to the list.
 *
 * Before this, the pane kept its desktop shape at every width — a fixed
 * 240px list beside the job — so on a phone the job panel was a sliver.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useProjectStore, useJobStore, useChannelStore } from '@runhq/ui';
import { TabContent } from './TabContent';

// The viewport, swapped per test.
let isMobile = false;
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => isMobile }));

// JobView echoes whether it was handed a back control, and lets a test press
// it — the pane decides WHEN a job gets one, JobView only renders it.
vi.mock('../JobView', () => {
  const C = ({ onBack }: { onBack?: () => void }) => (
    <div data-testid="job-view">
      JOB_VIEW
      {onBack && <button type="button" onClick={onBack}>BACK_TO_JOBS</button>}
    </div>
  );
  return { JobView: C, default: C };
});
vi.mock('./JobsSidebar', () => ({
  JobsSidebar: () => <div data-testid="jobs-sidebar">JOBS_SIDEBAR</div>,
  default: () => <div data-testid="jobs-sidebar">JOBS_SIDEBAR</div>,
}));
// Not under test; keep the module graph light.
vi.mock('../TodoView', () => ({ TodoView: () => null, default: () => null }));
vi.mock('../FilesChannelView', () => ({ FilesChannelView: () => null }));
vi.mock('../ProjectWorkspaceView', () => ({ ProjectWorkspaceView: () => null, default: () => null }));
vi.mock('../../pages/ProjectSettingsPage', () => ({ ProjectSettingsPage: () => null }));
vi.mock('./GitView', () => ({ GitView: () => null, default: () => null }));
vi.mock('../ChannelView', () => ({ ChannelView: () => null, default: () => null }));

const PROJECT_ID = 'p1';

function seedJob(id: string) {
  useJobStore.setState({
    jobs: new Map([[id, { id, name: 'Job', status: 'idle', channelId: 'jc1', projectId: PROJECT_ID } as any]]),
    selectedJobId: id,
  });
}

function renderJobsTab(selectedJobId: string | null) {
  return render(
    <MemoryRouter>
      <TabContent
        projectId={PROJECT_ID}
        selection={{ kind: 'tab', tab: 'jobs' }}
        onSelectJob={() => {}}
        selectedJobId={selectedJobId}
        isAdmin={false}
      />
    </MemoryRouter>,
  );
}

/** Whether an element (or an ancestor) is display:none — the pane's
 *  mounted-but-hidden idiom, as opposed to being unmounted. */
function isDisplayed(el: HTMLElement | null): boolean {
  for (let node = el; node; node = node.parentElement) {
    if (node.style.display === 'none') return false;
  }
  return el !== null;
}

describe('TabContent jobs tab — mobile master-detail', () => {
  beforeEach(() => {
    isMobile = false;
    useProjectStore.setState({
      projects: new Map([[PROJECT_ID, { id: PROJECT_ID, name: 'Proj', startingFolder: '/p' } as any]]),
    });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null });
    useChannelStore.setState({ channels: new Map() });
  });

  it('mobile, no job selected: the list is the whole pane — no "Select a job" placeholder', () => {
    isMobile = true;
    renderJobsTab(null);
    expect(isDisplayed(screen.getByTestId('jobs-sidebar'))).toBe(true);
    expect(screen.queryByText('Select a job')).toBeNull();
    expect(screen.queryByTestId('job-view')).toBeNull();
  });

  it('mobile, job selected: the job takes the pane and the list stays mounted but hidden', () => {
    isMobile = true;
    seedJob('j1');
    renderJobsTab('j1');
    expect(isDisplayed(screen.getByTestId('job-view'))).toBe(true);
    // Mounted — its rows, fetches and scroll survive the round trip — but
    // off screen while the job owns the width.
    expect(isDisplayed(screen.getByTestId('jobs-sidebar'))).toBe(false);
  });

  it('mobile: the job gets a back control that deselects it, returning to the list', () => {
    isMobile = true;
    seedJob('j1');
    renderJobsTab('j1');
    fireEvent.click(screen.getByText('BACK_TO_JOBS'));
    expect(useJobStore.getState().selectedJobId).toBeNull();
  });

  it('desktop, job selected: list and job sit side by side, and the job has no back control', () => {
    isMobile = false;
    seedJob('j1');
    renderJobsTab('j1');
    expect(isDisplayed(screen.getByTestId('jobs-sidebar'))).toBe(true);
    expect(isDisplayed(screen.getByTestId('job-view'))).toBe(true);
    expect(screen.queryByText('BACK_TO_JOBS')).toBeNull();
  });

  it('desktop, no job selected: the placeholder column stays', () => {
    isMobile = false;
    renderJobsTab(null);
    expect(screen.getByText('Select a job')).toBeTruthy();
  });
});
