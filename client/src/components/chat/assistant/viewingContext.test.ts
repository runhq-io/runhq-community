/**
 * The page → surface mapping the chat sidebar shows and sends.
 *
 * Everything here goes through the pure `resolveViewingContext`, so a URL the
 * shell can produce is checked against the surface the agent will be handed —
 * no router, no stores, no DOM.
 */
import { describe, it, expect } from 'vitest';
import { resolveViewingContext, viewingHeaderLine, type ViewingLookups } from './viewingContext';

const SERVER = 's1';

const names: ViewingLookups = {
  projectName: (id) => (id === 'p1' ? 'initech-mono' : null),
  jobName: (id) => (id === 'j1' ? 'fix login' : null),
  toolPlace: (_id, tool) => (tool === 'users' ? 'users' : undefined),
};

const at = (pathname: string, search = '') => resolveViewingContext(SERVER, { pathname, search }, names);

describe('resolveViewingContext', () => {
  it('names a project tab by its label and its navigate id', () => {
    const ctx = at('/server/s1/project/p1/jobs');
    expect(ctx?.view).toEqual({ kind: 'project_tab', projectId: 'p1', tab: 'jobs' });
    expect(ctx?.label).toBe('initech-mono › Jobs');
    expect(ctx?.projectName).toBe('initech-mono');
  });

  it('narrows to the open job when the URL names one', () => {
    const ctx = at('/server/s1/project/p1/jobs/j1');
    expect(ctx?.view).toEqual({ kind: 'job', projectId: 'p1', jobId: 'j1' });
    expect(ctx?.label).toBe('initech-mono › Jobs › fix login');
    expect(ctx?.jobName).toBe('fix login');
  });

  it('still names the job when its name has not loaded', () => {
    const ctx = at('/server/s1/project/p1/jobs/j-unknown');
    expect(ctx?.view).toEqual({ kind: 'job', projectId: 'p1', jobId: 'j-unknown' });
    expect(ctx?.label).toBe('initech-mono › Jobs');
    expect(ctx?.jobName).toBeNull();
  });

  it('reads the project settings section from `?section=`, and calls a bare URL General', () => {
    expect(at('/server/s1/project/p1/settings', '?section=github')?.view)
      .toEqual({ kind: 'project_settings', projectId: 'p1', section: 'github' });
    expect(at('/server/s1/project/p1/settings', '?section=github')?.label)
      .toBe('initech-mono › Settings › Git');
    expect(at('/server/s1/project/p1/settings')?.view)
      .toEqual({ kind: 'project_settings', projectId: 'p1', section: 'general' });
  });

  it('reads a Deploy settings tab from `&tab=`', () => {
    expect(at('/server/s1/project/p1/settings', '?section=deploy&tab=audits')?.view)
      .toEqual({ kind: 'project_settings', projectId: 'p1', section: 'deploy', tab: 'audits' });
  });

  it('falls back to General on a section the page does not have', () => {
    expect(at('/server/s1/project/p1/settings', '?section=nope')?.view)
      .toEqual({ kind: 'project_settings', projectId: 'p1', section: 'general' });
  });

  // The tool library is a page, not a tool: someone on it is shopping for a
  // tool, which is the one place "there is a tool for that" is the answer
  // they came for — so the agent is told, and told which card if they are on
  // one. A `?tool=` the catalog does not know simply names the library.
  it('names the tool library, and the card when the URL points at one', () => {
    const bare = at('/server/s1/project/p1/tools');
    expect(bare?.view).toEqual({ kind: 'tool_library', projectId: 'p1' });
    expect(bare?.label).toBe('initech-mono › Tool library');

    const card = at('/server/s1/project/p1/tools', '?tool=deploy');
    expect(card?.view).toEqual({ kind: 'tool_library', projectId: 'p1', tool: 'deploy' });
    expect(card?.label).toBe('initech-mono › Tool library › Deploy');

    const nonsense = at('/server/s1/project/p1/tools', '?tool=not-a-tool');
    expect(nonsense?.view).toEqual({ kind: 'tool_library', projectId: 'p1' });
    expect(nonsense?.label).toBe('initech-mono › Tool library');
  });

  it('maps a retired tab segment onto the tab it was folded into', () => {
    const ctx = at('/server/s1/project/p1/pulls');
    expect(ctx?.view).toEqual({ kind: 'project_tab', projectId: 'p1', tab: 'commits' });
    expect(ctx?.label).toBe('initech-mono › Git');
  });

  // The CRM keeps its section in the tab store, not the URL — and "People"
  // and "Calls" are different conversations, so the agent is told which.
  it('gives no other tab a section', () => {
    const everywhere: ViewingLookups = { ...names, toolPlace: (_id, tool) => (tool === 'users' ? 'calls' : undefined) };
    expect(resolveViewingContext(SERVER, { pathname: '/server/s1/project/p1/jobs', search: '' }, everywhere)?.view)
      .toEqual({ kind: 'project_tab', projectId: 'p1', tab: 'jobs' });
  });

  it('falls back to the project id when the project is not in the store', () => {
    expect(at('/server/s1/project/p-gone/todo')?.label).toBe('p-gone › Tickets');
  });

  it('names the server-level pages', () => {
    expect(at('/server/s1/settings', '?section=team')?.view).toEqual({ kind: 'server_settings', section: 'team' });
    expect(at('/server/s1/settings', '?section=team')?.label).toBe('Server settings › Team');
    expect(at('/server/s1/settings')?.view).toEqual({ kind: 'server_settings', section: 'general' });
    expect(at('/server/s1/dashboard')).toMatchObject({ view: { kind: 'dashboard' }, label: 'Dashboard' });
    expect(at('/server/s1/reports')).toMatchObject({ view: { kind: 'server_reports' }, label: 'Server Reports' });
  });

  it('names the Home hub and its account sections', () => {
    expect(at('/server/s1/home')).toMatchObject({ view: { kind: 'home', section: 'dashboard' }, label: 'Home' });
    expect(at('/server/s1/home/pulls')).toMatchObject({ view: { kind: 'home', section: 'pulls' }, label: 'Home › Pulls' });
    expect(at('/server/s1/home/settings/usage'))
      .toMatchObject({ view: { kind: 'home', section: 'settings/usage' }, label: 'Home › Usage' });
  });

  it('names no surface for a project URL that has not settled on a tool yet', () => {
    // The bare project URL and a chat deep link both resolve to the project's
    // remembered tool a moment later; naming one here would name the wrong one.
    expect(at('/server/s1/project/p1')).toMatchObject({ view: null, label: null });
    expect(at('/server/s1/project/p1/chat/c1')).toMatchObject({ view: null, label: null });
  });

  it('keeps the pathname as the fallback when no surface matches', () => {
    expect(at('/somewhere/else')).toEqual({
      view: null, label: null, projectName: null, jobName: null, pathname: '/somewhere/else',
    });
  });

  it('is null with no connected server to resolve paths against', () => {
    expect(resolveViewingContext(null, { pathname: '/server/s1/dashboard', search: '' }, names)).toBeNull();
  });

  it('does not read another server\'s paths as this one\'s', () => {
    expect(at('/server/s2/project/p1/jobs')).toMatchObject({ view: null, label: null });
  });
});

