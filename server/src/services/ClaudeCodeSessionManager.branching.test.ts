/**
 * Approvals, rewind, fork and side questions in the session manager — driven
 * through a fake `claude` that answers control requests the way 2.1.337 does.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ClaudeBranchError,
  ClaudeCodeSessionManager,
  type ClaudeChild,
  type ClaudeSessionEnd,
  type ClaudeStreamEvent,
} from './ClaudeCodeSessionManager.js';
import { MemoryConversationBranchLedger } from './claudeSessions/conversationBranches.js';
import type { ConversationModeLedger, RecordedPermissionMode } from './claudeSessions/conversationModes.js';
import { MemoryConversationSettingsLedger } from './claudeSessions/conversationSettings.js';

/** A fake child whose stdin answers control requests through `answer`. */
class FakeChild extends EventEmitter implements ClaudeChild {
  pid = 4242;
  writes: string[] = [];
  killed: NodeJS.Signals | number | null = null;
  stdoutEmitter = new EventEmitter();
  answer: (request: Record<string, unknown>) => Record<string, unknown> | null = () => ({});
  stdin = {
    write: (chunk: string) => {
      this.writes.push(chunk);
      for (const line of chunk.split('\n').filter(Boolean)) {
        const msg = JSON.parse(line) as { type: string; request_id?: string; request?: Record<string, unknown> };
        if (msg.type !== 'control_request' || !msg.request_id || !msg.request) continue;
        const response = this.answer(msg.request);
        if (response) queueMicrotask(() => this.emitEvent({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } }));
      }
      return true;
    },
  };
  get stdout() {
    return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stdoutEmitter.on(e, cb) };
  }
  get stderr() {
    return { on: () => undefined };
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = signal ?? 'SIGTERM';
    queueMicrotask(() => this.emit('exit', null, 'SIGTERM'));
    return true;
  }
  emitEvent(evt: object) {
    this.stdoutEmitter.emit('data', Buffer.from(JSON.stringify(evt) + '\n', 'utf8'));
  }
  /** What was written to stdin, parsed. */
  sent(): Array<Record<string, unknown>> {
    return this.writes.flatMap((w) => w.split('\n').filter(Boolean)).map((l) => JSON.parse(l));
  }
  controlResponses(): Array<Record<string, unknown>> {
    return this.sent().filter((m) => m.type === 'control_response');
  }
}

class MemoryModes implements ConversationModeLedger {
  modes = new Map<string, RecordedPermissionMode>();
  get(id: string) { return this.modes.get(id) ?? null; }
  record(id: string, mode: string, setAt: number) { this.modes.set(id, { mode, setAt }); }
  forget(id: string) { this.modes.delete(id); }
}

const SOURCE = '11111111-1111-4111-8111-111111111111';
const MINTED = 'aaaaaaaa-0000-4000-8000-00000000000';

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** A transcript for SOURCE on disk: two turns, the second abandoned by a rewind-to-be. */
function writeTranscript(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mgr-branch-'));
  dirs.push(dir);
  const file = path.join(dir, `${SOURCE}.jsonl`);
  const recs = [
    { type: 'attachment', uuid: 'a1', parentUuid: null },
    { type: 'user', uuid: 'u1', parentUuid: 'a1', message: { role: 'user', content: [{ type: 'text', text: 'Edit a.txt please' }] } },
    { type: 'assistant', uuid: 'x1', parentUuid: 'u1', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } },
    { type: 'system', subtype: 'stop_hook_summary', uuid: 's1', parentUuid: 'x1' },
    { type: 'user', uuid: 'u2', parentUuid: 's1', message: { role: 'user', content: [{ type: 'text', text: 'Reply TWO' }] } },
    { type: 'assistant', uuid: 'x2', parentUuid: 'u2', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'TWO' }] } },
    { type: 'custom-title', customTitle: 'task:job-1' },
  ];
  fs.writeFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

