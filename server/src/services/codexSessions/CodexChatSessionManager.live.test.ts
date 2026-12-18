/**
 * CodexChatSessionManager against the real `codex app-server`.
 *
 * Drives the installed CLI on the account's own login — real turns, real
 * approvals, a real interrupt — and checks what a viewer of the Formatted
 * view would be handed. Skips itself when there is no `codex` or it is not
 * signed in. Excluded from the default run (`*.live.test.ts`); run it with
 *
 *   npx vitest run src/services/codexSessions/CodexChatSessionManager.live.test.ts
 *
 * Each turn is a few thousand tokens at low effort. `RUNHQ_CODEX_BIN` names
 * another CLI to drive (the oldest supported one, say) and
 * `RUNHQ_CODEX_LIVE_MODEL` a model it knows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexChatSessionManager, CODEX_INTERRUPT_MARKER, type CodexPendingAsk } from './CodexChatSessionManager.js';
import type { ClaudeStreamEvent } from '../ClaudeCodeSessionManager.js';
import { codexHomeFor } from './CodexLoginService.js';

const CODEX = process.env.RUNHQ_CODEX_BIN || 'codex';
const version = spawnSync(CODEX, ['--version'], { encoding: 'utf8' });
const signedIn = version.status === 0 && fs.existsSync(path.join(codexHomeFor(process.env), 'auth.json'));

const TURN_MS = 180_000;
/** What each session runs with. An older CLI may not know the model this machine is configured for: name one it has (RUNHQ_CODEX_LIVE_MODEL). */
const RUN_WITH = { effort: 'low' as const, ...(process.env.RUNHQ_CODEX_LIVE_MODEL ? { model: process.env.RUNHQ_CODEX_LIVE_MODEL } : {}) };

