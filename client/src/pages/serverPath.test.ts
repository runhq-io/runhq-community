import { describe, it, expect } from 'vitest';
import { TOOL_IDS, TOOLS, resolveToolId } from '@runhq/ui';
import {
  buildTabPath,
  buildSelectionPath,
  buildChatDeepLink,
  buildChatRoomLink,
  parseTabPath,
  CHAT_SEGMENT,
  TOOL_LIBRARY_SEGMENT,
  TOOL_LIBRARY_FOCUS_PARAM,
  buildToolLibraryPath,
  buildServerHomePath,
  isServerHomePath,
  isLegacyProjectAgentsPath,
  parseServerHomeSection,
  serverHomeSettingsSection,
  SERVER_HOME_SECTIONS,
  buildServerDashboardPath,
  isServerDashboardPath,
  buildServerReportsPath,
  isServerReportsPath,
  buildServerSettingsPath,
  buildServerSettingsAnchorPath,
  isServerSettingsAnchorId,
  isServerSettingsPath,
  isServerSettingsSection,
  SERVER_SETTINGS_ANCHORS,
  SERVER_SETTINGS_SECTIONS,
  tabForChannelType,
} from './serverPath';

describe('buildTabPath', () => {
  it('builds a non-jobs tab URL', () => {
    expect(buildTabPath('s1', 'p1', 'todo')).toBe('/server/s1/project/p1/tickets');
  });

  it('builds a jobs tab URL with a jobId', () => {
    expect(buildTabPath('s1', 'p1', 'jobs', 'job_9')).toBe('/server/s1/project/p1/jobs/job_9');
  });

  it('builds a jobs tab URL without a jobId', () => {
    expect(buildTabPath('s1', 'p1', 'jobs')).toBe('/server/s1/project/p1/jobs');
  });

  it('round-trips every ToolId through parseTabPath to the same {projectId, selection}', () => {
    for (const tab of TOOL_IDS) {
      const url = buildTabPath('s1', 'p1', tab);
      const parsed = parseTabPath('s1', url);
      expect(parsed.projectId).toBe('p1');
      // A tool whose work moved elsewhere resolves to where it went.
      expect(parsed.selection).toEqual({ kind: 'tab', tab: resolveToolId(tab) });
    }
  });

});

describe('parseTabPath', () => {
  it('parses a jobs path with a jobId', () => {
    expect(parseTabPath('s1', '/server/s1/project/p1/jobs/job_9')).toEqual({
      projectId: 'p1',
      selection: { kind: 'tab', tab: 'jobs' },
      jobId: 'job_9',
    });
  });

  it('parses a commits path (no jobId)', () => {
    expect(parseTabPath('s1', '/server/s1/project/p1/commits')).toEqual({
      projectId: 'p1',
      selection: { kind: 'tab', tab: 'commits' },
      jobId: undefined,
    });
  });

  it('redirects the retired `pulls` segment to the unified Git tab (`commits`)', () => {
    expect(parseTabPath('s1', '/server/s1/project/p1/pulls')).toEqual({
      projectId: 'p1',
      selection: { kind: 'tab', tab: 'commits' },
      jobId: undefined,
    });
  });

  it('returns projectId with selection undefined for an unknown segment', () => {
    expect(parseTabPath('s1', '/server/s1/project/p1/bogus')).toEqual({
      projectId: 'p1',
      selection: undefined,
      jobId: undefined,
    });
  });

  it('returns {} for a non-project path', () => {
    expect(parseTabPath('s1', '/server/s1/dashboard')).toEqual({});
  });

  it('returns {} for a bare server path', () => {
    expect(parseTabPath('s1', '/server/s1')).toEqual({});
  });

  it('returns {} for the server-home path', () => {
    expect(parseTabPath('s1', '/server/s1/home')).toEqual({});
  });
});