function setup(opts: { transcript?: string | null } = {}) {
  const children: FakeChild[] = [];
  const spawnFn = vi.fn((_c: string, _a: string[], _o: { cwd: string; env: NodeJS.ProcessEnv }) => {
    const child = new FakeChild();
    children.push(child);
    return child as ClaudeChild;
  });
  let n = 0;
  const branches = new MemoryConversationBranchLedger();
  const modes = new MemoryModes();
  const chosen = new MemoryConversationSettingsLedger();
  const transcript = opts.transcript === undefined ? writeTranscript() : opts.transcript;
  const mgr = new ClaudeCodeSessionManager({
    spawnFn,
    defaultCwd: '/work',
    newSessionId: () => `${MINTED}${n++}`,
    newMessageId: () => `msg-${n++}`,
    branchLedger: branches,
    modeLedger: modes,
    settingsLedger: chosen,
    controlTimeoutMs: 500,
    transcripts: { locate: (id) => (id === SOURCE ? transcript : null) },
  });
  const events: Array<{ id: string; event: ClaudeStreamEvent }> = [];
  mgr.on('event', (id: string, event: ClaudeStreamEvent) => events.push({ id, event }));
  const ends: ClaudeSessionEnd[] = [];
  mgr.on('exit', (_id: string, end: ClaudeSessionEnd) => ends.push(end));
  return { mgr, spawnFn, children, branches, modes, chosen, events, ends, transcript };
}

const argsOf = (spawnFn: ReturnType<typeof setup>['spawnFn'], i: number) => spawnFn.mock.calls[i][1];
const flush = () => new Promise((r) => setTimeout(r, 0));

const BASH_ASK = {
  type: 'control_request',
  request_id: 'req-bash',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'Bash',
    display_name: 'Bash',
    input: { command: 'echo hi > b.txt' },
    permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo hi *' }], behavior: 'allow', destination: 'localSettings' }],
    tool_use_id: 'toolu_bash',
  },
};

