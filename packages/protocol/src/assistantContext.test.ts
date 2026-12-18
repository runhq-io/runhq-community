/**
 * `parseAssistantContext` narrows a browser's claim about what its user is
 * looking at. The value goes straight into a system prompt, so the tests care
 * as much about what it REFUSES as what it keeps.
 */
import { describe, it, expect } from 'vitest';
import { parseAssistantContext, parseAssistantSurface } from './assistant.js';

describe('parseAssistantSurface', () => {
  it('keeps each surface with the fields its kind requires', () => {
    expect(parseAssistantSurface({ kind: 'project_tab', projectId: 'p1', tab: 'jobs' }))
      .toEqual({ kind: 'project_tab', projectId: 'p1', tab: 'jobs' });
    expect(parseAssistantSurface({ kind: 'job', projectId: 'p1', jobId: 'j1' }))
      .toEqual({ kind: 'job', projectId: 'p1', jobId: 'j1' });
    expect(parseAssistantSurface({ kind: 'project_settings', projectId: 'p1', section: 'github' }))
      .toEqual({ kind: 'project_settings', projectId: 'p1', section: 'github' });
    expect(parseAssistantSurface({ kind: 'project_settings', projectId: 'p1', section: 'crm', tab: 'email' }))
      .toEqual({ kind: 'project_settings', projectId: 'p1', section: 'crm', tab: 'email' });
    expect(parseAssistantSurface({ kind: 'server_settings', section: 'team' }))
      .toEqual({ kind: 'server_settings', section: 'team' });
    expect(parseAssistantSurface({ kind: 'home', section: 'settings/usage' }))
      .toEqual({ kind: 'home', section: 'settings/usage' });
    expect(parseAssistantSurface({ kind: 'dashboard' })).toEqual({ kind: 'dashboard' });
    expect(parseAssistantSurface({ kind: 'chat_room', channelId: 'c1' }))
      .toEqual({ kind: 'chat_room', channelId: 'c1' });
    expect(parseAssistantSurface({ kind: 'tool_library', projectId: 'p1' }))
      .toEqual({ kind: 'tool_library', projectId: 'p1' });
    expect(parseAssistantSurface({ kind: 'tool_library', projectId: 'p1', tool: 'revenue' }))
      .toEqual({ kind: 'tool_library', projectId: 'p1', tool: 'revenue' });
  });

  // The library is a surface in BOTH directions — the agent sends people here
  // and reads that they are here — so a browser that says so must survive the
  // narrowing. The card is optional: the library itself is the page.
  it('keeps the tool library without a card, and refuses one with no project', () => {
    expect(parseAssistantSurface({ kind: 'tool_library', projectId: 'p1', tool: 42 }))
      .toEqual({ kind: 'tool_library', projectId: 'p1' });
    expect(parseAssistantSurface({ kind: 'tool_library' })).toBeNull();
  });

  it('drops an optional section that is not a string, keeping the surface', () => {
    expect(parseAssistantSurface({ kind: 'server_settings', section: 42 })).toEqual({ kind: 'server_settings' });
    expect(parseAssistantSurface({ kind: 'project_settings', projectId: 'p1' })).toEqual({ kind: 'project_settings', projectId: 'p1' });
  });

  it('refuses a surface missing a required id, an unknown kind, or a non-object', () => {
    expect(parseAssistantSurface({ kind: 'project_tab', projectId: 'p1' })).toBeNull();
    expect(parseAssistantSurface({ kind: 'job', jobId: 'j1' })).toBeNull();
    expect(parseAssistantSurface({ kind: 'chat_room' })).toBeNull();
    expect(parseAssistantSurface({ kind: 'root_shell', cmd: 'rm -rf /' })).toBeNull();
    expect(parseAssistantSurface('project_tab')).toBeNull();
    expect(parseAssistantSurface(null)).toBeNull();
  });

  it('refuses a field longer than the cap rather than truncating it', () => {
    const long = 'x'.repeat(513);
    expect(parseAssistantSurface({ kind: 'job', projectId: 'p1', jobId: long })).toBeNull();
    expect(parseAssistantSurface({ kind: 'server_settings', section: long })).toEqual({ kind: 'server_settings' });
  });
});

describe('parseAssistantContext', () => {
  it('keeps the view, the label and the names the user sees', () => {
    expect(
      parseAssistantContext({
        view: { kind: 'job', projectId: 'p1', jobId: 'j1' },
        label: 'acme-web › Jobs › fix login',
        projectName: 'acme-web',
        jobName: 'fix login',
        pathname: '/server/s1/project/p1/jobs/j1',
      }),
    ).toEqual({
      view: { kind: 'job', projectId: 'p1', jobId: 'j1' },
      label: 'acme-web › Jobs › fix login',
      projectName: 'acme-web',
      jobName: 'fix login',
      pathname: '/server/s1/project/p1/jobs/j1',
    });
  });

  it('keeps a pathname-only context — the page is unnamed, not unknown', () => {
    expect(parseAssistantContext({ pathname: '/server/s1/whatever' })).toEqual({
      view: null, label: null, projectName: null, jobName: null, pathname: '/server/s1/whatever',
    });
  });

  it('drops a bad view without dropping the rest', () => {
    expect(parseAssistantContext({ view: { kind: 'nope' }, label: 'Dashboard' })).toEqual({
      view: null, label: 'Dashboard', projectName: null, jobName: null,
    });
  });

  it('is null when there is nothing to say', () => {
    expect(parseAssistantContext({})).toBeNull();
    expect(parseAssistantContext({ projectName: 'acme-web' })).toBeNull();
    expect(parseAssistantContext(undefined)).toBeNull();
    expect(parseAssistantContext('/server/s1')).toBeNull();
  });
});
