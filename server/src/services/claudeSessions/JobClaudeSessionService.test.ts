import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeCodeSessionManager, type ClaudeChild, type ClaudeSpawnFn } from '../ClaudeCodeSessionManager.js';
import { ClaudeSessionCatalog } from './ClaudeSessionCatalog.js';
import { ClaudeConversationStore } from './claudeConversationStore.js';
import { transcriptPath } from './transcriptPaths.js';
import { deriveJobClaudeLaunchSpec } from './jobClaudeLaunchSpec.js';
import { JobClaudeSessionService } from './JobClaudeSessionService.js';
import { MemoryConversationSettingsLedger } from './conversationSettings.js';

/**
 * A job names its worktree by the path stored on the job row — on a workspace
 * that is `/root/worktrees/<ticket>`, and `/root` is a symlink to
 * `/app/data/home`. The chat surface (the instances route, a terminal
 * take-over) attaches to the SAME directory by its resolved path, because that
 * is the name the CLI files the conversation under. One directory, two names:
 * the job's coder must still be found as the one writer of its conversation.
 *
 * The bug this pins: "Sync in a job" (and every other workflow-driven live
 * message) looked the chat process up by the job's raw path, missed the one
 * the user was talking to, and either typed the message into the terminal or
 * spawned a second process on the same transcript — which the CLI refuses, so
 * the instruction went nowhere.
 */

const TASK_ID = 'e0000046-8a34-4120-b1b2-22f7a998f2e7';
const JOB_ID = 'job_chat';
const AGENT_ID = 'agent_chat';

class SilentChild extends EventEmitter implements ClaudeChild {
  pid = 1;
  writes: string[] = [];
  stdin = { write: (data: string) => { this.writes.push(data); return true; } };
  stdout = { on: () => undefined };
  stderr = { on: () => undefined };
  kill() {
    setTimeout(() => this.emit('exit', 0), 1);
    return true;
  }
}

let root: string;
let home: string;
/** The directory as the OS resolves it — where the CLI files the transcript. */
let realWorktree: string;
/** The same directory by the name the job row stores. */
let linkedWorktree: string;
let children: SilentChild[];
let manager: ClaudeCodeSessionManager;
let service: JobClaudeSessionService;
let spawnFn: Mock<ClaudeSpawnFn>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-job-claude-'));
  home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const real = path.join(root, 'data', 'worktrees', 'ticket-e0000046');
  fs.mkdirSync(real, { recursive: true });
  // What `fs.realpathSync` will answer, in case the tmp root is itself a symlink (macOS /var).
  realWorktree = fs.realpathSync(real);
  fs.symlinkSync(path.join(root, 'data'), path.join(root, 'root'));
  linkedWorktree = path.join(root, 'root', 'worktrees', 'ticket-e0000046');
  expect(fs.realpathSync(linkedWorktree)).toBe(realWorktree);

  children = [];
  spawnFn = vi.fn(() => {
    const child = new SilentChild();
    children.push(child);
    return child;
  });
  manager = new ClaudeCodeSessionManager({ spawnFn, defaultCwd: home });
  service = new JobClaudeSessionService({
    jobs: { get: (id: string) => (id === JOB_ID ? { coderLaunchMode: 'chat' } : undefined) } as any,
    manager,
    events: { emit: vi.fn() } as any,
    catalog: new ClaudeSessionCatalog({ homeDir: home }),
    conversations: new ClaudeConversationStore({ projectRoots: () => [path.join(home, '.claude', 'projects')] }),
  });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function spec(cwd: string) {
  return deriveJobClaudeLaunchSpec({ taskId: TASK_ID, cwd, prompt: '' });
}

/** File a transcript for the job's conversation exactly where the CLI would: under the resolved cwd it ran in. */
function writeTranscript(claudeSessionId: string, cwd: string = realWorktree) {
  const file = transcriptPath(cwd, claudeSessionId, home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = (extra: object) =>
    JSON.stringify({ sessionId: claudeSessionId, cwd, timestamp: '2026-09-16T10:00:00.000Z', ...extra });
  fs.writeFileSync(
    file,
    [
      record({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } }),
      record({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'hi' }] } }),
    ].join('\n') + '\n',
  );
}