describe('approvals', () => {
  it('a watched session holds the ask and announces it with what the card shows', () => {
    const { mgr, children, events } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
    children[0].emitEvent(BASH_ASK);
    expect(children[0].controlResponses()).toEqual([]);
    const ask = events.map((e) => e.event).find((e) => e.type === 'runhq:ask');
    expect(ask).toMatchObject({ toolUseId: 'toolu_bash', toolName: 'Bash', approval: { toolName: 'Bash', input: { command: 'echo hi > b.txt' }, oneTap: true } });
    expect(mgr.hasPendingAsk(id, 'toolu_bash')).toBe(true);
    // The job monitor sees a question for the person.
    expect(mgr.activity(id)!.openQuestions).toEqual(['Allow Bash: echo hi > b.txt?']);
  });

  it('a headless session still refuses on the spot', () => {
    const { mgr, children, events } = setup();
    mgr.createSession('agent-1', { callSource: 'chat' });
    children[0].emitEvent(BASH_ASK);
    const [response] = children[0].controlResponses();
    expect((response.response as { response: { behavior: string } }).response.behavior).toBe('deny');
    expect(events.some((e) => e.event.type === 'runhq:ask')).toBe(false);
  });

  it('allow always sends back the suggestions, and is resolved for every viewer at once', () => {
    const { mgr, children, events } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
    children[0].emitEvent(BASH_ASK);
    expect(mgr.answerApproval(id, 'toolu_bash', 'allowAlways')).toEqual({ ok: true });
    const [response] = children[0].controlResponses();
    expect(response).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-bash',
        response: { behavior: 'allow', updatedInput: { command: 'echo hi > b.txt' }, updatedPermissions: BASH_ASK.request.permission_suggestions },
      },
    });
    expect(events.map((e) => e.event).find((e) => e.type === 'runhq:ask_resolved')).toMatchObject({ toolUseId: 'toolu_bash', decision: 'allowAlways' });
    // A second answer (another viewer) finds nothing to answer.
    expect(mgr.answerApproval(id, 'toolu_bash', 'deny')).toMatchObject({ ok: false });
    expect(children[0].controlResponses()).toHaveLength(1);
  });

  it('typing into the composer while an approval waits refuses it with what was typed', () => {
    const { mgr, children } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
    children[0].emitEvent(BASH_ASK);
    expect(mgr.answerAsk(id, null, { response: 'write c.txt instead' })).toBe(true);
    const inner = (children[0].controlResponses()[0].response as { response: Record<string, unknown> }).response;
    expect(inner.behavior).toBe('deny');
    expect(inner.message).toMatch(/write c\.txt instead/);
    expect(inner.interrupt).toBeUndefined();
  });

  it('the CLI withdrawing an ask (control_cancel_request) stops offering it', () => {
    const { mgr, children, events } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
    children[0].emitEvent(BASH_ASK);
    children[0].emitEvent({ type: 'control_cancel_request', request_id: 'req-bash' });
    expect(mgr.hasPendingAsk(id)).toBe(false);
    expect(events.map((e) => e.event).filter((e) => e.type === 'runhq:ask_resolved')).toHaveLength(1);
    expect(events.some((e) => e.event.type === 'control_cancel_request')).toBe(false);
  });

  it('a viewer connecting later is shown the waiting card, even once the ring has dropped its announcement', () => {
    const { mgr, children } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
    children[0].emitEvent(BASH_ASK);
    const asks = (events: Array<{ type: string }>) => events.filter((e) => e.type === 'runhq:ask');
    expect(asks(mgr.getReplay(id)!.events)).toHaveLength(1);
    // A subagent keeps working meanwhile; a paged read then starts after the announcement.
    for (let i = 0; i < 12; i++) {
      children[0].emitEvent({ type: 'assistant', message: { id: `m-${i}`, role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(3000) }] } });
    }
    const page = mgr.getReplay(id, { maxBytes: 4096 })!.events;
    expect(page.length).toBeLessThan(13);
    expect(page[0]).toMatchObject({ type: 'runhq:ask', toolUseId: 'toolu_bash', approval: { toolName: 'Bash' } });
    expect(page[0].runhqSeq).toBeUndefined();
    expect(asks(page)).toHaveLength(1);
  });

  it('a turn that ends abandons what it asked', () => {
    const { mgr, children } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
    children[0].emitEvent(BASH_ASK);
    children[0].emitEvent({ type: 'result', subtype: 'success', is_error: false });
    expect(mgr.hasPendingAsk(id)).toBe(false);
  });

  describe('a background subagent’s ask', () => {
    // As claude 2.1.347 sent it for job_ExampleJob000003: a background Agent's
    // Bash call, `agent_id` = the subagent's task id. The CLI kept that
    // subagent blocked on it for over an hour while the main thread finished
    // turn after turn.
    const SUBAGENT_ASK = {
      type: 'control_request',
      request_id: 'req-sub',
      request: { ...BASH_ASK.request, tool_use_id: 'toolu_sub', agent_id: 'ae761c94caeb4ba0d' },
    };
    const RUNNING = { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'ae761c94caeb4ba0d', task_type: 'local_agent', description: 'F5: pricing page' }] };

    it('outlives the main thread’s turn: the subagent is still waiting on it', () => {
      const { mgr, children, events } = setup();
      const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
      children[0].emitEvent(RUNNING);
      children[0].emitEvent(SUBAGENT_ASK);
      children[0].emitEvent({ type: 'result', subtype: 'success', is_error: false });
      expect(mgr.hasPendingAsk(id, 'toolu_sub')).toBe(true);
      expect(events.some((e) => e.event.type === 'runhq:ask_resolved')).toBe(false);
      // The job still reads as waiting on the person…
      expect(mgr.activity(id)!.openQuestions).toEqual(['Allow Bash: echo hi > b.txt?']);
      // …and the person can still answer it.
      expect(mgr.answerApproval(id, 'toolu_sub', 'allow')).toEqual({ ok: true });
      expect(children[0].controlResponses()).toHaveLength(1);
    });

    it('is announced with the subagent it came from', () => {
      const { mgr, children, events } = setup();
      mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
      children[0].emitEvent(RUNNING);
      children[0].emitEvent(SUBAGENT_ASK);
      expect(events.map((e) => e.event).find((e) => e.type === 'runhq:ask')).toMatchObject({ toolUseId: 'toolu_sub', agentId: 'ae761c94caeb4ba0d' });
    });

    it('goes when the subagent stops running', () => {
      const { mgr, children, events } = setup();
      const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
      children[0].emitEvent(RUNNING);
      children[0].emitEvent(SUBAGENT_ASK);
      children[0].emitEvent({ type: 'result', subtype: 'success', is_error: false });
      children[0].emitEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      expect(mgr.hasPendingAsk(id)).toBe(false);
      expect(events.map((e) => e.event).filter((e) => e.type === 'runhq:ask_resolved')).toHaveLength(1);
    });

    it('a foreground subagent’s ask still ends with the turn that ran it', () => {
      const { mgr, children } = setup();
      const id = mgr.createSession('agent-1', { callSource: 'chat', approvals: true });
      children[0].emitEvent(SUBAGENT_ASK);
      children[0].emitEvent({ type: 'result', subtype: 'error_during_execution', is_error: true });
      expect(mgr.hasPendingAsk(id)).toBe(false);
    });
  });
});

