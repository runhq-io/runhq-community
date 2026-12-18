/**
 * Terminal ⇄ chat continuity, against the real `claude` CLI.
 *
 * Every other test in this area drives fixtures. This one drives the binary,
 * because the whole feature rests on three claims about a program we do not
 * control, and each has already been wrong once in some version:
 *
 * 1. A conversation started outside RunHQ (as a terminal tab does) leaves a
 *    transcript our catalog can find and summarize.
 * 2. `--resume` continues that conversation with its context intact, keeps the
 *    same session id, and appends to the same transcript.
 * 3. The resumed stream does NOT replay history — which is exactly why the
 *    server seeds it into the replay buffer.
 *
 * Unit tests cannot catch a change in any of those. Live tests can.
 *
 * Requires a logged-in `claude` (subscription auth) and is excluded from the
 * default run; see `agent/LIVE_TESTS.md`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { ClaudeSessionCatalog } from './ClaudeSessionCatalog.js';
import { ClaudeCodeSessionManager, type ClaudeStreamEvent } from '../ClaudeCodeSessionManager.js';

const execFileAsync = promisify(execFile);

/** Small, cheap, and deterministic enough for a recall check. */
const MODEL = 'claude-haiku-4-5-20251001';
const CLAUDE_BIN = process.env.RUNHQ_CLAUDE_BIN || 'claude';
const CODEWORD = 'MARMALADE';

let workdir: string;

/** Drive the CLI the way a terminal tab does: one prompt, its own process. */
async function runInTerminalStyle(prompt: string, resumeSessionId?: string): Promise<string> {
  const args = ['-p', prompt, '--output-format', 'json', '--model', MODEL];
  if (resumeSessionId) args.push('--resume', resumeSessionId);
  const { stdout } = await execFileAsync(CLAUDE_BIN, args, {
    cwd: workdir,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ANTHROPIC_API_KEY: undefined } as NodeJS.ProcessEnv,
  });
  return stdout;
}

/** Collect a chat session's events until its turn completes. */
function runTurn(
  manager: ClaudeCodeSessionManager,
  instanceId: string,
  text: string,
  timeoutMs = 120_000,
): Promise<ClaudeStreamEvent[]> {
  return new Promise((resolve, reject) => {
    const collected: ClaudeStreamEvent[] = [];
    const timer = setTimeout(() => {
      manager.off('event', onEvent);
      reject(new Error(`turn did not finish within ${timeoutMs}ms`));
    }, timeoutMs);
    function onEvent(id: string, event: ClaudeStreamEvent) {
      if (id !== instanceId) return;
      collected.push(event);
      if (event.type === 'result' || event.type === 'runhq:exited') {
        clearTimeout(timer);
        manager.off('event', onEvent);
        resolve(collected);
      }
    }
    manager.on('event', onEvent);
    manager.write(instanceId, text);
  });
}

function assistantText(events: ClaudeStreamEvent[]): string {
  return events
    .filter((e) => e.type === 'assistant')
    .flatMap((e) => {
      const content = (e.message as { content?: unknown } | undefined)?.content;
      return Array.isArray(content) ? content : [];
    })
    .filter((b): b is { type: 'text'; text: string } =>
      !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text',
    )
    .map((b) => b.text)
    .join('\n');
}

describe('Claude Code conversation continuity (live CLI)', () => {
  beforeAll(() => {
    workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-continuity-'));
  });
  afterAll(() => {
    fs.rmSync(workdir, { recursive: true, force: true });
  });

  it('carries a conversation from a terminal into the chat surface and back', async () => {
    const catalog = new ClaudeSessionCatalog();

    // --- 1. A conversation happens "in a terminal", with no RunHQ involvement.
    await runInTerminalStyle(`Remember the codeword ${CODEWORD}. Reply with just: OK`);

    // --- 2. The chat surface discovers it. This is what the session list shows.
    const listed = await catalog.list(workdir);
    expect(listed.length).toBe(1);
    const conversation = listed[0];
    expect(conversation.title.toLowerCase()).toContain('codeword');
    expect(conversation.cwd).toBe(workdir);

    // --- 3. Its history is readable, in the same shape the live stream emits.
    const history = await catalog.transcript(workdir, conversation.sessionId);
    expect(history).not.toBeNull();
    expect(history!.events.some((e) => e.type === 'user')).toBe(true);
    expect(history!.events.some((e) => e.type === 'assistant')).toBe(true);

    // --- 4. The chat surface attaches to that same conversation.
    const manager = new ClaudeCodeSessionManager({ claudeBin: CLAUDE_BIN, defaultCwd: workdir });
    const instanceId = manager.createSession('agent-live', {
      callSource: 'chat',
      cwd: workdir,
      resumeSessionId: conversation.sessionId,
      model: MODEL,
      seedEvents: history!.events,
      seedTrimmed: history!.trimmed,
    });

    try {
      // The seeded history is what a connecting client renders, closed by the
      // marker that says "live output starts here".
      const replay = manager.getReplay(instanceId)!;
      expect(replay.claudeSessionId).toBe(conversation.sessionId);
      expect(replay.resumed).toBe(true);
      expect(replay.events.map((e) => e.type)).toContain('runhq:history');
      expect(replay.events[0].type).toBe('runhq:session');

      // --- 5. Context survived the hop: the chat knows what the terminal said.
      const turn = await runTurn(manager, instanceId, 'What was the codeword? Reply with just that word.');
      expect(assistantText(turn)).toContain(CODEWORD);

      // The CLI kept the same conversation id, so the handoff is round-trippable.
      const init = turn.find((e) => e.type === 'system' && e.subtype === 'init');
      expect(init?.session_id).toBe(conversation.sessionId);

      // --- 6. Nothing was replayed by `--resume` itself. If this ever starts
      // failing, the server-side seeding would be double-rendering history.
      const preTurnUserEvents = turn.filter((e) => e.type === 'user');
      expect(preTurnUserEvents.length).toBeLessThanOrEqual(2);
    } finally {
      manager.close(instanceId, 'test');
    }

    // --- 7. Back to a terminal: the same id resumes, still with the context,
    // and the chat's turn is part of the conversation it sees.
    const backInTerminal = await runInTerminalStyle(
      'What was the codeword? Reply with just that word.',
      conversation.sessionId,
    );
    expect(backInTerminal).toContain(CODEWORD);

    // Still one conversation, not a fork per surface.
    const listedAfter = await catalog.list(workdir);
    expect(listedAfter.map((s) => s.sessionId)).toEqual([conversation.sessionId]);
  }, 420_000);

  it('refuses a second live attachment to one conversation', async () => {
    // Two processes appending to one transcript would corrupt it. Verified
    // against the real manager, since the lock is what the 409 rests on.
    const catalog = new ClaudeSessionCatalog();
    const [conversation] = await catalog.list(workdir);
    expect(conversation).toBeDefined();

    const manager = new ClaudeCodeSessionManager({ claudeBin: CLAUDE_BIN, defaultCwd: workdir });
    const first = manager.createSession('agent-live', {
      callSource: 'chat',
      cwd: workdir,
      resumeSessionId: conversation.sessionId,
      model: MODEL,
    });
    try {
      expect(() =>
        manager.createSession('agent-live', {
          callSource: 'chat',
          cwd: workdir,
          resumeSessionId: conversation.sessionId,
          model: MODEL,
        }),
      ).toThrow(/already open/);
    } finally {
      manager.close(first, 'test');
    }
  }, 60_000);
});
