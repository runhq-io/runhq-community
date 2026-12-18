import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ClaudeCodeSessionManager, type ClaudeStreamEvent } from './ClaudeCodeSessionManager.js';

/**
 * A child that never spawns emits `error` and `close` — never `exit`.
 *
 * Regression (ticket e0100012): Resume on a merged job launched its Claude chat
 * coder into a worktree directory that had been deleted. The spawn failed, but
 * the manager only finishes a session on `exit`, so the dead session stayed
 * registered as live: it held the conversation's lock, every later Resume
 * "reattached" to it (`resumed: true`, nothing sent), and nothing anywhere said
 * the coder had never started. Driven through the REAL spawn — a fake child
 * cannot reproduce Node's event sequence.
 */
describe('ClaudeCodeSessionManager — a process that never spawns', () => {
  it('is finished as an exit, frees the conversation, and says the working folder is gone', async () => {
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-spawn-')), 'deleted-worktree');
    const mgr = new ClaudeCodeSessionManager({ claudeBin: process.execPath, defaultCwd: os.tmpdir() });
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    const exited = new Promise<void>((resolve) => mgr.on('exit', () => resolve()));

    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: missing, sessionId: '00000000-0000-4000-8000-000000000001' });
    await exited;

    expect(mgr.liveInstanceFor(missing, '00000000-0000-4000-8000-000000000001')).toBeUndefined();
    expect(mgr.exitedRecordsFor(missing, '00000000-0000-4000-8000-000000000001')).toEqual([id]);
    const error = events.find((e) => e.type === 'runhq:error') as { message?: string } | undefined;
    expect(error?.message).toBe(`Claude Code could not start: its working folder ${missing} no longer exists.`);
    expect(events.some((e) => e.type === 'runhq:exited')).toBe(true);
  });
});