describe('buildServerHomePath / isServerHomePath', () => {
  it('builds the server-home path', () => {
    expect(buildServerHomePath('s1')).toBe('/server/s1/home');
  });

  it('recognizes the server-home path', () => {
    expect(isServerHomePath('s1', '/server/s1/home')).toBe(true);
  });

  it('is not the server-home path for a project tab, bare server, or other server', () => {
    expect(isServerHomePath('s1', '/server/s1/project/p1/jobs')).toBe(false);
    expect(isServerHomePath('s1', '/server/s1')).toBe(false);
    expect(isServerHomePath('s1', '/server/s2/home')).toBe(false);
  });

  it('round-trips build → isServerHomePath', () => {
    expect(isServerHomePath('s1', buildServerHomePath('s1'))).toBe(true);
  });

  it('builds section paths (the Dashboard is the bare home path)', () => {
    expect(buildServerHomePath('s1', 'dashboard')).toBe('/server/s1/home');
    expect(buildServerHomePath('s1', 'pulls')).toBe('/server/s1/home/pulls');
    expect(buildServerHomePath('s1', 'marketing')).toBe('/server/s1/home/marketing');
  });

  it('builds account-settings section paths, with Account itself as the bare /settings', () => {
    expect(buildServerHomePath('s1', 'settings/account')).toBe('/server/s1/home/settings');
    expect(buildServerHomePath('s1', 'settings/usage')).toBe('/server/s1/home/settings/usage');
    expect(buildServerHomePath('s1', 'settings/billing')).toBe('/server/s1/home/settings/billing');
  });

  it('recognizes section paths as server-home paths', () => {
    expect(isServerHomePath('s1', '/server/s1/home/pulls')).toBe(true);
    expect(isServerHomePath('s1', '/server/s1/home/settings/usage')).toBe(true);
    expect(isServerHomePath('s1', '/server/s1/home/bogus')).toBe(false);
    expect(isServerHomePath('s1', '/server/s1/home/pulls/extra')).toBe(false);
    expect(isServerHomePath('s1', '/server/s1/home/settings/bogus')).toBe(false);
    expect(isServerHomePath('s1', '/server/s1/home/settings/usage/extra')).toBe(false);
  });

  it('parses the section out of a home path (bare /home = Dashboard)', () => {
    expect(parseServerHomeSection('s1', '/server/s1/home')).toBe('dashboard');
    expect(parseServerHomeSection('s1', '/server/s1/home/dashboard')).toBe('dashboard');
    expect(parseServerHomeSection('s1', '/server/s1/home/pulls')).toBe('pulls');
    expect(parseServerHomeSection('s1', '/server/s1/home/marketing')).toBe('marketing');
    expect(parseServerHomeSection('s1', '/server/s1/home/settings')).toBe('settings/account');
    expect(parseServerHomeSection('s1', '/server/s1/home/settings/usage')).toBe('settings/usage');
    expect(parseServerHomeSection('s1', '/server/s1/project/p1/jobs')).toBeNull();
    expect(parseServerHomeSection('s1', '/server/s2/home')).toBeNull();
  });

  it('round-trips every section through build → parse', () => {
    for (const section of SERVER_HOME_SECTIONS) {
      expect(parseServerHomeSection('s1', buildServerHomePath('s1', section))).toBe(section);
    }
  });

  // The old server roster and the retired hub Billing page both have a home in
  // the new hub — old links land there instead of 404ing.
  it('maps legacy hub URLs onto their successors', () => {
    expect(parseServerHomeSection('s1', '/server/s1/home/servers')).toBe('dashboard');
    expect(isServerHomePath('s1', '/server/s1/home/servers')).toBe(true);
    expect(parseServerHomeSection('s1', '/server/s1/home/billing')).toBe('settings/billing');
    expect(isServerHomePath('s1', '/server/s1/home/billing')).toBe(true);
  });

  it('extracts the account-settings section from a settings hub section', () => {
    expect(serverHomeSettingsSection('settings/usage')).toBe('usage');
    expect(serverHomeSettingsSection('settings/account')).toBe('account');
    expect(serverHomeSettingsSection('pulls')).toBeNull();
    expect(serverHomeSettingsSection('dashboard')).toBeNull();
  });
});

describe('isLegacyProjectAgentsPath', () => {
  // Agents stopped being a project tab (it was never project-scoped) and
  // lives in Server settings; the old tab URL is recognised so it can redirect.
  it('matches the retired /project/:pid/agents tab URL and nothing else', () => {
    expect(isLegacyProjectAgentsPath('s1', '/server/s1/project/p1/agents')).toBe(true);
    expect(isLegacyProjectAgentsPath('s1', '/server/s1/project/p1/agents/')).toBe(true);
    expect(isLegacyProjectAgentsPath('s1', '/server/s1/project/p1/jobs')).toBe(false);
    expect(isLegacyProjectAgentsPath('s1', '/server/s1/project/p1')).toBe(false);
    expect(isLegacyProjectAgentsPath('s1', '/server/s2/project/p1/agents')).toBe(false);
    expect(isLegacyProjectAgentsPath('s1', '/server/s1/settings?section=agents')).toBe(false);
  });
  it('is no longer a tab: parseTabPath yields no selection for it', () => {
    expect(parseTabPath('s1', '/server/s1/project/p1/agents').selection).toBeUndefined();
  });
});

