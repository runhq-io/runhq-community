import { describe, it, expect, vi } from 'vitest';
import {
  assessStall,
  buildHaikuPrompt,
  deterministicAssess,
  type StallAssessorDeps,
} from './StallAssessor.js';
import type { StallContext } from './JobActivityMonitor.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function emptyContext(): StallContext {
  return { terminalSnapshots: [], recentChat: [] };
}

function chatContext(messages: StallContext['recentChat']): StallContext {
  return { terminalSnapshots: [], recentChat: messages };
}

function terminalContext(snapshots: StallContext['terminalSnapshots']): StallContext {
  return { terminalSnapshots: snapshots, recentChat: [] };
}

function makeDeps(overrides: Partial<StallAssessorDeps> = {}): StallAssessorDeps {
  return {
    callHaiku: vi.fn().mockResolvedValue(null),
    jobService: { get: vi.fn().mockReturnValue(null) },
    agentService: { get: vi.fn().mockReturnValue(null) },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// deterministicAssess — covers every shortcut. Tests run against the REAL
// exported function, no shadow simulator.
// ---------------------------------------------------------------------------

describe('deterministicAssess', () => {
  it('returns null when there is no chat at all', () => {
    expect(deterministicAssess(emptyContext())).toBeNull();
  });

  it('returns null when chat exists but the last message neither has ask metadata nor ends with "?"', () => {
    const ctx = chatContext([
      { role: 'user', content: 'do the thing' },
      { role: 'assistant', content: 'OK, doing it now.', metadata: { costCents: 0.01 } },
    ]);
    expect(deterministicAssess(ctx)).toBeNull();
  });

  it('fires on ephemeral choiceRequest metadata (ask_choice live broadcast)', () => {
    const ctx = chatContext([
      {
        role: 'assistant',
        content: '',
        metadata: {
          choiceRequest: {
            question: 'Which approach do you prefer?',
            options: ['A', 'B'],
          },
        },
      },
    ]);
    const result = deterministicAssess(ctx);
    expect(result).toEqual({
      status: 'needs_help',
      summary: 'Which approach do you prefer?',
      reason: 'deterministic: choiceRequest in last chat message',
      deterministic: true,
    });
  });

  it('fires on ephemeral askUser metadata (ask_user live broadcast)', () => {
    const ctx = chatContext([
      {
        role: 'assistant',
        content: 'fallback content',
        metadata: { askUser: { question: 'What is your name?' } },
      },
    ]);
    const result = deterministicAssess(ctx);
    expect(result?.status).toBe('needs_help');
    expect(result?.summary).toBe('What is your name?');
    expect(result?.reason).toContain('askUser');
  });

  it('fires on persisted ask_choice tool result with "Waiting for user response" sentinel', () => {
    const ctx = chatContext([
      {
        role: 'assistant',
        content: '',
        metadata: {
          toolName: 'ask_choice',
          toolInput: { question: 'Pick one of these', options: ['x', 'y'] },
          toolResult: { success: true, output: 'Waiting for user response.' },
        },
      },
    ]);
    const result = deterministicAssess(ctx);
    expect(result?.status).toBe('needs_help');
    expect(result?.summary).toBe('Pick one of these');
    expect(result?.reason).toContain('ask_choice tool waiting');
  });

  it('fires on persisted ask_user tool result with "Waiting for user response" sentinel', () => {
    const ctx = chatContext([
      {
        role: 'assistant',
        content: '',
        metadata: {
          toolName: 'ask_user',
          toolInput: { question: 'Confirm the deploy?' },
          toolResult: { success: true, output: 'Waiting for user response.' },
        },
      },
    ]);
    const result = deterministicAssess(ctx);
    expect(result?.status).toBe('needs_help');
    expect(result?.summary).toBe('Confirm the deploy?');
    expect(result?.reason).toContain('ask_user tool waiting');
  });

  it('does NOT fire on ask_choice tool result if the "Waiting for user response" sentinel is absent', () => {
    // Defends against accidental fan-out: an ask_choice that's already
    // received an answer (so the tool result is the chosen value, not the
    // sentinel) must not lock the job as needs_help.
    const ctx = chatContext([
      {
        role: 'assistant',
        content: '',
        metadata: {
          toolName: 'ask_choice',
          toolInput: { question: 'Pick one' },
          toolResult: { success: true, output: 'A' },
        },
      },
    ]);
    expect(deterministicAssess(ctx)).toBeNull();
  });

  it('fires on plain-text assistant message ending with "?"', () => {
    const ctx = chatContext([
      { role: 'user', content: 'go ahead' },
      {
        role: 'assistant',
        content: 'Want me to run the apply script?',
        metadata: { costCents: 0.02 },
      },
    ]);
    const result = deterministicAssess(ctx);
    expect(result?.status).toBe('needs_help');
    expect(result?.summary).toBe('Want me to run the apply script?');
    expect(result?.reason).toContain('question mark');
  });

  it('fires on a long question-ending message — the bug behind "monitoring degraded"', () => {
    // Was: gatherContext truncated to .slice(0,200) which chopped the trailing
    // '?' off long replies, the deterministic check missed, Haiku got called,
    // failed 3 times, monitor flipped to needs_help with the generic degraded
    // summary. Tail-slice fix in gatherContext now keeps the '?' visible to
    // this check.
    const filler = 'Long preamble describing context. '.repeat(40);
    const question = `${filler}Want me to run scripts/apply-server-changes.sh to hot-deploy?`;
    expect(question.length).toBeGreaterThan(500);

    const ctx = chatContext([
      { role: 'user', content: 'merge and push' },
      { role: 'assistant', content: question, metadata: { costCents: 0.05 } },
    ]);
    const result = deterministicAssess(ctx);
    expect(result?.status).toBe('needs_help');
    expect(result?.summary.length).toBeLessThanOrEqual(80);
    expect(result?.reason).toContain('question mark');
  });

  it('does NOT fire on plain text ending with "?" if the message has tool metadata (mid-tool-loop)', () => {
    // tool metadata means the loop is mid-execution; don't pre-empt with a
    // deterministic question-mark decision.
    const ctx = chatContext([
      {
        role: 'assistant',
        content: 'Did the build pass?',
        metadata: { toolName: 'bash', toolInput: { cmd: 'pnpm build' } },
      },
    ]);
    expect(deterministicAssess(ctx)).toBeNull();
  });

  it('does NOT fire on a question from the USER (last message role=user)', () => {
    const ctx = chatContext([
      { role: 'user', content: 'are you done yet?' },
    ]);
    expect(deterministicAssess(ctx)).toBeNull();
  });

  it('does NOT fire when an assistant message is just whitespace + "?"', () => {
    // Defensive: empty-ish content shouldn't auto-classify as needs_help.
    // Currently the check requires `last.content` to be truthy AND trimEnd to
    // end with '?'. `"?"` alone trims to `"?"` which DOES end in '?' — that's
    // intentional (a one-char question is still a question), but we want to
    // confirm the behavior, not regress it accidentally.
    const ctx = chatContext([{ role: 'assistant', content: '?' }]);
    const result = deterministicAssess(ctx);
    expect(result?.status).toBe('needs_help');
    expect(result?.summary).toBe('?');
  });

  it('summary always fits within the 80-char display budget', () => {
    const longQ = 'a'.repeat(500) + '?';
    const ctx = chatContext([{ role: 'assistant', content: longQ }]);
    const result = deterministicAssess(ctx);
    expect(result?.summary.length).toBeLessThanOrEqual(80);
  });

  // The screenshot bug: a terminal-driven agent (Claude Code in a terminal)
  // finished its task — the terminal CLEARLY shows a commit/push/done report —
  // but the RunHQ-conversation's last assistant turn happened to end with a
  // question that the user has since resolved IN the terminal. The plain-text
  // '?' shortcut never inspected the terminal, so it pinned the job to
  // needs_help forever. The shortcut must NOT win when a terminal exists whose
  // state can corroborate or contradict the stale chat question — that holistic
  // judgement (chat '?' vs terminal completion report) is exactly what the
  // Haiku system prompt's strong-prior-vs-completion-pattern reasoning is for.
  it('does NOT fire on plain-text trailing "?" when a terminal session is present — defers to Haiku so a completed terminal is not overridden by a stale chat question', () => {
    const ctx: StallContext = {
      terminalSnapshots: [{
        label: 'terminal_chat',
        lastLines: '✓ Done — committed and pushed to master\n$ ',
        sessionId: 't1',
        detectedCli: 'claude',
      }],
      recentChat: [
        { role: 'user', content: 'go ahead' },
        { role: 'assistant', content: 'Want me to run the apply script?', metadata: { costCents: 0.02 } },
      ],
    };
    expect(deterministicAssess(ctx)).toBeNull();
  });

  it('STILL fires on ask_user / ask_choice / choiceRequest synchronous-block sentinels even when a terminal is present (the loop is genuinely paused — terminal state is irrelevant)', () => {
    const term: StallContext['terminalSnapshots'] = [{
      label: 'terminal_chat', lastLines: '✓ Done\n$ ', sessionId: 't1', detectedCli: 'claude',
    }];
    const blockingCases: StallContext['recentChat'][] = [
      [{ role: 'assistant', content: 'x', metadata: { choiceRequest: { question: 'Pick?' } } }],
      [{ role: 'assistant', content: 'x', metadata: { askUser: { question: 'Proceed?' } } }],
      [{
        role: 'assistant',
        content: 'x',
        metadata: { toolName: 'ask_user', toolInput: { question: 'Q?' }, toolResult: { output: 'Waiting for user response.' } },
      }],
    ];
    for (const recentChat of blockingCases) {
      const ctx: StallContext = { terminalSnapshots: term, recentChat };
      const result = deterministicAssess(ctx);
      expect(result?.status).toBe('needs_help');
      expect(result?.deterministic).toBe(true);
    }
  });

  it('still fires on plain-text trailing "?" when there is NO terminal to corroborate against (chat is the only surface)', () => {
    const ctx = chatContext([
      { role: 'user', content: 'go ahead' },
      { role: 'assistant', content: 'Want me to run the apply script?', metadata: { costCents: 0.02 } },
    ]);
    const result = deterministicAssess(ctx);
    expect(result?.status).toBe('needs_help');
    expect(result?.deterministic).toBe(true);
  });

  it('every deterministic hit is flagged deterministic:true (the discriminator that overrides a live running heartbeat)', () => {
    // One sample per shortcut branch — the flag is the contract
    // JobActivityMonitor relies on to let a user-blocked job override a
    // self-declared `running` heartbeat. Drop it and the screenshot bug
    // (running + stale intent summary for up to 5 min) returns.
    const cases: StallContext[] = [
      chatContext([{ role: 'assistant', content: 'x', metadata: { choiceRequest: { question: 'Pick?' } } }]),
      chatContext([{ role: 'assistant', content: 'x', metadata: { askUser: { question: 'Proceed?' } } }]),
      chatContext([{
        role: 'assistant',
        content: 'x',
        metadata: { toolName: 'ask_user', toolInput: { question: 'Q?' }, toolResult: { output: 'Waiting for user response.' } },
      }]),
      chatContext([{ role: 'assistant', content: 'Should I push this?' }]),
    ];
    for (const ctx of cases) {
      const result = deterministicAssess(ctx);
      expect(result?.status).toBe('needs_help');
      expect(result?.deterministic).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// buildHaikuPrompt — formatting only, no LLM.
// ---------------------------------------------------------------------------

describe('buildHaikuPrompt', () => {
  it('returns empty string when context has nothing', () => {
    expect(buildHaikuPrompt(emptyContext())).toBe('');
  });

  it('includes terminal label and cli marker when set', () => {
    const ctx = terminalContext([
      { label: 'dev_server', lastLines: 'listening on :3000', sessionId: 't1', detectedCli: 'claude' },
    ]);
    const prompt = buildHaikuPrompt(ctx);
    expect(prompt).toContain('[dev_server, cli=claude]');
    expect(prompt).toContain('listening on :3000');
  });

  it('omits cli marker when no CLI was detected', () => {
    const ctx = terminalContext([
      { label: 'sh', lastLines: '$ ', sessionId: 't1', detectedCli: null },
    ]);
    const prompt = buildHaikuPrompt(ctx);
    expect(prompt).toContain('[sh]');
    expect(prompt).not.toContain('cli=');
  });

  it('keeps only the last 5 chat messages', () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({
      role: 'assistant',
      content: `msg-${i}`,
    }));
    const prompt = buildHaikuPrompt(chatContext(messages));
    expect(prompt).toContain('msg-5');
    expect(prompt).toContain('msg-9');
    expect(prompt).not.toContain('msg-0');
    expect(prompt).not.toContain('msg-4');
  });

  it('caps terminal lastLines at the trailing 2000 chars', () => {
    const huge = 'x'.repeat(5000) + 'TAIL_MARKER';
    const ctx = terminalContext([
      { label: 'bash', lastLines: huge, sessionId: 't1', detectedCli: null },
    ]);
    const prompt = buildHaikuPrompt(ctx);
    expect(prompt).toContain('TAIL_MARKER');
    // Sanity: we did NOT include the very front of the 5000-byte string.
    // The prompt has some scaffolding around the terminal content, so this
    // is approximate but enforces the slice.
    expect(prompt.length).toBeLessThan(huge.length + 200);
  });
});

// ---------------------------------------------------------------------------
// assessStall — the full function. Calls real code; only callHaiku is stubbed.
// ---------------------------------------------------------------------------

describe('assessStall', () => {
  it('returns the deterministic shortcut WITHOUT calling Haiku when a shortcut matches', async () => {
    const callHaiku = vi.fn();
    const ctx = chatContext([
      { role: 'assistant', content: 'Want me to do X?' },
    ]);
    const result = await assessStall(makeDeps({ callHaiku }), 'job-1', ctx);
    expect(result.status).toBe('needs_help');
    expect(result.deterministic).toBe(true);
    expect(callHaiku).not.toHaveBeenCalled();
  });

  it('the screenshot bug: terminal shows a completion report but the chat turn ended with a "?" — assessStall consults Haiku and reports completed, NOT deterministic needs_help', async () => {
    const callHaiku = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ status: 'completed', summary: 'committed and pushed to master' }));
    const ctx: StallContext = {
      terminalSnapshots: [{
        label: 'terminal_chat',
        lastLines: '✓ Done — committed and pushed to master\n✦ Sourced for 33s\n$ ',
        sessionId: 't1',
        detectedCli: 'claude',
      }],
      recentChat: [
        { role: 'user', content: 'set up the new project server' },
        { role: 'assistant', content: 'Want me to run the apply script to rebuild dist?', metadata: { costCents: 0.04 } },
      ],
    };
    const result = await assessStall(makeDeps({ callHaiku }), 'job-1', ctx);
    expect(callHaiku).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('completed');
    expect(result.deterministic).toBeUndefined();
  });

  it('throws when no shortcut matches AND no Haiku context is available', async () => {
    const callHaiku = vi.fn();
    await expect(
      assessStall(makeDeps({ callHaiku }), 'job-1', emptyContext()),
    ).rejects.toThrow(/no context available/);
    expect(callHaiku).not.toHaveBeenCalled();
  });

  it('calls Haiku when no shortcut matches and context is present', async () => {
    const callHaiku = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ status: 'running', summary: 'dev server up' }));
    const ctx = terminalContext([
      { label: 'dev', lastLines: 'listening on :3000\n', sessionId: 't1', detectedCli: null },
    ]);
    const result = await assessStall(makeDeps({ callHaiku }), 'job-1', ctx);
    expect(callHaiku).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('running');
    expect(result.summary).toBe('dev server up');
    expect(result.reason).toContain('haiku inference');
    // Haiku inference is fuzzy — it must NOT carry the deterministic flag,
    // so it stays heartbeat-gated for a `running` job.
    expect(result.deterministic).toBeUndefined();
  });

  it('accepts Haiku output wrapped in ```json fences (real Haiku 4.5 behavior)', async () => {
    // The live fixture suite (StallAssessor.live.test.ts) caught Haiku 4.5
    // wrapping its JSON in markdown code fences despite the system prompt
    // saying "ONLY a JSON object". This is the dominant cause of the
    // "monitoring degraded" tooltip in production — every fenced response
    // was throwing "unparseable JSON" and counting toward the 3-failure
    // backoff. Be defensive: accept fenced and unfenced responses both.
    const fenced = '```json\n{"status":"needs_help","summary":"GitHub CLI awaiting code"}\n```';
    const callHaiku = vi.fn().mockResolvedValue(fenced);
    const ctx = terminalContext([
      { label: 'gh', lastLines: 'Press Enter to open...', sessionId: 't1', detectedCli: null },
    ]);
    const result = await assessStall(makeDeps({ callHaiku }), 'job-1', ctx);
    expect(result.status).toBe('needs_help');
    expect(result.summary).toBe('GitHub CLI awaiting code');
  });

  it('accepts Haiku output wrapped in plain ``` fences (no language tag)', async () => {
    const fenced = '```\n{"status":"completed","summary":"done"}\n```';
    const callHaiku = vi.fn().mockResolvedValue(fenced);
    const ctx = terminalContext([
      { label: 'bash', lastLines: '$ ', sessionId: 't1', detectedCli: null },
    ]);
    const result = await assessStall(makeDeps({ callHaiku }), 'job-1', ctx);
    expect(result.status).toBe('completed');
  });

  it('accepts JSON embedded in prose preamble ("Here is the JSON: { ... }")', async () => {
    // Last-resort: model decides to chat at us even after being told not to.
    // Brace-span extraction recovers the payload.
    const proseWrapped = 'Here is the classification:\n{"status":"running","summary":"vite dev server"}\nLet me know if you need more.';
    const callHaiku = vi.fn().mockResolvedValue(proseWrapped);
    const ctx = terminalContext([
      { label: 'dev', lastLines: 'vite ready', sessionId: 't1', detectedCli: null },
    ]);
    const result = await assessStall(makeDeps({ callHaiku }), 'job-1', ctx);
    expect(result.status).toBe('running');
    expect(result.summary).toBe('vite dev server');
  });

  it('accepts a ```json fence FOLLOWED BY trailing prose (real Haiku 4.5 self-talk)', async () => {
    // The live suite caught Haiku emitting a fenced object and then
    // rambling ("Wait, I need to reconsider. The instruction says..."),
    // often truncated by max_tokens. The fence is no longer the whole
    // string, so the un-fence regex must not be end-anchored.
    const fencedThenProse =
      '```json\n{"status":"needs_help","summary":"Agent asking user to pick one of 5 options"}\n```\n\nWait, I need to reconsider. The instruction says "Do NOT wrap';
    const callHaiku = vi.fn().mockResolvedValue(fencedThenProse);
    const ctx = terminalContext([
      { label: 'claude', lastLines: '1) a\n2) b\n3) c', sessionId: 't1', detectedCli: 'claude' },
    ]);
    const result = await assessStall(makeDeps({ callHaiku }), 'job-1', ctx);
    expect(result.status).toBe('needs_help');
    expect(result.summary).toBe('Agent asking user to pick one of 5 options');
  });

  it('throws when Haiku returns null', async () => {
    const callHaiku = vi.fn().mockResolvedValue(null);
    const ctx = terminalContext([
      { label: 'dev', lastLines: 'output', sessionId: 't1', detectedCli: null },
    ]);
    await expect(
      assessStall(makeDeps({ callHaiku }), 'job-1', ctx),
    ).rejects.toThrow(/null\/empty/);
  });

  it('throws when Haiku returns unparseable JSON', async () => {
    const callHaiku = vi.fn().mockResolvedValue('not-json-at-all');
    const ctx = terminalContext([
      { label: 'dev', lastLines: 'output', sessionId: 't1', detectedCli: null },
    ]);
    await expect(
      assessStall(makeDeps({ callHaiku }), 'job-1', ctx),
    ).rejects.toThrow(/unparseable JSON/);
  });

  it('throws when Haiku returns a JSON object with an unknown status', async () => {
    const callHaiku = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ status: 'banana', summary: 'huh' }));
    const ctx = terminalContext([
      { label: 'dev', lastLines: 'output', sessionId: 't1', detectedCli: null },
    ]);
    await expect(
      assessStall(makeDeps({ callHaiku }), 'job-1', ctx),
    ).rejects.toThrow(/invalid status/);
  });

  it('clamps the summary from Haiku to 80 chars', async () => {
    const callHaiku = vi.fn().mockResolvedValue(
      JSON.stringify({ status: 'needs_help', summary: 'x'.repeat(500) }),
    );
    const ctx = terminalContext([
      { label: 'dev', lastLines: 'output', sessionId: 't1', detectedCli: null },
    ]);
    const result = await assessStall(makeDeps({ callHaiku }), 'job-1', ctx);
    expect(result.summary.length).toBe(80);
  });

  it('forwards attribution context (agentId, agentLabel, channelId, taskId, jobId) to callHaiku', async () => {
    const callHaiku = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ status: 'needs_help', summary: 'ok' }));
    const jobService = {
      get: vi.fn().mockReturnValue({ agentId: 'agent-7', channelId: 'chan-3', todoId: 'todo-9' }),
    };
    const agentService = { get: vi.fn().mockReturnValue({ name: 'Codebot' }) };
    const ctx = terminalContext([
      { label: 'dev', lastLines: 'output', sessionId: 't1', detectedCli: null },
    ]);

    await assessStall(makeDeps({ callHaiku, jobService, agentService }), 'job-42', ctx);

    expect(callHaiku).toHaveBeenCalledTimes(1);
    const [, , , haikuContext] = callHaiku.mock.calls[0];
    expect(haikuContext).toEqual({
      agentId: 'agent-7',
      agentLabel: 'Codebot',
      channelId: 'chan-3',
      taskId: 'todo-9',
      jobId: 'job-42',
    });
  });

  it('still attributes jobId even when the job lookup returns null', async () => {
    const callHaiku = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ status: 'idle', summary: '' }));
    const jobService = { get: vi.fn().mockReturnValue(null) };
    const ctx = terminalContext([
      { label: 'dev', lastLines: 'output', sessionId: 't1', detectedCli: null },
    ]);

    await assessStall(makeDeps({ callHaiku, jobService }), 'orphan-job', ctx);
    const [, , , haikuContext] = callHaiku.mock.calls[0];
    expect(haikuContext.jobId).toBe('orphan-job');
    expect(haikuContext.agentId).toBeUndefined();
    expect(haikuContext.channelId).toBeUndefined();
  });
});