describe('spawn flags', () => {
  it('file checkpointing is the SDK env switch', () => {
    const { mgr, spawnFn } = setup();
    mgr.createSession('agent-1', { callSource: 'chat', fileCheckpointing: true });
    expect(spawnFn.mock.calls[0][2].env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING).toBe('true');
    mgr.createSession('agent-1', { callSource: 'chat', });
    expect(spawnFn.mock.calls[1][2].env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING).toBeUndefined();
  });

  it('a session without file checkpointing does not inherit it from the server environment', () => {
    vi.stubEnv('CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING', 'true');
    try {
      const { mgr, spawnFn } = setup();
      mgr.createSession('agent-1', { callSource: 'chat', });
      expect(spawnFn.mock.calls[0][2].env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('announces what the process can do about its past', () => {
    const { mgr, events } = setup();
    mgr.createSession('agent-1', { callSource: 'chat', fileCheckpointing: true });
    expect(events[0].event).toMatchObject({ type: 'runhq:session', capabilities: { branches: true, rewindCode: true, sideQuestions: true } });
  });
});

describe('rewind', () => {
  it('a dry run says which files the code half puts back, and changes nothing', async () => {
    const { mgr, children, branches } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, fileCheckpointing: true });
    children[0].answer = (req) => (req.subtype === 'rewind_files' ? { canRewind: true, filesChanged: ['/w/a.txt'], insertions: 1, deletions: 1 } : {});
    const outcome = await mgr.rewind(id, { userMessageId: 'u2', restore: 'both', dryRun: true });
    expect(outcome).toEqual({ code: { filesChanged: ['/w/a.txt'], insertions: 1, deletions: 1 }, conversation: true });
    const rewinds = children[0].sent().filter((m) => (m.request as { subtype?: string } | undefined)?.subtype === 'rewind_files');
    expect(rewinds.map((m) => m.request)).toEqual([{ subtype: 'rewind_files', user_message_id: 'u2', dry_run: true }]);
    expect(branches.get(SOURCE)).toBeNull();
    expect(children[0].killed).toBeNull();
  });

  it('both: puts the code back, records the point, ends the process for its relaunch', async () => {
    const { mgr, children, branches, ends, spawnFn, events } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, fileCheckpointing: true });
    children[0].answer = (req) => (req.subtype === 'rewind_files' ? (req.dry_run ? { canRewind: true, filesChanged: ['/w/a.txt'], insertions: 1, deletions: 1 } : { canRewind: true, skippedLinks: 0 }) : {});
    const outcome = await mgr.rewind(id, { userMessageId: 'u2', restore: 'both' });
    expect(outcome).toEqual({ code: { filesChanged: ['/w/a.txt'], insertions: 1, deletions: 1 }, conversation: true });
    expect(branches.get(SOURCE)).toEqual({ source: SOURCE, at: 's1' });
    await flush();
    expect(ends).toHaveLength(1);
    expect(ends[0].relaunch).toBe(true);

    // The relaunch (any caller, any seed) continues from the point, with the cut history.
    mgr.close(id, 'pane relaunch');
    const relaunched = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, seedEvents: [] });
    expect(argsOf(spawnFn, 1)).toEqual(expect.arrayContaining(['--resume', SOURCE, '--resume-session-at=s1']));
    const seeded = events.filter((e) => e.id === relaunched && (e.event.type === 'user' || e.event.type === 'assistant'));
    expect(seeded.map((e) => e.event.uuid)).toEqual(['u1', 'x1']);

    // The first message taken up makes it real: the ledger lets go.
    children[1].emitEvent({ type: 'user', isReplay: true, uuid: 'msg-new', message: { role: 'user', content: [{ type: 'text', text: 'Reply THREE' }] } });
    expect(branches.get(SOURCE)).toBeNull();
  });

  it('interrupts a turn in progress and waits for it to end first', async () => {
    const { mgr, children, branches } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE });
    mgr.write(id, 'go on');
    let interrupted = false;
    const original = children[0].stdin.write;
    children[0].stdin.write = (chunk: string) => {
      if (chunk.includes('"interrupt"')) {
        interrupted = true;
        queueMicrotask(() => children[0].emitEvent({ type: 'result', subtype: 'error_during_execution', is_error: true }));
      }
      return original(chunk);
    };
    await mgr.rewind(id, { userMessageId: 'u2', restore: 'conversation' });
    expect(interrupted).toBe(true);
    expect(branches.get(SOURCE)).toEqual({ source: SOURCE, at: 's1' });
  });

  it('the relaunch continues on the model the person chose, not the one the cut-back transcript last answered on', async () => {
    // Verified on 2.1.337: a flagless `--resume-session-at` comes back on the
    // model of the last answer before the point — the model before a switch
    // the person made after it.
    const { mgr, children, spawnFn } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, model: 'sonnet' });
    await mgr.setModel(id, 'haiku');
    await mgr.rewind(id, { userMessageId: 'u2', restore: 'conversation' });
    await flush();
    mgr.close(id, 'pane relaunch');
    // The pane's relaunch names no model.
    mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, seedEvents: [] });
    expect(argsOf(spawnFn, 1)).toEqual(expect.arrayContaining(['--resume-session-at=s1', '--model', 'haiku']));
    expect(children).toHaveLength(2);
  });

  it('refuses code without checkpoints, and a message with nothing before it', async () => {
    const { mgr } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE });
    await expect(mgr.rewind(id, { userMessageId: 'u2', restore: 'code' })).rejects.toThrow(/checkpoints/);
    await expect(mgr.rewind(id, { userMessageId: 'nope', restore: 'conversation' })).rejects.toBeInstanceOf(ClaudeBranchError);
  });

  it('nothing is cut when the code cannot be put back', async () => {
    const { mgr, children, branches } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, fileCheckpointing: true });
    children[0].answer = (req) => (req.subtype === 'rewind_files' ? { canRewind: false, error: 'No file checkpoint found for this message.' } : {});
    await expect(mgr.rewind(id, { userMessageId: 'u2', restore: 'both' })).rejects.toThrow('No file checkpoint found for this message.');
    expect(branches.get(SOURCE)).toBeNull();
    expect(children[0].killed).toBeNull();
  });
});