describe('buildServerDashboardPath / isServerDashboardPath', () => {
  it('builds the dashboard path', () => {
    expect(buildServerDashboardPath('s1')).toBe('/server/s1/dashboard');
  });

  it('round-trips build → isServerDashboardPath', () => {
    expect(isServerDashboardPath('s1', buildServerDashboardPath('s1'))).toBe(true);
  });

  it('is not the dashboard path for home, project tabs, bare server, or other servers', () => {
    expect(isServerDashboardPath('s1', '/server/s1/home')).toBe(false);
    expect(isServerDashboardPath('s1', '/server/s1/project/p1/jobs')).toBe(false);
    expect(isServerDashboardPath('s1', '/server/s1')).toBe(false);
    expect(isServerDashboardPath('s1', '/server/s2/dashboard')).toBe(false);
    expect(isServerDashboardPath('s1', '/server/s1/dashboard/extra')).toBe(false);
  });
});

describe('buildServerReportsPath / isServerReportsPath', () => {
  it('builds the server-wide reports path', () => {
    expect(buildServerReportsPath('s1')).toBe('/server/s1/reports');
  });

  it('round-trips build → isServerReportsPath', () => {
    expect(isServerReportsPath('s1', buildServerReportsPath('s1'))).toBe(true);
  });

  it('is not the server reports path for the project Reports tool, the dashboard, or other servers', () => {
    expect(isServerReportsPath('s1', buildTabPath('s1', 'p1', 'reports'))).toBe(false);
    expect(isServerReportsPath('s1', '/server/s1/dashboard')).toBe(false);
    expect(isServerReportsPath('s1', '/server/s1')).toBe(false);
    expect(isServerReportsPath('s1', '/server/s2/reports')).toBe(false);
    expect(isServerReportsPath('s1', '/server/s1/reports/extra')).toBe(false);
  });
});

describe('buildServerSettingsPath / isServerSettingsPath', () => {
  it('builds the server-settings path', () => {
    expect(buildServerSettingsPath('s1')).toBe('/server/s1/settings');
  });

  it('round-trips build → isServerSettingsPath', () => {
    expect(isServerSettingsPath('s1', buildServerSettingsPath('s1'))).toBe(true);
  });

  it('is not the settings path for home, project tabs, bare server, or other servers', () => {
    expect(isServerSettingsPath('s1', '/server/s1/home')).toBe(false);
    expect(isServerSettingsPath('s1', '/server/s1/project/p1/jobs')).toBe(false);
    expect(isServerSettingsPath('s1', '/server/s1')).toBe(false);
    expect(isServerSettingsPath('s1', '/server/s2/settings')).toBe(false);
    expect(isServerSettingsPath('s1', '/server/s1/settings/extra')).toBe(false);
  });

  it('deep-links to a section via the ?section= param the page reads', () => {
    expect(buildServerSettingsPath('s1', 'projects')).toBe('/server/s1/settings?section=projects');
    expect(buildServerSettingsPath('s1', 'machine')).toBe('/server/s1/settings?section=machine');
  });

  it('leaves the default section implicit, matching what the page writes back', () => {
    expect(buildServerSettingsPath('s1', 'general')).toBe('/server/s1/settings');
  });

  it('still parses as the settings path with a section attached', () => {
    // isServerSettingsPath takes a pathname, so the query never reaches it —
    // asserted here because callers pass the built path around as one string.
    const [pathname] = buildServerSettingsPath('s1', 'projects').split('?');
    expect(isServerSettingsPath('s1', pathname)).toBe(true);
  });
});

describe('buildServerSettingsAnchorPath / isServerSettingsAnchorId', () => {
  it('deep-links to a block inside a section: the section param plus the block id as the hash', () => {
    expect(buildServerSettingsAnchorPath('s1', SERVER_SETTINGS_ANCHORS.jobQueue))
      .toBe('/server/s1/settings?section=jobs#job-queue');
  });

  it("every anchor names a section the page has, so the hash can never point into a section that won't render it", () => {
    for (const anchor of Object.values(SERVER_SETTINGS_ANCHORS)) {
      expect(isServerSettingsSection(anchor.section)).toBe(true);
      expect(buildServerSettingsAnchorPath('s1', anchor)).toBe(`${buildServerSettingsPath('s1', anchor.section)}#${anchor.id}`);
    }
  });

  it('narrows a URL hash to a declared anchor id and nothing else', () => {
    for (const anchor of Object.values(SERVER_SETTINGS_ANCHORS)) {
      expect(isServerSettingsAnchorId(anchor.id)).toBe(true);
    }
    expect(isServerSettingsAnchorId('')).toBe(false);
    expect(isServerSettingsAnchorId('cpuQueueThreshold')).toBe(false);
    expect(isServerSettingsAnchorId(null)).toBe(false);
    expect(isServerSettingsAnchorId(undefined)).toBe(false);
  });
});

describe('isServerSettingsSection', () => {
  it('accepts every declared section', () => {
    for (const section of SERVER_SETTINGS_SECTIONS) {
      expect(isServerSettingsSection(section)).toBe(true);
    }
  });

  it('rejects unknown, empty and missing values', () => {
    expect(isServerSettingsSection('nope')).toBe(false);
    expect(isServerSettingsSection('')).toBe(false);
    expect(isServerSettingsSection(null)).toBe(false);
    expect(isServerSettingsSection(undefined)).toBe(false);
  });
});

