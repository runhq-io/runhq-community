/**
 * Who may reach a terminal session — the one rule every terminal path asks.
 *
 * Reading a job's terminal output is anyone's who may read the job
 * (`view_agent` on it: its own people, "See everyone's jobs", a reader of a
 * shared browser job); typing into it is `interact_agent`, and never another
 * member's browser job. Before, reading took `interact_agent` too on a team
 * job, so a teammate allowed to read it got terminal tabs that would not load.
 */
import { describe, it, expect, vi } from 'vitest';
import { authorizeTerminalSession, type TerminalCaller } from './terminalAccess.js';

const session = { id: 'term_1', agentId: 'ch_job', jobId: 'job_1' };

function caller(perms: { view_agent?: boolean; interact_agent?: boolean }, privacy: 'all' | 'read' | 'none' = 'all'): TerminalCaller {
  return {
    hasAgentPermission: (_agentId, permission) => perms[permission as 'view_agent' | 'interact_agent'] === true,
    privateAccess: () => privacy,
    refuseAct: vi.fn(),
  };
}

describe('authorizeTerminalSession', () => {
  it('lets a member who may read the job read its output, read-only', () => {
    expect(authorizeTerminalSession(session, 'read', caller({ view_agent: true }))).toEqual({ ok: true, readOnly: true });
  });

  it('does not let that reader type into it or size it', () => {
    expect(authorizeTerminalSession(session, 'type', caller({ view_agent: true })).ok).toBe(false);
    expect(authorizeTerminalSession(session, 'act', caller({ view_agent: true })).ok).toBe(false);
  });

  it('lets a member who may instruct the job type', () => {
    expect(authorizeTerminalSession(session, 'type', caller({ view_agent: true, interact_agent: true }))).toEqual({ ok: true, readOnly: false });
  });

  it('refuses a member who may not read the job at all', () => {
    expect(authorizeTerminalSession(session, 'read', caller({})).ok).toBe(false);
  });

  it('keeps another member’s browser job read-only, and closed when not shared', () => {
    expect(authorizeTerminalSession(session, 'read', caller({ view_agent: true, interact_agent: true }, 'read'))).toEqual({ ok: true, readOnly: true });
    expect(authorizeTerminalSession(session, 'type', caller({ view_agent: true, interact_agent: true }, 'read')).ok).toBe(false);
    expect(authorizeTerminalSession(session, 'read', caller({ view_agent: true }, 'none')).ok).toBe(false);
  });

  it('answers "not found" for a session named under another agent', () => {
    expect(authorizeTerminalSession(session, 'read', caller({ view_agent: true }), 'ch_other')).toMatchObject({ ok: false, status: 404 });
  });
});
