// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { useAppStore, useChannelStore, useChatDockStore, useJobStore, useProjectStore, useTabStore } from '@runhq/ui';
import { resolveAssistantNavigation } from './assistantNavigation';
import { runAssistantClientTool } from './assistantClientTools';

beforeEach(() => {
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', name: 'Webapp', sortOrder: 0 } as any]]), selectedProjectId: null } as any);
  useTabStore.setState({ layouts: {} } as any);
  useTabStore.getState().setSaver(null);
  useJobStore.setState({ selectedJobId: null } as any);
  useChatDockStore.getState().clearAll();
  useAppStore.setState({ projectSettingsSection: null } as any);
});

describe('resolveAssistantNavigation', () => {
  it('opens a project tab: selects the project + tab and builds the canonical URL', () => {
    const r = resolveAssistantNavigation('s1', { kind: 'project_tab', projectId: 'p1', tab: 'deploy' });
    expect(r).toMatchObject({ ok: true, path: '/server/s1/project/p1/deploy' });
    if (!r.ok) return;
    r.apply();
    expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'deploy' });
  });

  it('gives the tool a tab first, so a project whose strip lacks it still switches', () => {
    // The strip renders `stripTabs`; a project shows a subset of the library.
    // Selecting a tool with no tab set a selection nothing could display, and
    // "take me to Deploy" left the user looking at the same page.
    useTabStore.getState().hideTab('p1', 'deploy');
    expect(useTabStore.getState().getLayout('p1').stripTabs).not.toContain('deploy');

    const r = resolveAssistantNavigation('s1', { kind: 'project_tab', projectId: 'p1', tab: 'deploy' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    r.apply();

    const layout = useTabStore.getState().getLayout('p1');
    expect(layout.stripTabs).toContain('deploy');
    expect(layout.selection).toEqual({ kind: 'tab', tab: 'deploy' });
  });

  it('refuses a section a tool does not have', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'project_tab', projectId: 'p1', tab: 'deploy', section: 'campaigns' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('no section "campaigns"') });
  });

  it('opens a job on the jobs tab', () => {
    const r = resolveAssistantNavigation('s1', { kind: 'job', projectId: 'p1', jobId: 'j1' });
    expect(r).toMatchObject({ ok: true, path: '/server/s1/project/p1/jobs/j1' });
    if (r.ok) r.apply();
    expect(useJobStore.getState().selectedJobId).toBe('j1');
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'jobs' });
  });

  it('opens a ticket in Tickets with the ?todo= the tool reads', () => {
    const r = resolveAssistantNavigation('s1', { kind: 'task', projectId: 'p1', taskId: 't 1' });
    expect(r).toMatchObject({ ok: true, path: '/server/s1/project/p1/tickets?todo=t%201', label: 'Opened the ticket' });
    if (r.ok) r.apply();
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'todo' });
  });

  it('opens the SDK section', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'project_settings', projectId: 'p1', section: 'sdk' }))
      .toMatchObject({ ok: true, path: '/server/s1/project/p1/settings?section=sdk' });
  });

  it('opens a Deploy settings tab, and refuses one Deploy does not have', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'project_settings', projectId: 'p1', section: 'deploy', tab: 'audits' }))
      .toMatchObject({ ok: true, path: '/server/s1/project/p1/settings?section=deploy&tab=audits' });
    expect(resolveAssistantNavigation('s1', { kind: 'project_settings', projectId: 'p1', section: 'deploy', tab: 'configuration' }))
      .toMatchObject({ ok: false, error: 'Unknown Deploy settings tab "configuration"' });
  });

  it('opens a project settings section through the settings tab + the store deep link', () => {
    const r = resolveAssistantNavigation('s1', { kind: 'project_settings', projectId: 'p1', section: 'github' });
    expect(r).toMatchObject({ ok: true, path: '/server/s1/project/p1/settings?section=github' });
    if (r.ok) r.apply();
    expect(useAppStore.getState().projectSettingsSection).toBe('github');
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'settings' });
  });

  it('labels each surface the way the action log should read it', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'project_tab', projectId: 'p1', tab: 'commits' })).toMatchObject({ label: 'Opened the Git tab' });
    expect(resolveAssistantNavigation('s1', { kind: 'project_settings', projectId: 'p1', section: 'github' })).toMatchObject({ label: 'Opened Project settings › Git' });
    expect(resolveAssistantNavigation('s1', { kind: 'project_settings', projectId: 'p1' })).toMatchObject({ label: 'Opened Project settings' });
    expect(resolveAssistantNavigation('s1', { kind: 'server_settings', section: 'team' })).toMatchObject({ label: 'Opened Server settings › Team' });
    expect(resolveAssistantNavigation('s1', { kind: 'home', section: 'settings/billing' })).toMatchObject({ label: 'Opened Home › Billing' });
    expect(resolveAssistantNavigation('s1', { kind: 'home' })).toMatchObject({ label: 'Opened Home' });
    expect(resolveAssistantNavigation('s1', { kind: 'dashboard' })).toMatchObject({ label: 'Opened the Dashboard' });
  });

  it('opens server settings, home sections and the dashboard by URL', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'server_settings', section: 'team' })).toMatchObject({ ok: true, path: '/server/s1/settings?section=team' });
    expect(resolveAssistantNavigation('s1', { kind: 'server_settings' })).toMatchObject({ ok: true, path: '/server/s1/settings' });
    expect(resolveAssistantNavigation('s1', { kind: 'home', section: 'settings/billing' })).toMatchObject({ ok: true, path: '/server/s1/home/settings/billing' });
    expect(resolveAssistantNavigation('s1', { kind: 'home' })).toMatchObject({ ok: true, path: '/server/s1/home' });
    expect(resolveAssistantNavigation('s1', { kind: 'dashboard' })).toMatchObject({ ok: true, path: '/server/s1/dashboard' });
    expect(resolveAssistantNavigation('s1', { kind: 'server_reports' })).toMatchObject({ ok: true, path: '/server/s1/reports' });
  });

  it('opens a chat room in the sidebar; refuses an unknown room', () => {
    useChannelStore.setState({ channels: new Map([['c9', { id: 'c9', projectId: 'p1', type: 'chat', name: 'general' } as any]]) } as any);
    const r = resolveAssistantNavigation('s1', { kind: 'chat_room', channelId: 'c9' });
    expect(r).toMatchObject({ ok: true, label: 'Opened #general' });
    if (r.ok) r.apply();
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c9' } });
    expect(resolveAssistantNavigation('s1', { kind: 'chat_room', channelId: 'nope' })).toMatchObject({ ok: false });
  });

  it('opens the tool library, and lands on one tool`s card when the agent named one', () => {
    const plain = resolveAssistantNavigation('s1', { kind: 'tool_library', projectId: 'p1' });
    expect(plain).toMatchObject({ ok: true, path: '/server/s1/project/p1/tools', label: 'Opened the tool library' });
    if (!plain.ok) return;
    plain.apply();
    expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    // The library is a selection of its own — never a tool, so nothing can
    // give it a tab or a pin.
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'library' });

    expect(resolveAssistantNavigation('s1', { kind: 'tool_library', projectId: 'p1', tool: 'deploy' }))
      .toMatchObject({ ok: true, path: '/server/s1/project/p1/tools?tool=deploy', label: 'Opened the tool library at Deploy' });
    // A retired id is migrated rather than refused, the same as everywhere else.
    expect(resolveAssistantNavigation('s1', { kind: 'tool_library', projectId: 'p1', tool: 'pulls' }))
      .toMatchObject({ ok: true, path: '/server/s1/project/p1/tools?tool=commits' });
  });

  it('refuses a tool library card for a tool that does not exist, rather than opening a page that scrolls nowhere', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'tool_library', projectId: 'p1', tool: 'nonsense' }))
      .toMatchObject({ ok: false, error: 'Unknown tool "nonsense"' });
    expect(resolveAssistantNavigation('s1', { kind: 'tool_library', projectId: 'zz' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('No project') });
  });

  it('knows no "chat" tab — chat is the sidebar, reached as a room', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'project_tab', projectId: 'p1', tab: 'chat' })).toMatchObject({ ok: false, error: expect.stringContaining('Unknown tab') });
  });

  it('refuses ids the client does not know rather than opening a blank page', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'project_tab', projectId: 'nope', tab: 'jobs' })).toMatchObject({ ok: false, error: expect.stringContaining('No project') });
    expect(resolveAssistantNavigation('s1', { kind: 'project_tab', projectId: 'p1', tab: 'nonsense' })).toMatchObject({ ok: false, error: expect.stringContaining('Unknown tab') });
    expect(resolveAssistantNavigation('s1', { kind: 'project_settings', projectId: 'p1', section: 'nope' })).toMatchObject({ ok: false });
    expect(resolveAssistantNavigation('s1', { kind: 'server_settings', section: 'nope' })).toMatchObject({ ok: false });
    expect(resolveAssistantNavigation('s1', { kind: 'home', section: 'nope' })).toMatchObject({ ok: false });
  });

  it('validates the focus anchor against the protocol list and carries it through', () => {
    expect(resolveAssistantNavigation('s1', { kind: 'project_settings', projectId: 'p1', section: 'github', focus: 'github-link' }))
      .toMatchObject({ ok: true, focus: 'github-link' });
    expect(resolveAssistantNavigation('s1', { kind: 'dashboard', focus: 'nope' as never }))
      .toMatchObject({ ok: false, error: 'Unknown focus anchor "nope"' });
    expect(resolveAssistantNavigation('s1', { kind: 'dashboard' })).not.toHaveProperty('focus');
  });
});

