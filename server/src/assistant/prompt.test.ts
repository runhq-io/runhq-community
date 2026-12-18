/**
 * The SITUATION block — what the turn is told about who is asking, from where,
 * and what they have on screen.
 *
 * The regression these guard: the dock's agent chats are ROOMS, so for a long
 * time every dock message reached the model with no viewing context at all
 * ("the user is looking at…" was reachable only from a path nothing called).
 * The room line and the on-screen line are now two independent facts and a
 * room turn has both.
 */
import { describe, it, expect } from 'vitest';
import type { AssistantContext } from '@runhq/server-protocol';
import { buildSystemPrompt, type PromptSituation } from './prompt.js';

const BASE: PromptSituation = {
  serverName: 'Acme',
  modules: '- tasks: plan work',
  requester: { userId: 'u1', userName: 'Ada', isOwner: false, isAdmin: false },
  agent: { id: 'ag1', name: 'Helper', character: 'witch', systemPrompt: null, model: null, starterTemplate: null },
  engine: 'api',
};

const ROOM = { channelId: 'c1', name: 'general', projectId: 'p1' };

/** The SITUATION bullets — the only part of the prompt these tests are about. */
function situation(s: PromptSituation): string {
  const text = buildSystemPrompt(s);
  return text.slice(text.indexOf('SITUATION'));
}

describe('buildSystemPrompt: what the user has on screen', () => {
  it('gives a room turn BOTH the room it came from and the page beside it', () => {
    const context: AssistantContext = {
      view: { kind: 'job', projectId: 'p1', jobId: 'j1' },
      label: 'acme-web › Jobs › fix login',
      projectName: 'acme-web',
      jobName: 'fix login',
      pathname: '/server/s1/project/p1/jobs/j1',
    };
    const text = situation({ ...BASE, room: ROOM, context });
    expect(text).toContain('chat room #general');
    expect(text).toContain(
      'ON SCREEN beside this chat: job "fix login" (id j1) in project "acme-web" (id p1), '
      + 'which they see as "acme-web › Jobs › fix login"',
    );
  });

  it('names the tab, the settings section and the server-level pages by their navigate ids', () => {
    const on = (view: AssistantContext['view'], extra: Partial<AssistantContext> = {}) =>
      situation({ ...BASE, context: { view, ...extra } });
    expect(on({ kind: 'project_tab', projectId: 'p1', tab: 'deploy' }, { projectName: 'acme-web' }))
      .toContain('the deploy tab of project "acme-web" (id p1)');
    expect(on({ kind: 'project_settings', projectId: 'p1', section: 'github' }))
      .toContain('project (id p1) settings, section "github"');
    expect(on({ kind: 'server_settings', section: 'team' })).toContain('server settings, section "team"');
    expect(on({ kind: 'home', section: 'pulls' })).toContain('the Home hub, section "pulls"');
    expect(on({ kind: 'dashboard' })).toContain('the server Dashboard');
  });

  it('falls back to the raw path, and says nothing at all when nothing was sent', () => {
    expect(situation({ ...BASE, context: { view: null, pathname: '/server/s1/odd' } }))
      .toContain('The user is on /server/s1/odd');
    const blind = situation({ ...BASE, context: null });
    expect(blind).not.toContain('ON SCREEN');
    expect(blind).not.toContain('The user is on');
  });

  it('keeps the two facts on separate bullets, so neither can be read as the other', () => {
    const lines = situation({
      ...BASE,
      room: ROOM,
      context: { view: { kind: 'dashboard' }, label: 'Dashboard' },
    }).split('\n');
    expect(lines.filter((l) => l.startsWith('- chat room') || l.includes('summoned with /agent'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('ON SCREEN'))).toHaveLength(1);
  });
});

/**
 * The PROJECT section. It exists because the agent used to open every turn
 * knowing only who was asking and from where: every fact about the work
 * itself cost a tool round. The framing line is part of the feature — a fact
 * the brief marks as an absence must not be relayed as a zero.
 */
describe('buildSystemPrompt: the standing project brief', () => {
  const BRIEF = '- Project: Widget (id p1)\n- Tasks: 3 open, 1 awaiting review, 3 live in all';

  it('renders the brief as its own section AFTER the situation', () => {
    const text = buildSystemPrompt({ ...BASE, brief: BRIEF });
    expect(text.indexOf('PROJECT (read from this workspace')).toBeGreaterThan(text.indexOf('SITUATION'));
    expect(text).toContain(BRIEF);
  });

  it('tells the model that an absence is never a zero', () => {
    const text = buildSystemPrompt({ ...BASE, brief: BRIEF });
    expect(text).toContain('NOT INSTRUMENTED or NOT READ is an absence, NEVER a zero');
  });

  it('leaves the prompt exactly as it was when there is no project in context', () => {
    const without = buildSystemPrompt(BASE);
    expect(buildSystemPrompt({ ...BASE, brief: null })).toBe(without);
    expect(buildSystemPrompt({ ...BASE, brief: '   ' })).toBe(without);
    expect(without).not.toContain('PROJECT (');
  });
});