describe('fork', () => {
  it('records a named fork from before a message, carrying the mode', () => {
    const { mgr, branches, modes } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, permissionMode: 'acceptEdits' });
    const forked = mgr.prepareFork(id, { userMessageId: 'u2' });
    expect(forked).toEqual({ claudeSessionId: `${MINTED}0` });
    // Named after what it is about — never the source's custom title (a job's own).
    expect(branches.get(`${MINTED}0`)).toEqual({ source: SOURCE, at: 's1', name: 'Fork: Edit a.txt please' });
    expect(modes.get(`${MINTED}0`)?.mode).toBe('acceptEdits');
  });

  it('the fork goes on with the model and effort the person chose', async () => {
    const { mgr, spawnFn, chosen } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, model: 'sonnet', effort: 'high' });
    await mgr.setModel(id, 'haiku');
    const forked = mgr.prepareFork(id, { userMessageId: 'u2' }) as { claudeSessionId: string };
    expect(chosen.get(forked.claudeSessionId)).toEqual({ model: 'haiku', effort: 'high' });
    mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: forked.claudeSessionId, seedEvents: [] });
    expect(argsOf(spawnFn, 1)).toEqual(expect.arrayContaining(['--fork-session', '--model', 'haiku', '--effort', 'high']));
  });

  it('a fork of a conversation nobody chose a model for names none — the CLI carries the transcript\'s on', () => {
    const { mgr, spawnFn, chosen } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE });
    const forked = mgr.prepareFork(id) as { claudeSessionId: string };
    expect(chosen.get(forked.claudeSessionId)).toEqual({ model: null, effort: null });
    mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: forked.claudeSessionId, seedEvents: [] });
    expect(argsOf(spawnFn, 1)).not.toContain('--model');
  });

  it('opening the fork spawns --fork-session under its own id; the source is untouched', () => {
    const { mgr, spawnFn, events } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE });
    const forked = mgr.prepareFork(id) as { claudeSessionId: string };
    const forkId = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: forked.claudeSessionId, seedEvents: [] });
    expect(argsOf(spawnFn, 1)).toEqual(expect.arrayContaining(['--resume', SOURCE, '--fork-session', '--session-id', forked.claudeSessionId, '--name', 'Fork: Edit a.txt please']));
    expect(argsOf(spawnFn, 1)).not.toContain('--resume-session-at');
    // The whole of it (the newest branch): both turns.
    const seeded = events.filter((e) => e.id === forkId && (e.event.type === 'user' || e.event.type === 'assistant'));
    expect(seeded.map((e) => e.event.uuid)).toEqual(['u1', 'x1', 'u2', 'x2']);
    expect(mgr.getSession(id)?.exited).toBe(false);
  });

  it('forking from the first message is a new conversation', () => {
    const { mgr } = setup();
    const id = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE });
    expect(mgr.prepareFork(id, { userMessageId: 'u1' })).toEqual({ claudeSessionId: `${MINTED}0` });
    const fresh = setup({ transcript: null });
    const other = fresh.mgr.createSession('agent-1', { callSource: 'chat' });
    expect(() => fresh.mgr.prepareFork(other)).toThrow(/send a message first/);
  });
});

