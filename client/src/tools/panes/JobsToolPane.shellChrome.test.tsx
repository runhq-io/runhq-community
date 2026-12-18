// @vitest-environment jsdom
/**
 * On a phone an open job takes the shell's top bar away — its own header says
 * where you are and carries the way back — and `<` brings it back over the
 * list. The claim is held only while the job is what is on screen: the Jobs
 * pane stays mounted behind other tools (keep-alive), and a hidden job must
 * not keep the bar away from them.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import type { Job } from '@runhq/server-protocol';
import { ShellChromeProvider, useShellChromeHost } from '../../components/shell/shellChrome';
import { PaneVisibleContext } from '../../components/navbar/paneVisibility';
import { MemoryRouter } from 'react-router-dom';
import { MemoryRouter } from 'react-router-dom';
import { JobsToolPane } from './JobsToolPane';

let mobile = true;
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => mobile }));
vi.mock('../../components/JobView', () => ({ JobView: () => <div>job</div> }));
vi.mock('../../components/navbar/JobsSidebar', () => ({ JobsSidebar: () => <div>list</div> }));

const job = { id: 'job_1', projectId: 'proj_1', name: 'a job' } as unknown as Job;

let barHidden = false;
const Shell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const host = useShellChromeHost();
  barHidden = host.barHidden;
  return <ShellChromeProvider value={host.claim}>{children}</ShellChromeProvider>;
};

const pane = (j: Job | null, visible = true) => (
  <Shell>
    <PaneVisibleContext.Provider value={visible}>
      <MemoryRouter><JobsToolPane projectId="proj_1" job={j} isAdmin onSelectJob={() => {}} /></MemoryRouter>
    </PaneVisibleContext.Provider>
  </Shell>
);

beforeEach(() => {
  mobile = true;
  barHidden = false;
});
afterEach(() => cleanup());

describe('JobsToolPane — the shell bar on a phone', () => {
  it('hides the bar while a job is open, and shows it again once the job is closed', () => {
    const { rerender } = render(pane(job));
    expect(barHidden).toBe(true);

    // `<` deselects the job: the list is back, and so is the bar.
    rerender(pane(null));
    expect(barHidden).toBe(false);
  });

  it('keeps the bar over the jobs list', () => {
    render(pane(null));
    expect(barHidden).toBe(false);
  });

  it('keeps the bar when the Jobs pane is mounted but hidden behind another tool', () => {
    const { rerender } = render(pane(job));
    expect(barHidden).toBe(true);
    rerender(pane(job, false));
    expect(barHidden).toBe(false);
  });

  it('keeps the bar where the list sits beside the job', () => {
    mobile = false;
    render(pane(job));
    expect(barHidden).toBe(false);
  });

  it('gives the bar back when the pane goes away with a job open', () => {
    const tree = (mounted: boolean) => (
      <Shell>
        {mounted && <MemoryRouter><JobsToolPane projectId="proj_1" job={job} isAdmin onSelectJob={() => {}} /></MemoryRouter>}
      </Shell>
    );
    const { rerender } = render(tree(true));
    expect(barHidden).toBe(true);
    // The shell stays (a project switch, another page): the claim is released.
    rerender(tree(false));
    expect(barHidden).toBe(false);
  });
});