describe('JobClaudeSessionService — one worktree, two names', () => {
  it('deliverToLiveOwner finds the chat the user opened under the resolved path when the job names the symlink', () => {
    const { claudeSessionId } = spec(realWorktree);
    // The instances route / a take-over: attached by the resolved path.
    const chat = manager.createSession(AGENT_ID, { callSource: 'chat', cwd: realWorktree, resumeSessionId: claudeSessionId });

    // The workflow: looks the owner up by the job row's path.
    const owner = service.deliverToLiveOwner(linkedWorktree, claudeSessionId, 'sync main');

    expect(owner).toBe(chat);
    expect(children).toHaveLength(1);
    expect(children[0].writes.some((w) => w.includes('sync main'))).toBe(true);
  });

  it('resumeAndDeliver reuses that chat instead of putting a second writer on the transcript', async () => {
    const { claudeSessionId } = spec(realWorktree);
    const chat = manager.createSession(AGENT_ID, { callSource: 'chat', cwd: realWorktree, resumeSessionId: claudeSessionId });

    const instanceId = await service.resumeAndDeliver({
      jobId: JOB_ID,
      agentId: AGENT_ID,
      terminalId: 'terminal-1',
      spec: spec(linkedWorktree),
      content: 'sync main',
    });

    expect(instanceId).toBe(chat);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it('resumeAndDeliver with no chat open resumes the conversation the CLI filed under the resolved path', async () => {
    const { claudeSessionId } = spec(realWorktree);
    writeTranscript(claudeSessionId);

    const instanceId = await service.resumeAndDeliver({
      jobId: JOB_ID,
      agentId: AGENT_ID,
      terminalId: 'terminal-1',
      spec: spec(linkedWorktree),
      content: 'sync main',
    });

    expect(instanceId).toBeTruthy();
    // History was found ⇒ `--resume <id>`, not a fresh `--session-id` that
    // would collide with the existing conversation.
    const args = spawnFn.mock.calls[0][1];
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe(claudeSessionId);
    expect(manager.getReplay(instanceId!)?.events.some((e) => e.type === 'runhq:history')).toBe(true);
  });

  it('resumeAndDeliver resumes a conversation the CLI filed under another directory instead of colliding with it', async () => {
    // The job's coder ran in the shared checkout before its worktree existed
    // (or the worktree was renamed since). The CLI resumes by id regardless of
    // directory — and refuses a `--session-id` it already holds — so the answer
    // to "does this conversation exist?" has to be the CLI's answer, not "is
    // there a file under this cwd's slug?". That is what the PTY relaunch
    // already asks (claudeConversationStore.ts); the chat path asked the
    // catalog by cwd, got null, and started a session that died at launch with
    // "Session ID <id> is already in use." — the instruction with it.
    const { claudeSessionId } = spec(realWorktree);
    const checkout = fs.realpathSync(fs.mkdirSync(path.join(root, 'data', 'runhq'), { recursive: true })!);
    writeTranscript(claudeSessionId, checkout);

    const instanceId = await service.resumeAndDeliver({
      jobId: JOB_ID,
      agentId: AGENT_ID,
      terminalId: 'terminal-1',
      spec: spec(linkedWorktree),
      content: 'sync main',
    });

    expect(instanceId).toBeTruthy();
    const args = spawnFn.mock.calls[0][1];
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe(claudeSessionId);
    expect(args).not.toContain('--session-id');
    // …and the conversation it resumes is what the chat shows as its history.
    const replay = manager.getReplay(instanceId!)?.events ?? [];
    expect(replay.some((e) => e.type === 'runhq:history')).toBe(true);
    expect(JSON.stringify(replay)).toContain('hello');
  });

  it('resumeAndDeliver resumes a conversation whose transcript exists but cannot be read, and says the history is missing', async () => {
    // The CLI holds the conversation (the store finds a non-empty entry under
    // its id), but the file cannot be replayed — here a directory in its place.
    // Still a resume: `--session-id` would collide. And the chat is told the
    // earlier messages are NOT on screen (trimmed), because they are still in
    // Claude's context — an empty, "nothing to replay" history would lie.
    const { claudeSessionId } = spec(realWorktree);
    const file = transcriptPath(realWorktree, claudeSessionId, home);
    fs.mkdirSync(file, { recursive: true });

    const instanceId = await service.resumeAndDeliver({
      jobId: JOB_ID,
      agentId: AGENT_ID,
      terminalId: 'terminal-1',
      spec: spec(linkedWorktree),
      content: 'sync main',
    });

    const args = spawnFn.mock.calls[0][1];
    expect(args).toContain('--resume');
    const history = manager.getReplay(instanceId!)?.events.find((e) => e.type === 'runhq:history') as { trimmed?: boolean } | undefined;
    expect(history).toBeDefined();
    expect(history!.trimmed).toBe(true);
  });

  it('a relaunch retires the dead record of the same conversation, whichever name each side used', async () => {
    const { claudeSessionId } = spec(realWorktree);
    // The chat the user opened under the resolved path, later dead (server
    // restart, crash): its record stays listed until something retires it.
    const dead = manager.createSession(AGENT_ID, { callSource: 'chat', cwd: realWorktree, resumeSessionId: claudeSessionId });
    children[0].emit('exit', 1, null);
    expect(manager.getSession(dead)?.exited).toBe(true);

    const revived = await service.resumeAndDeliver({
      jobId: JOB_ID,
      agentId: AGENT_ID,
      terminalId: 'terminal-1',
      spec: spec(linkedWorktree),
      content: 'sync main',
    });

    expect(revived).not.toBe(dead);
    // One conversation, listed once: the dead record is gone, not left beside
    // the replacement for the instances list to show twice.
    expect(manager.getSession(dead)).toBeUndefined();
    expect(manager.getSessionsForAgent(AGENT_ID).map((s) => s.id)).toEqual([revived]);
  });

  it('a chat the workflow launched by the job path is what the instances route then finds by the resolved path', async () => {
    const launched = await service.launch({
      jobId: JOB_ID,
      agentId: AGENT_ID,
      terminalId: 'terminal-1',
      spec: { ...spec(linkedWorktree), prompt: 'do the task' },
    });

    expect(manager.liveInstanceFor(realWorktree, spec(realWorktree).claudeSessionId)).toBe(launched.instanceId);
  });
});

describe('JobClaudeSessionService — the mode a relaunched coder runs in', () => {
  function withLedger(recorded: Map<string, { mode: string; setAt: number }>) {
    manager = new ClaudeCodeSessionManager({
      spawnFn,
      defaultCwd: home,
      modeLedger: {
        get: (id) => recorded.get(id) ?? null,
        record: (id, mode, setAt) => void recorded.set(id, { mode, setAt }),
        forget: (id) => void recorded.delete(id),
      },
    });
    service = new JobClaudeSessionService({
      jobs: { get: (id: string) => (id === JOB_ID ? { coderLaunchMode: 'chat' } : undefined) } as any,
      manager,
      events: { emit: vi.fn() } as any,
      catalog: new ClaudeSessionCatalog({ homeDir: home }),
      conversations: new ClaudeConversationStore({ projectRoots: () => [path.join(home, '.claude', 'projects')] }),
    });
  }
  const relaunch = () =>
    service.resumeAndDeliver({ jobId: JOB_ID, agentId: AGENT_ID, terminalId: 'terminal-1', spec: spec(linkedWorktree), content: 'go on' });
  const modeArg = () => {
    const args = spawnFn.mock.calls.at(-1)![1];
    return args[args.indexOf('--permission-mode') + 1];
  };

  it('continues in a mode the user picked live — a restart does not put it back in bypass', async () => {
    const { claudeSessionId } = spec(realWorktree);
    writeTranscript(claudeSessionId); // last prompt at 2026-09-16T10:00Z
    withLedger(new Map([[claudeSessionId, { mode: 'default', setAt: Date.parse('2026-09-16T10:05:00.000Z') }]]));

    await relaunch();

    expect(modeArg()).toBe('default');
  });

  it('a conversation RunHQ has no record of runs in the job\'s own mode', async () => {
    const { claudeSessionId } = spec(realWorktree);
    writeTranscript(claudeSessionId);
    withLedger(new Map());

    await relaunch();

    expect(modeArg()).toBe('bypassPermissions');
  });
});

describe('JobClaudeSessionService — a confined job', () => {
  // An Errors-tab ticket is untrusted, so its job runs confined; created for
  // the chat, its launch used to throw "Claude Code chat is unavailable for
  // this job" and the coder never started. The chat process now runs in the
  // job's sandbox, under the coder HOME its terminal uses.
  let coderHome: string;
  let wraps: Array<{ command: string; args: string[]; cwd: string }>;
  let confinedService: JobClaudeSessionService;

  beforeEach(() => {
    coderHome = path.join(root, 'coder-homes', AGENT_ID);
    wraps = [];
    const confinement = {
      homeDir: coderHome,
      confinesAgent: true,
      scratchDir: path.join(root, 'sessions', AGENT_ID),
      // The sandbox names the worktree by the job row's (bind) path.
      asSeen: () => linkedWorktree,
      wrap: (spawn: { command: string; args: string[]; cwd: string }) => {
        wraps.push(spawn);
        return { command: 'bwrap', args: ['--chdir', linkedWorktree, '--', spawn.command, ...spawn.args], cwd: realWorktree };
      },
      adopt: <T,>(child: T) => child,
    };
    confinedService = new JobClaudeSessionService({
      jobs: { get: (id: string) => (id === JOB_ID ? { coderLaunchMode: 'chat' } : undefined) } as any,
      manager,
      events: { emit: vi.fn() } as any,
      catalog: new ClaudeSessionCatalog({ homeDir: home }),
      conversations: new ClaudeConversationStore({ projectRoots: () => [path.join(home, '.claude', 'projects')] }),
      confinement: (jobId, agentId) => (jobId === JOB_ID && agentId === AGENT_ID ? confinement : null),
    });
  });

  it('launches the coder inside the sandbox instead of refusing', async () => {
    const result = await confinedService.launch({ jobId: JOB_ID, agentId: AGENT_ID, terminalId: 'terminal-1', spec: { ...spec(linkedWorktree), prompt: 'fix it' } });

    expect(result.submitted).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [command, args] = spawnFn.mock.calls[0];
    expect(command).toBe('bwrap');
    expect(args.slice(args.indexOf('--') + 1, args.indexOf('--') + 2)).toEqual(['claude']);
    expect(wraps[0].args).toContain('--session-id');
    expect(children[0].writes.some((w) => w.includes('fix it'))).toBe(true);
  });

  it("resumes the conversation from the coder HOME the sandboxed CLI will --resume from, not the account's", async () => {
    const { claudeSessionId } = spec(linkedWorktree);
    // Filed by a confined claude: in the coder HOME, under the sandbox's name for the worktree.
    const file = path.join(coderHome, '.claude', 'projects', linkedWorktree.replace(/[^a-zA-Z0-9]/g, '-'), `${claudeSessionId}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: 'u1', sessionId: claudeSessionId, cwd: linkedWorktree, message: { role: 'user', content: 'from the sandbox' } }) + '\n');

    const instanceId = await confinedService.resumeAndDeliver({ jobId: JOB_ID, agentId: AGENT_ID, terminalId: 'terminal-1', spec: spec(linkedWorktree), content: 'next' });

    expect(wraps[0].args).toContain('--resume');
    expect(wraps[0].args).not.toContain('--session-id');
    expect(JSON.stringify(manager.getReplay(instanceId!)?.events ?? [])).toContain('from the sandbox');
  });

  it("does not resume a conversation only the account's HOME holds — the sandboxed CLI cannot see it", async () => {
    const { claudeSessionId } = spec(realWorktree);
    writeTranscript(claudeSessionId);

    await confinedService.launch({ jobId: JOB_ID, agentId: AGENT_ID, terminalId: 'terminal-1', spec: spec(linkedWorktree) });

    // `--resume` there would exit 1 "No conversation found".
    expect(wraps[0].args).toContain('--session-id');
    expect(wraps[0].args).not.toContain('--resume');
  });
});

describe("JobClaudeSessionService.open — a pane opening the job's chat", () => {
  // job_ExampleJob000010: the job's coder had never launched, so clicking
  // Formatted on its pane minted a NEW conversation on a random id with no
  // mode. The CLI ran it in `default`, every Edit and most Bash calls asked
  // for an approval the chat cannot give, and each one was refused.
  const open = (terminalId = 'terminal-1') =>
    service.open({ jobId: JOB_ID, agentId: AGENT_ID, terminalId, spec: spec(linkedWorktree) });
  const lastArgs = () => spawnFn.mock.calls.at(-1)![1];

  it("starts the job's own conversation, under its derived id and in the job's mode, and sends nothing", async () => {
    const opened = await open();

    expect(opened).toEqual({ instanceId: expect.any(String), created: true });
    const args = lastArgs();
    expect(args[args.indexOf('--session-id') + 1]).toBe(spec(linkedWorktree).claudeSessionId);
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(children[0].writes.filter((w) => JSON.parse(w).type === 'user')).toEqual([]);
  });

  it('resumes the conversation when the CLI already holds it', async () => {
    writeTranscript(spec(realWorktree).claudeSessionId);

    await open();

    expect(lastArgs()).toContain('--resume');
    expect(lastArgs()).not.toContain('--session-id');
  });

  it('hands back the process this pane already has, without a second spawn', async () => {
    const first = await open();
    const again = await open();

    expect(again).toEqual({ instanceId: (first as { instanceId: string }).instanceId, created: false });
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it("says the job's chat is busy when another terminal's pane holds it", async () => {
    const first = await open('terminal-1');

    expect(await open('terminal-2')).toEqual({ busy: (first as { instanceId: string }).instanceId });
  });

  it('the launch sends the ticket into a chat the pane opened before it — once', async () => {
    const opened = await open();
    const launch = () => service.launch({ jobId: JOB_ID, agentId: AGENT_ID, terminalId: 'terminal-1', spec: { ...spec(linkedWorktree), prompt: 'fix it' } });

    const result = await launch();
    expect(result).toEqual({ instanceId: (opened as { instanceId: string }).instanceId, resumed: false, submitted: true });
    expect(children[0].writes.filter((w) => w.includes('fix it'))).toHaveLength(1);

    // A rerun finds a coder at work and does not send the ticket twice.
    expect((await launch()).submitted).toBe(false);
    expect(children[0].writes.filter((w) => w.includes('fix it'))).toHaveLength(1);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });

  it('the launch does not send the ticket into a pane-opened chat someone already spoke into', async () => {
    const opened = await open();
    manager.write((opened as { instanceId: string }).instanceId, 'look at the settings page first');

    const result = await service.launch({ jobId: JOB_ID, agentId: AGENT_ID, terminalId: 'terminal-1', spec: { ...spec(linkedWorktree), prompt: 'fix it' } });

    expect(result.submitted).toBe(false);
    expect(children[0].writes.some((w) => w.includes('fix it'))).toBe(false);
  });
});

describe('JobClaudeSessionService — the model picked in New job', () => {
  function withPick(coderModel: string | null, ledger: MemoryConversationSettingsLedger) {
    manager = new ClaudeCodeSessionManager({ spawnFn, defaultCwd: home, settingsLedger: ledger });
    service = new JobClaudeSessionService({
      jobs: { get: (id: string) => (id === JOB_ID ? { coderLaunchMode: 'chat', coderModel } : undefined) } as any,
      manager,
      events: { emit: vi.fn() } as any,
      catalog: new ClaudeSessionCatalog({ homeDir: home }),
      conversations: new ClaudeConversationStore({ projectRoots: () => [path.join(home, '.claude', 'projects')] }),
    });
  }
  const launch = () => service.launch({ jobId: JOB_ID, agentId: AGENT_ID, terminalId: 'terminal-1', spec: spec(linkedWorktree) });
  const modelArg = () => {
    const args = spawnFn.mock.calls.at(-1)![1] as string[];
    const at = args.indexOf('--model');
    return at === -1 ? null : args[at + 1];
  };

  it('the job’s first conversation starts on it, and keeps it as the conversation’s choice', async () => {
    const ledger = new MemoryConversationSettingsLedger();
    withPick('opus', ledger);
    await launch();
    expect(modelArg()).toBe('opus');
    expect(ledger.get(spec(realWorktree).claudeSessionId).model).toBe('opus');
  });

  it('a model switched to in the chat is what a relaunch runs on, not the pick', async () => {
    const ledger = new MemoryConversationSettingsLedger();
    const { claudeSessionId } = spec(realWorktree);
    ledger.record(claudeSessionId, { model: 'sonnet' });
    writeTranscript(claudeSessionId);
    withPick('opus', ledger);
    await launch();
    expect(modelArg()).toBe('sonnet');
  });

  it('no pick names no model: the CLI’s own default', async () => {
    withPick(null, new MemoryConversationSettingsLedger());
    await launch();
    expect(modelArg()).toBeNull();
  });
});