describe('side questions', () => {
  it('asks on the model the conversation is on, and leaves no choice behind under its throwaway id', async () => {
    const { mgr, spawnFn, chosen } = setup();
    const parent = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE });
    await mgr.setModel(parent, 'haiku');
    const side = mgr.openSide(parent);
    expect(argsOf(spawnFn, 1)).toEqual(expect.arrayContaining(['--model', 'haiku']));
    expect(chosen.get(mgr.getSession(side)!.claudeSessionId)).toEqual({ model: null, effort: null });
    expect(chosen.get(SOURCE).model).toBe('haiku');
  });

  it('a throwaway, tool-less fork that is never listed and ends with its conversation', async () => {
    const { mgr, spawnFn, children } = setup();
    const parent = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE, env: { RUNHQ_JOB_ID: '' } });
    const side = mgr.openSide(parent);
    const args = argsOf(spawnFn, 1);
    expect(args).toEqual(expect.arrayContaining(['--resume', SOURCE, '--fork-session', '--no-session-persistence', '--strict-mcp-config']));
    expect(args.slice(-2)).toEqual(['--tools', '']);
    expect(mgr.getSessionsForAgent('agent-1').map((s) => s.id)).toEqual([parent]);
    expect(mgr.getSession(side)).toBeDefined();
    await mgr.close(parent, 'done');
    expect(children[1].killed).toBe('SIGTERM');
    expect(mgr.getSession(side)).toBeUndefined();
  });

  it('tells the usage ledger it is a side question, keeping the job headers its conversation carries', () => {
    const { mgr, spawnFn } = setup();
    const parent = mgr.createSession('agent-1', { callSource: 'job', resumeSessionId: SOURCE, env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Call-Source: job\nX-Job-Id: job_1' } });
    mgr.openSide(parent);
    const headers = (call: number) => (spawnFn.mock.calls[call]![2] as { env: NodeJS.ProcessEnv }).env.ANTHROPIC_CUSTOM_HEADERS;
    expect(headers(0)).toBe('X-Job-Id: job_1\nX-Call-Source: job');
    expect(headers(1)).toBe('X-Job-Id: job_1\nX-Call-Source: side_question');
  });

  it('closeSide closes only side questions', async () => {
    const { mgr } = setup();
    const parent = mgr.createSession('agent-1', { callSource: 'chat', resumeSessionId: SOURCE });
    const side = mgr.openSide(parent);
    expect(await mgr.closeSide(parent)).toBe(false);
    expect(await mgr.closeSide(side)).toBe(true);
    expect(mgr.getSession(parent)).toBeDefined();
  });
});