describe.skipIf(!signedIn)('CodexChatSessionManager — live, against codex app-server', () => {
  let work: string;
  let manager: CodexChatSessionManager;
  const events = new Map<string, ClaudeStreamEvent[]>();

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live-'));
    manager = new CodexChatSessionManager({ codexBin: CODEX, idleShutdownMs: 0 });
    manager.on('event', (id: string, event: ClaudeStreamEvent) => {
      if (!events.has(id)) events.set(id, []);
      events.get(id)!.push(event);
    });
  });

  afterAll(async () => {
    for (const id of [...events.keys()]) await manager.close(id, 'test over');
    fs.rmSync(work, { recursive: true, force: true });
  });

  const seen = (id: string) => events.get(id) ?? [];
  /** Resolves once `n` turns have ended in the session. */
  const turnsEnded = (id: string, n: number) =>
    new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`turn ${n} did not end; saw ${seen(id).map((e) => e.type).join(',')}`)), TURN_MS);
      const check = () => {
        if (seen(id).filter((e) => e.type === 'result').length >= n) {
          clearTimeout(deadline);
          manager.off('event', check);
          resolve();
        }
      };
      manager.on('event', check);
      check();
    });
  const blocks = (id: string, type: string) =>
    seen(id).flatMap((e) => (Array.isArray((e.message as any)?.content) ? (e.message as any).content : [])).filter((b: any) => b.type === type);
  const replyText = (id: string) => blocks(id, 'text').map((b: any) => b.text).join('\n');
  const waitFor = async (what: () => boolean, label: string, ms = TURN_MS) => {
    const until = Date.now() + ms;
    while (!what()) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it('runs turns on one thread in one process: streams the reply, shows the command and the patch, resumes, queues', async () => {
    const pinned: string[] = [];
    const id = manager.createSession('agent', { cwd: work, ...RUN_WITH, onThread: (t) => pinned.push(t) });
    expect(manager.write(id, 'Run `echo live-$((40+2))` in the shell, then create a file named a.txt containing "hi" with apply_patch. Then reply with exactly: DONE-ONE', { messageId: 'm1' })).toBe(true);
    expect(manager.write(id, 'Reply with exactly: DONE-TWO', { messageId: 'm2' })).toBe(true);
    await turnsEnded(id, 2);

    const info = manager.getSession(id)!;
    expect(info.threadId).toMatch(/^[0-9a-f-]{36}$/);
    expect(pinned).toEqual([info.threadId]);
    expect(manager.locateThread(info.threadId!)?.cwd).toBe(work);

    // The reply was streamed, then filed whole.
    expect(seen(id).some((e) => e.type === 'stream_event')).toBe(true);
    expect(replyText(id)).toContain('DONE-ONE');
    expect(replyText(id)).toContain('DONE-TWO');
    // The command is a Bash card with its output; the patch a file_change card with its diff.
    const bash = blocks(id, 'tool_use').find((b: any) => b.name === 'Bash' && String(b.input.command).includes('echo live-'));
    expect(bash).toBeTruthy();
    expect(blocks(id, 'tool_result').find((b: any) => b.tool_use_id === bash.id)).toMatchObject({ is_error: false, content: expect.stringContaining('live-42') });
    const patch = blocks(id, 'tool_use').find((b: any) => b.name === 'file_change');
    expect(patch.input.changes[0]).toMatchObject({ path: path.join(work, 'a.txt'), kind: 'add' });
    expect(fs.readFileSync(path.join(work, 'a.txt'), 'utf8').trim()).toBe('hi');
    // Both messages were taken up under the ids they were sent with, in order; both turns succeeded.
    const taken = seen(id).filter((e) => e.type === 'user' && typeof e.codexTurnId === 'string').map((e) => e.uuid);
    expect(taken).toEqual(['m1', 'm2']);
    expect(seen(id).filter((e) => e.type === 'result').map((e) => e.is_error)).toEqual([false, false]);
    // One process ran both turns.
    expect(manager.usage(id)?.tokens?.total.totalTokens).toBeGreaterThan(0);
    expect(manager.usage(id)?.rateLimits?.primary).toBeTruthy();

    // The turns are listed, newest first, with the ids a fork or rollback names.
    const turns = await manager.listTurns(id);
    expect(turns.map((t) => t.clientMessageId)).toEqual(['m2', 'm1']);

    // A fork through the first turn is a new session on a new thread, seeded with that turn only.
    const fork = await manager.fork(id, { lastTurnId: turns[1].turnId });
    expect(fork.threadId).not.toBe(info.threadId);
    const forkReplay = manager.getReplay(fork.instanceId)!;
    const forkText = JSON.stringify(forkReplay.events);
    expect(forkText).toContain('DONE-ONE');
    expect(forkText).not.toContain('DONE-TWO');
    events.set(fork.instanceId, [...forkReplay.events]);
    manager.write(fork.instanceId, 'What was the exact phrase you replied with last time? Reply with only that phrase.');
    await waitFor(() => seen(fork.instanceId).filter((e) => e.type === 'result').length >= 1, 'the fork to answer');
    expect(seen(fork.instanceId).filter((e) => e.type === 'assistant').map((e) => JSON.stringify(e.message)).join('')).toContain('DONE-ONE');

    // Rewinding the original drops the second turn; the replay is rebuilt and says so.
    await manager.rollback(id, { beforeTurnId: turns[0].turnId });
    expect(seen(id).at(-1)).toMatchObject({ type: 'runhq:rewound', beforeTurnId: turns[0].turnId });
    const rewound = JSON.stringify(manager.getReplay(id)!.events);
    expect(rewound).toContain('DONE-ONE');
    expect(rewound).not.toContain('DONE-TWO');
    expect((await manager.listTurns(id)).map((t) => t.clientMessageId)).toEqual(['m1']);

    // A goal can be set, read and cleared.
    const goal = await manager.setGoal(id, { objective: 'live test objective', status: 'paused' });
    expect(goal).toMatchObject({ objective: 'live test objective', status: 'paused' });
    expect(await manager.getGoal(id)).toMatchObject({ objective: 'live test objective' });
    expect(await manager.clearGoal(id)).toBe(true);
    expect(await manager.getGoal(id)).toBeNull();

    // A new session resuming the rewound thread shows the rewound history and carries on in it.
    await manager.close(id, 'reopen');
    const again = manager.createSession('agent', { cwd: work, ...RUN_WITH, resumeThreadId: info.threadId! });
    const seeded = JSON.stringify(manager.getReplay(again)!.events);
    expect(seeded).toContain('DONE-ONE');
    expect(seeded).not.toContain('DONE-TWO');
    events.set(again, []);
    manager.write(again, 'Which file did you create earlier? Reply with only its name.');
    await turnsEnded(again, 1);
    expect(replyText(again)).toContain('a.txt');
    expect(manager.getSession(again)!.threadId).toBe(info.threadId);

    // Rewound again, twice — inside what the first rewind's file holds, then back to where that file starts:
    // each time the history is the turns that are left, read through every file it now rests on.
    manager.write(again, 'Reply with exactly: DONE-THREE', { messageId: 'm3' });
    await turnsEnded(again, 2);
    const later = await manager.listTurns(again);
    expect(later.map((t) => t.clientMessageId).slice(0, 1)).toEqual(['m3']);
    expect(later).toHaveLength(3);
    await manager.rollback(again, { beforeTurnId: later[0].turnId });
    const once = JSON.stringify(manager.getReplay(again)!.events);
    expect(once).toContain('Which file did you create earlier?');
    expect(once).not.toContain('DONE-THREE');
    await manager.rollback(again, { beforeTurnId: later[1].turnId });
    const twice = JSON.stringify(manager.getReplay(again)!.events);
    expect(twice).toContain('DONE-ONE');
    expect(twice).not.toContain('Which file did you create earlier?');
    expect(twice).not.toContain('DONE-TWO');
    expect((await manager.listTurns(again)).map((t) => t.clientMessageId)).toEqual(['m1']);
  }, TURN_MS * 6);

  it('a changed sandbox mode reaches the next turn of the same thread', async () => {
    const id = manager.createSession('agent', { cwd: work, ...RUN_WITH, sandbox: 'danger-full-access' });
    manager.write(id, 'Run `touch full.txt` in the shell and reply OK.');
    await turnsEnded(id, 1);
    expect(fs.existsSync(path.join(work, 'full.txt'))).toBe(true);
    const thread = manager.getSession(id)!.threadId;
    await manager.setPermissionMode(id, 'read-only');
    manager.write(id, 'Run `touch readonly.txt` in the shell. Do not try another way. Reply with the outcome in one line.');
    await turnsEnded(id, 2);
    expect(fs.existsSync(path.join(work, 'readonly.txt'))).toBe(false);
    expect(manager.getSession(id)!.threadId).toBe(thread);
  }, TURN_MS * 3);

  it('interrupts a running turn, and the thread takes the next message', async () => {
    const id = manager.createSession('agent', { cwd: work, ...RUN_WITH });
    manager.write(id, 'Run `sleep 300` in the shell and wait for it to finish.');
    await waitFor(() => blocks(id, 'tool_use').some((b: any) => String(b.input?.command).includes('sleep 300')), 'the sleep to start');
    const started = Date.now();
    expect(manager.interrupt(id)).toBe(true);
    await turnsEnded(id, 1);
    expect(Date.now() - started).toBeLessThan(15_000);
    const tail = seen(id).filter((e) => e.type === 'user' || e.type === 'result').slice(-2);
    expect((tail[0].message as any).content[0].text).toBe(CODEX_INTERRUPT_MARKER);
    expect(tail[1]).toMatchObject({ type: 'result', is_error: true });
    expect(tail[1].result).toBeUndefined();

    manager.write(id, 'Reply with exactly: STILL-HERE');
    await turnsEnded(id, 2);
    expect(replyText(id)).toContain('STILL-HERE');
  }, TURN_MS * 3);

  it('a reply stopped mid-way stays — on screen, in the thread the model reads, and in the history a reload shows', async () => {
    const id = manager.createSession('agent', { cwd: work, ...RUN_WITH });
    manager.write(id, 'Write a 1500-word essay on the history of lighthouses. Plain prose, no tools.', { messageId: 's1' });
    const streamed = () => seen(id).filter((e) => e.type === 'stream_event').map((e: any) => e.event.delta.text).join('');
    await waitFor(() => streamed().length > 300, 'the reply to be under way');
    expect(manager.interrupt(id)).toBe(true);
    await turnsEnded(id, 1);
    // codex sends no item/completed for it: what was written is filed, then the interrupt.
    const live = seen(id).filter((e) => e.type === 'assistant' || e.type === 'user' || e.type === 'result').slice(-3);
    expect(live.map((e) => e.type)).toEqual(['assistant', 'user', 'result']);
    const written = (live[0].message as any).content[0].text as string;
    expect(written.length).toBeGreaterThan(300);
    expect(streamed().startsWith(written)).toBe(true);
    expect((live[1].message as any).content[0].text).toBe(CODEX_INTERRUPT_MARKER);
    const threadId = manager.getSession(id)!.threadId!;
    const quoted = JSON.stringify(written.slice(0, 40)).slice(1, -1);
    await waitFor(() => fs.readFileSync(manager.locateThread(threadId)!.file, 'utf8').includes(quoted), 'the reply to be filed into the rollout', 30_000);

    // Reopened, the history shows the reply where the live view did: before the interrupt.
    await manager.close(id, 'reopen');
    const again = manager.createSession('agent', { cwd: work, ...RUN_WITH, resumeThreadId: threadId });
    const seeded = manager.getReplay(again)!.events.filter((e) => e.type === 'assistant' || e.type === 'user' || e.type === 'result');
    const at = seeded.findIndex((e) => e.type === 'user' && (e.message as any).content[0].text === CODEX_INTERRUPT_MARKER);
    expect((seeded[at - 1].message as any).content).toEqual([{ type: 'text', text: written }]);
    expect(seeded[at - 1].uuid).toBe(live[0].uuid);

    // The thread goes on, with the model knowing what it had written.
    events.set(again, []);
    manager.write(again, 'Quote the first six words of your previous (interrupted) reply, verbatim. Reply with only those words.');
    await turnsEnded(again, 1);
    const firstWords = written.trim().split(/\s+/).slice(0, 3).join(' ').replace(/[^A-Za-z ]/g, '');
    expect(replyText(again).replace(/[^A-Za-z ]/g, '')).toContain(firstWords);

    // The reply is the stopped turn's: rewinding the turn after it keeps it, rewinding the stopped one takes it.
    const turns = await manager.listTurns(again);
    expect(turns).toHaveLength(2);
    await manager.rollback(again, { beforeTurnId: turns[0].turnId });
    const kept = manager.getReplay(again)!.events.filter((e) => e.type === 'assistant' || e.type === 'user' || e.type === 'result');
    expect(kept.map((e) => e.type)).toEqual(['user', 'assistant', 'user', 'result']);
    expect(JSON.stringify(kept)).toContain(quoted);
    await manager.rollback(again, { beforeTurnId: turns[1].turnId });
    expect(JSON.stringify(manager.getReplay(again)!.events)).not.toContain(quoted);
  }, TURN_MS * 3);

  it('asks before acting when told to, and does what the answer says', async () => {
    const id = manager.createSession('agent', { cwd: work, ...RUN_WITH, sandbox: 'read-only', approvalPolicy: 'untrusted' });
    const asks: CodexPendingAsk[] = [];
    manager.on('ask', (instance: string, ask: CodexPendingAsk) => {
      if (instance !== id) return;
      asks.push(ask);
      // The first ask is approved, every later one declined.
      setTimeout(() => manager.answerApproval(id, ask.toolUseId, asks.length === 1 ? 'accept' : 'decline'), 20);
    });
    manager.write(id, 'Run `touch approved.txt` in the shell. Then run `touch declined.txt` in the shell. Do not retry anything that is refused. Report each outcome in one line.');
    await turnsEnded(id, 1);
    expect(asks.length).toBeGreaterThanOrEqual(2);
    expect(asks[0]).toMatchObject({ kind: 'command', toolName: 'Bash' });
    expect(asks[0].command!.command).toContain('touch approved.txt');
    expect(asks[0].decisions).toEqual(expect.arrayContaining(['accept', 'decline']));
    // The ask was announced on the card codex had already opened, and settled.
    const announced = seen(id).filter((e) => e.type === 'runhq:ask').map((e) => e.toolUseId);
    expect(announced).toEqual(asks.map((a) => a.toolUseId));
    expect(blocks(id, 'tool_use').map((b: any) => b.id)).toEqual(expect.arrayContaining(announced));
    expect(seen(id).filter((e) => e.type === 'runhq:ask_resolved').map((e) => e.toolUseId)).toEqual(announced);
    expect(fs.existsSync(path.join(work, 'approved.txt'))).toBe(true);
    expect(fs.existsSync(path.join(work, 'declined.txt'))).toBe(false);
    expect(blocks(id, 'tool_result').find((b: any) => b.tool_use_id === asks[1].toolUseId)).toMatchObject({ is_error: true });
    expect(manager.hasPendingAsk(id)).toBe(false);
  }, TURN_MS * 2);

  it('a turn outlived by its command leaves a background terminal whose output can be read', async () => {
    const id = manager.createSession('agent', { cwd: work, ...RUN_WITH });
    manager.write(id, 'Start `for i in 1 2 3 4 5 6; do echo tick $i; sleep 1; done` in the shell as a background terminal: yield immediately, do not wait for it. Then reply "started".');
    await turnsEnded(id, 1);
    const running = manager.backgroundTerminals(id);
    if (running.length === 0) return; // codex chose to wait for it — nothing to check about a background terminal
    expect(running[0].command).toContain('tick');
    expect(seen(id).filter((e) => e.type === 'system' && e.subtype === 'background_tasks_changed').at(-1)?.tasks).toEqual([
      { task_id: running[0].itemId, task_type: 'local_bash', description: running[0].command },
    ]);
    await waitFor(() => manager.backgroundTerminals(id).length === 0, 'the terminal to finish', 30_000);
    expect(manager.commandOutput(id, running[0].itemId)).toMatchObject({ running: false, exitCode: 0, output: expect.stringContaining('tick 6') });
    expect(seen(id).filter((e) => e.type === 'system' && e.subtype === 'background_tasks_changed').at(-1)?.tasks).toEqual([]);
  }, TURN_MS * 2);

  it('survives its process dying mid-turn: the turn ends with why, and the next message resumes the thread', async () => {
    const id = manager.createSession('agent', { cwd: work, ...RUN_WITH });
    manager.write(id, 'Reply with exactly: BEFORE-CRASH');
    await turnsEnded(id, 1);
    const thread = manager.getSession(id)!.threadId;
    manager.write(id, 'Run `sleep 300` in the shell and wait for it to finish.');
    await waitFor(() => blocks(id, 'tool_use').some((b: any) => String(b.input?.command).includes('sleep 300')), 'the sleep to start');
    const pid = (manager as unknown as { sessions: Map<string, { server: { pid: number } }> }).sessions.get(id)!.server.pid;
    process.kill(pid, 'SIGKILL');
    await turnsEnded(id, 2);
    expect(seen(id).filter((e) => e.type === 'result').at(-1)).toMatchObject({ is_error: true, result: expect.stringContaining('codex was killed (SIGKILL)') });
    expect(manager.getSession(id)).toMatchObject({ exited: false, threadId: thread });

    manager.write(id, 'What was the exact phrase you replied with in your first reply? Reply with only that phrase.');
    await turnsEnded(id, 3);
    expect(seen(id).filter((e) => e.type === 'assistant').map((e) => JSON.stringify(e.message)).slice(-3).join('')).toContain('BEFORE-CRASH');
    expect(manager.getSession(id)!.threadId).toBe(thread);
  }, TURN_MS * 4);
});