describe('tabForChannelType', () => {
  it('maps known channel types to their tab', () => {
    expect(tabForChannelType('todo', 'todo')).toBe('todo');
    expect(tabForChannelType('browser', 'browser')).toBe('preview');
    expect(tabForChannelType('preview', undefined)).toBe('preview');
    expect(tabForChannelType('files', 'files')).toBe('files');
  });

  it('falls back to the chat channel name when type is chat', () => {
    expect(tabForChannelType('chat', 'todo')).toBe('todo');
  });

  it('falls back to the jobs tab for unknown/chat channels', () => {
    expect(tabForChannelType('chat', 'general')).toBe('jobs');
    expect(tabForChannelType(undefined, undefined)).toBe('jobs');
  });
});

describe('the tool library in the URL', () => {
  it('TOOL_LIBRARY_SEGMENT is no tool\'s segment', () => {
    // A tool on this segment would make /project/:pid/tools ambiguous — and
    // the catalog is meant to grow, so this is the guard that keeps it so.
    expect(TOOL_IDS.some((t) => TOOLS[t].segment === TOOL_LIBRARY_SEGMENT)).toBe(false);
  });

  it('builds the library URL, with and without a tool to land on', () => {
    expect(buildToolLibraryPath('s1', 'p1')).toBe('/server/s1/project/p1/tools');
    expect(buildToolLibraryPath('s1', 'p1', 'revenue'))
      .toBe(`/server/s1/project/p1/tools?${TOOL_LIBRARY_FOCUS_PARAM}=revenue`);
  });

  it('parses the library as a selection of its own, not as a tool', () => {
    expect(parseTabPath('s1', buildToolLibraryPath('s1', 'p1')))
      .toEqual({ projectId: 'p1', selection: { kind: 'library' }, jobId: undefined });
  });

  it('round-trips through buildSelectionPath', () => {
    expect(buildSelectionPath('s1', 'p1', { kind: 'library' })).toBe('/server/s1/project/p1/tools');
  });
});

describe('chat room deep links in the URL', () => {
  it('CHAT_SEGMENT is no tab\'s segment', () => {
    // A tab on this segment would make /project/:pid/chat ambiguous.
    expect(TOOL_IDS.some((t) => TOOLS[t].segment === CHAT_SEGMENT)).toBe(false);
  });

  // A room is not a pane selection: the link names the room to open the chat
  // dock on, and the project settles on its remembered tool underneath.
  it('builds and parses a chat deep link as a room, not a selection', () => {
    const path = buildChatDeepLink('s1', 'p1', 'c1');
    expect(path).toBe('/server/s1/project/p1/chat/c1');
    expect(parseTabPath('s1', path)).toEqual({ projectId: 'p1', chatChannelId: 'c1' });
  });

  // A room's SHAREABLE link — what "Share link" copies and a mention
  // notification opens: the deep link for a project room; for a room outside
  // any project the `/channel/:cid` route, which opens the dock the same way.
  it('links a room by its project, or by the channel route when it has none', () => {
    expect(buildChatRoomLink('s1', 'p1', 'c1')).toBe(buildChatDeepLink('s1', 'p1', 'c1'));
    expect(buildChatRoomLink('s1', null, 'c1')).toBe('/server/s1/channel/c1');
    expect(buildChatRoomLink('s1', undefined, 'c1')).toBe('/server/s1/channel/c1');
  });

  it('round-trips every tab', () => {
    for (const tab of TOOL_IDS) {
      const sel = { kind: 'tab', tab } as const;
      expect(parseTabPath('s1', buildSelectionPath('s1', 'p1', sel)).selection).toEqual({ kind: 'tab', tab: resolveToolId(tab) });
    }
  });

  it('keeps the jobId arm working for the jobs tab', () => {
    const path = buildSelectionPath('s1', 'p1', { kind: 'tab', tab: 'jobs' }, 'j1');
    expect(path).toBe('/server/s1/project/p1/jobs/j1');
    expect(parseTabPath('s1', path)).toEqual({
      projectId: 'p1', selection: { kind: 'tab', tab: 'jobs' }, jobId: 'j1',
    });
  });

  it('treats a chat path with no channel id as naming nothing (the project settles on its tool)', () => {
    expect(parseTabPath('s1', '/server/s1/project/p1/chat')).toEqual({ projectId: 'p1' });
  });

  it('still migrates the retired `pulls` segment to the Git tab', () => {
    expect(parseTabPath('s1', '/server/s1/project/p1/pulls').selection)
      .toEqual({ kind: 'tab', tab: 'commits' });
  });
});