describe('runAssistantClientTool', () => {
  it('refuses a tool that is not in the protocol\'s client tool set', async () => {
    const r = await runAssistantClientTool('rm_rf', {}, { serverId: 's1', navigate: () => {} });
    expect(r).toEqual({ ok: false, result: { error: 'This client does not run a tool named rm_rf' } });
  });

  it('navigate applies the selection and pushes the URL; a bad target is an error result, not a throw', async () => {
    const pushed: string[] = [];
    const ok = await runAssistantClientTool('navigate', { target: { kind: 'project_tab', projectId: 'p1', tab: 'todo' } }, { serverId: 's1', navigate: (p) => pushed.push(p) });
    expect(ok).toEqual({ ok: true, result: {
      summary: 'Opened the Tickets tab',
      path: '/server/s1/project/p1/tickets',
      // The surface it took you to rides back on the result, so the action
      // log's chip can be a way BACK there (see `AssistantAction.target`).
      target: { kind: 'project_tab', projectId: 'p1', tab: 'todo' },
    } });
    expect(pushed).toEqual(['/server/s1/project/p1/tickets']);
    const bad = await runAssistantClientTool('navigate', { target: { kind: 'project_tab', projectId: 'zz', tab: 'todo' } }, { serverId: 's1', navigate: (p) => pushed.push(p) });
    expect(bad).toMatchObject({ ok: false, result: { error: expect.stringContaining('No project') } });
    expect(pushed).toHaveLength(1);
  });

  it('create_job requires a task or a prompt and a known project', async () => {
    const host = { serverId: 's1', navigate: () => {} };
    expect(await runAssistantClientTool('create_job', { projectId: 'p1' }, host)).toMatchObject({ ok: false, result: { error: 'Either taskId or prompt is required' } });
    expect(await runAssistantClientTool('create_job', { projectId: 'zz', prompt: 'x' }, host)).toMatchObject({ ok: false, result: { error: expect.stringContaining('No project') } });
  });
});