/**
 * What the dock's HEADER shows, which is the wire's line minus the project
 * the header's first line already names. The wire itself (`label`) is never
 * trimmed — every case below checks the two against each other.
 */
describe('viewingHeaderLine', () => {
  it('drops the project when the page is in the same project as the chat', () => {
    const ctx = at('/server/s1/project/p1/jobs/j1');
    expect(ctx?.label).toBe('initech-mono › Jobs › fix login');
    expect(viewingHeaderLine(ctx, 'p1')).toBe('Jobs › fix login');
  });

  it('keeps it when the chat belongs to another project, or to none', () => {
    const ctx = at('/server/s1/project/p1/jobs');
    expect(viewingHeaderLine(ctx, 'p2')).toBe('initech-mono › Jobs');
    expect(viewingHeaderLine(ctx, null)).toBe('initech-mono › Jobs');
  });

  it('leaves a page that has no project of its own alone', () => {
    expect(viewingHeaderLine(at('/server/s1/settings', '?section=team'), 'p1')).toBe('Server settings › Team');
    expect(viewingHeaderLine(at('/server/s1/dashboard'), 'p1')).toBe('Dashboard');
  });

  it('is null where the wire sends nothing', () => {
    expect(viewingHeaderLine(at('/server/s1/project/p1'), 'p1')).toBeNull();
    expect(viewingHeaderLine(null, 'p1')).toBeNull();
    expect(viewingHeaderLine(undefined, 'p1')).toBeNull();
  });

  it('drops a CRUMB, never a text prefix — a project named with the separator survives it', () => {
    // A project really called "a › b" would have its name mangled by anything
    // that split the label on the separator; the crumb is dropped by position
    // in the breadcrumb instead.
    const odd: ViewingLookups = { ...names, projectName: () => 'a › b' };
    const ctx = resolveViewingContext(SERVER, { pathname: '/server/s1/project/p1/jobs', search: '' }, odd);
    expect(ctx?.label).toBe('a › b › Jobs');
    expect(viewingHeaderLine(ctx, 'p1')).toBe('Jobs');
    expect(viewingHeaderLine(ctx, 'p2')).toBe('a › b › Jobs');
  });
});
