import { describe, it, expect } from 'vitest';
import {
  transcriptSettings,
  transcriptInFlight,
  parseTranscriptLines,
  summarizeTranscript,
  transcriptToEvents,
  recordToEvent,
  transcriptCwd,
  stripThinkingSignatures,
  truncateReplayedContent,
  isHumanPrompt,
  promptToTitle,
  userText,
  type ClaudeStreamEvent,
  type TranscriptRecord,
  isCliInjectedUserEvent,
  conversationTurns,
  refusedForSignIn,
  refusedForUsageLimit,
  USAGE_LIMIT_CONTINUATION,
} from './transcriptRecords.js';
import { projectSlug, transcriptPath, isValidSessionId, sessionIdFromFilename } from './transcriptPaths.js';

const CWD = '/app/data/home/projects/demo';

function userRecord(text: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'user',
    cwd: CWD,
    gitBranch: 'main',
    timestamp: '2026-09-01T12:00:00.000Z',
    uuid: 'u1',
    message: { role: 'user', content: text },
    ...extra,
  };
}

function assistantRecord(content: unknown[], extra: Record<string, unknown> = {}) {
  return {
    type: 'assistant',
    cwd: CWD,
    timestamp: '2026-09-01T12:00:01.000Z',
    uuid: 'a1',
    message: { role: 'assistant', id: 'msg_1', model: 'claude-opus-5', content },
    ...extra,
  };
}

describe('transcriptPaths', () => {
  it('slugs a cwd the way the CLI does — every non-alphanumeric becomes a dash', () => {
    // Verified against claude 2.1.252: `/app/.../slug.probe_dir 1` →
    // `-app----slug-probe-dir-1`.
    expect(projectSlug('/home/user/projects/app')).toBe('-home-user-projects-app');
    expect(projectSlug('/tmp/slug.probe_dir 1')).toBe('-tmp-slug-probe-dir-1');
  });

  it('builds the transcript path under the fake home', () => {
    expect(transcriptPath(CWD, '11111111-2222-3333-4444-555555555555', '/home/me')).toBe(
      '/home/me/.claude/projects/-app-data-home-projects-demo/11111111-2222-3333-4444-555555555555.jsonl',
    );
  });

  it('accepts only UUID session ids, so nothing can escape the transcript directory', () => {
    expect(isValidSessionId('11111111-2222-3333-4444-555555555555')).toBe(true);
    expect(isValidSessionId('../../etc/passwd')).toBe(false);
    expect(isValidSessionId('')).toBe(false);
    expect(sessionIdFromFilename('11111111-2222-3333-4444-555555555555.jsonl')).toBe(
      '11111111-2222-3333-4444-555555555555',
    );
    expect(sessionIdFromFilename('11111111-2222-3333-4444-555555555555.jsonl.bak-nul-fix')).toBeNull();
    expect(sessionIdFromFilename('notes.jsonl')).toBeNull();
  });
});

describe('parseTranscriptLines', () => {
  it('skips blank and malformed lines instead of throwing', () => {
    const text = '{"type":"user"}\n\n{ broken\n{"type":"assistant"}\n"a string"\n';
    expect(parseTranscriptLines(text).map((r) => r.type)).toEqual(['user', 'assistant']);
  });
});

describe('recordToEvent', () => {
  it('passes a user message straight through as a stream-json user event', () => {
    expect(recordToEvent(userRecord('hello'))).toEqual({
      type: 'user',
      message: { role: 'user', content: 'hello' },
      uuid: 'u1',
      timestamp: '2026-09-01T12:00:00.000Z',
    });
  });

  it('recognises the CLI\'s injected context under both of its names', () => {
    // A loaded skill's body arrives on the live stream as `isSynthetic` and is
    // filed in the transcript as `isMeta` — the same content, and in neither
    // form something the person said.
    expect(isCliInjectedUserEvent({ type: 'user', isSynthetic: true, message: { role: 'user', content: [{ type: 'text', text: '# Skill' }] } })).toBe(true);
    expect(isCliInjectedUserEvent({ type: 'user', isMeta: true, message: { role: 'user', content: 'ctx' } })).toBe(true);
    // The echo of what the person typed, and a tool result, are not.
    expect(isCliInjectedUserEvent({ type: 'user', isReplay: true, message: { role: 'user', content: 'hi' } })).toBe(false);
    expect(isCliInjectedUserEvent({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Launching skill: x' }] } })).toBe(false);
    // Nor is the interrupt marker, which carries neither flag (verified on 2.1.267).
    expect(isCliInjectedUserEvent({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } })).toBe(false);
    expect(isCliInjectedUserEvent({ type: 'assistant', isSynthetic: true })).toBe(false);
  });

  it('keeps tool_result traffic (it is what attaches results to tool cards)', () => {
    const record = userRecord('', {
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'HELLO' }] },
    });
    expect(recordToEvent(record)?.type).toBe('user');
  });

  it('drops sub-agent sidechains, injected meta content, and CLI bookkeeping', () => {
    expect(recordToEvent(userRecord('x', { isSidechain: true }))).toBeNull();
    expect(recordToEvent(userRecord('x', { isMeta: true }))).toBeNull();
    expect(recordToEvent(userRecord('x', { isSynthetic: true }))).toBeNull();
    expect(recordToEvent({ type: 'queue-operation', operation: 'enqueue' })).toBeNull();
    expect(recordToEvent({ type: 'attachment', attachment: { type: 'hook_success' } })).toBeNull();
    expect(recordToEvent({ type: 'system', subtype: 'stop_hook_summary' })).toBeNull();
    expect(recordToEvent({ type: 'file-history-snapshot' })).toBeNull();
  });

  it('strips the multi-kilobyte thinking signature but keeps the thought', () => {
    const event = recordToEvent(
      assistantRecord([{ type: 'thinking', thinking: 'hmm', signature: 'x'.repeat(4000) }]),
    );
    expect(event?.message).toEqual({
      role: 'assistant',
      id: 'msg_1',
      model: 'claude-opus-5',
      content: [{ type: 'thinking', thinking: 'hmm' }],
    });
  });
});

describe('stripThinkingSignatures', () => {
  it('returns the same object when there is nothing to strip', () => {
    const event = { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } };
    expect(stripThinkingSignatures(event)).toBe(event);
  });
});

describe('transcriptToEvents', () => {
  it('replays the conversation in order', () => {
    const { events, trimmed } = transcriptToEvents([
      userRecord('first'),
      assistantRecord([{ type: 'text', text: 'reply' }]),
      userRecord('second'),
    ]);
    expect(events.map((e) => e.type)).toEqual(['user', 'assistant', 'user']);
    expect(trimmed).toBe(false);
  });

  it('keeps the RECENT end of an over-budget conversation and flags the trim', () => {
    const records = Array.from({ length: 50 }, (_, i) => userRecord(`message ${i} ${'x'.repeat(200)}`));
    const { events, trimmed } = transcriptToEvents(records, { maxBytes: 2000 });
    expect(trimmed).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThan(50);
    // The newest record must survive; the oldest must be the one dropped.
    expect(userText(events[events.length - 1] as never)).toContain('message 49');
    expect(userText(events[0] as never)).not.toContain('message 0');
  });

  it('always keeps at least one event, even when a single record blows the budget', () => {
    const { events, trimmed } = transcriptToEvents([userRecord('x'.repeat(5000))], { maxBytes: 10 });
    expect(events).toHaveLength(1);
    expect(trimmed).toBe(false);
  });

  it('returns nothing for a transcript that is only bookkeeping', () => {
    expect(transcriptToEvents([{ type: 'mode', mode: 'normal' }, { type: 'atis-latch' }])).toEqual({
      events: [],
      trimmed: false,
      inFlight: false,
    });
  });
});

describe('summarizeTranscript', () => {
  const base = { sessionId: 'sid', sizeBytes: 1234, updatedAt: 1_700_000_000_000 };

  it('titles a session from the first thing the user typed', () => {
    const summary = summarizeTranscript({
      ...base,
      headRecords: [userRecord('Fix the login redirect loop')],
      tailRecords: [],
    });
    expect(summary.title).toBe('Fix the login redirect loop');
    expect(summary.cwd).toBe(CWD);
    expect(summary.gitBranch).toBe('main');
    expect(summary.createdAt).toBe(Date.parse('2026-09-01T12:00:00.000Z'));
    expect(summary.sizeBytes).toBe(1234);
    expect(summary.updatedAt).toBe(1_700_000_000_000);
  });

  it("prefers the CLI's own custom title when the session has one", () => {
    const summary = summarizeTranscript({
      ...base,
      headRecords: [{ type: 'custom-title', customTitle: 'Ship the deploy tab' }, userRecord('whatever')],
      tailRecords: [],
    });
    expect(summary.title).toBe('Ship the deploy tab');
  });

  it('collapses a long multi-line prompt into one line', () => {
    const summary = summarizeTranscript({
      ...base,
      headRecords: [userRecord(`line one\n\nline two ${'y'.repeat(200)}`)],
      tailRecords: [],
    });
    expect(summary.title).not.toContain('\n');
    expect(summary.title.endsWith('…')).toBe(true);
    expect(summary.title.length).toBeLessThanOrEqual(80);
  });

  it('ignores sidechain and meta records when picking a title', () => {
    const summary = summarizeTranscript({
      ...base,
      headRecords: [
        userRecord('sub-agent noise', { isSidechain: true }),
        userRecord('injected context', { isMeta: true }),
        userRecord('the real question'),
      ],
      tailRecords: [],
    });
    expect(summary.title).toBe('the real question');
  });

  it('reports the newest prompt from the tail, not the first one', () => {
    const summary = summarizeTranscript({
      ...base,
      headRecords: [userRecord('opening question')],
      tailRecords: [{ type: 'last-prompt', lastPrompt: 'stale pointer' }, userRecord('latest question')],
    });
    expect(summary.title).toBe('opening question');
    expect(summary.lastPrompt).toBe('latest question');
  });

  it('falls back to a placeholder for a transcript with no prompt at all', () => {
    const summary = summarizeTranscript({ ...base, headRecords: [{ type: 'mode' }], tailRecords: [] });
    expect(summary.title).toBe('Untitled session');
    expect(summary.lastPrompt).toBeNull();
    expect(summary.createdAt).toBeNull();
  });

  it('reports the model the assistant last answered with', () => {
    const summary = summarizeTranscript({
      ...base,
      headRecords: [userRecord('hi')],
      tailRecords: [assistantRecord([{ type: 'text', text: 'yo' }])],
    });
    expect(summary.model).toBe('claude-opus-5');
  });
});

describe('transcriptCwd', () => {
  it('reports the working directory the transcript itself claims', () => {
    expect(transcriptCwd([{ type: 'mode' }, userRecord('hi')])).toBe(CWD);
    expect(transcriptCwd([{ type: 'mode' }])).toBeNull();
  });
});

describe('helpers', () => {
  it('isHumanPrompt only accepts a non-empty typed user message', () => {
    expect(isHumanPrompt(userRecord('hi'))).toBe(true);
    expect(isHumanPrompt(userRecord('   '))).toBe(false);
    expect(
      isHumanPrompt(userRecord('', { message: { role: 'user', content: [{ type: 'tool_result' }] } })),
    ).toBe(false);
    expect(isHumanPrompt(assistantRecord([]))).toBe(false);
  });

  it('promptToTitle collapses whitespace and truncates with an ellipsis', () => {
    expect(promptToTitle('  a   b \n c ')).toBe('a b c');
    expect(promptToTitle('abcdefghij', 5)).toBe('abcd…');
  });
});

describe('truncateReplayedContent', () => {
  // The byte budget keeps at least one event whatever its size, so an uncapped
  // tool result — a big file read, a long test run — would put megabytes on the
  // wire to a phone for a single turn.
  const HUGE = 'x'.repeat(100_000);

  it('keeps the END of a huge tool result and says it elided the rest', () => {
    const event = recordToEvent(
      userRecord('', {
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: HUGE + 'THE-TAIL' }] },
      }),
    )!;
    const block = (event.message as { content: Array<{ content: string }> }).content[0];
    expect(block.content.length).toBeLessThan(HUGE.length);
    expect(block.content.endsWith('THE-TAIL')).toBe(true);
    expect(block.content).toContain('truncated');
  });

  it('truncates array-shaped tool result text too', () => {
    const event = truncateReplayedContent({
      type: 'user',
      message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: HUGE }] }] },
    });
    const inner = (event.message as { content: Array<{ content: Array<{ text: string }> }> }).content[0].content[0];
    expect(inner.text.length).toBeLessThan(HUGE.length);
  });

  it('truncates long assistant text and thinking', () => {
    const event = truncateReplayedContent({
      type: 'assistant',
      message: { content: [{ type: 'text', text: HUGE }, { type: 'thinking', thinking: HUGE }] },
    });
    const blocks = (event.message as { content: Array<Record<string, string>> }).content;
    expect(blocks[0].text.length).toBeLessThan(HUGE.length);
    expect(blocks[1].thinking.length).toBeLessThan(HUGE.length);
  });

  it('truncates a long string-shaped user message', () => {
    const event = truncateReplayedContent({ type: 'user', message: { role: 'user', content: HUGE } });
    expect((event.message as { content: string }).content.length).toBeLessThan(HUGE.length);
  });

  it('leaves ordinary content — and its object identity — alone', () => {
    const event = { type: 'assistant', message: { content: [{ type: 'text', text: 'short' }] } };
    expect(truncateReplayedContent(event)).toBe(event);
  });

  it('never breaks the tool_use/tool_result pairing a card depends on', () => {
    const event = truncateReplayedContent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: HUGE, is_error: true }] },
    });
    const block = (event.message as { content: Array<Record<string, unknown>> }).content[0];
    expect(block.tool_use_id).toBe('tu-1');
    expect(block.is_error).toBe(true);
  });
});

describe('transcriptInFlight', () => {
  const user = (text: string) => ({ type: 'user', message: { role: 'user', content: text } });
  const assistant = (stop_reason: string | null) => ({
    type: 'assistant',
    message: { role: 'assistant', stop_reason, content: [{ type: 'text', text: 'x' }] },
  });

  it('is false for an empty conversation', () => {
    expect(transcriptInFlight([])).toBe(false);
  });

  it('is true right after a prompt — Claude has not answered yet', () => {
    expect(transcriptInFlight([user('hi')])).toBe(true);
  });

  it('is false once the assistant ended its turn', () => {
    expect(transcriptInFlight([user('hi'), assistant('end_turn')])).toBe(false);
  });

  it('is true while the assistant is mid-turn using tools', () => {
    expect(transcriptInFlight([user('hi'), assistant('tool_use')])).toBe(true);
    // A tool result flowing back is a user record; the turn is still open.
    expect(
      transcriptInFlight([
        user('hi'),
        assistant('tool_use'),
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      ]),
    ).toBe(true);
  });

  it('treats a missing stop_reason as still streaming', () => {
    expect(transcriptInFlight([user('hi'), assistant(null)])).toBe(true);
  });
});

describe('transcriptSettings', () => {
  it('reports the latest assistant model and the latest permission-mode record', () => {
    const records = [
      { type: 'permission-mode', permissionMode: 'bypassPermissions' },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-4-8', content: [] } },
      { type: 'permission-mode', permissionMode: 'auto' },
      { type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-5', content: [] } },
      { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [] } },
    ];
    expect(transcriptSettings(records)).toEqual({ model: 'claude-sonnet-5', permissionMode: 'auto', permissionModeAt: null });
    expect(transcriptSettings([])).toEqual({ model: null, permissionMode: null, permissionModeAt: null });
  });

  it('reads the mode stamped on user turns — a stream-json run writes no permission-mode record', () => {
    // The shape a chat-driven job coder leaves (claude 2.1.280): launched with
    // --dangerously-skip-permissions, no permission-mode record until a live
    // set_permission_mode, every user turn stamped with the mode in effect.
    const turn = (permissionMode: string) => ({ type: 'user', permissionMode, message: { role: 'user', content: 'go' } });
    expect(transcriptSettings([turn('bypassPermissions'), turn('bypassPermissions')]).permissionMode).toBe('bypassPermissions');
    // Whichever says it last is the conversation's current mode.
    expect(transcriptSettings([turn('auto'), { type: 'permission-mode', permissionMode: 'bypassPermissions' }]).permissionMode).toBe('bypassPermissions');
    expect(transcriptSettings([{ type: 'permission-mode', permissionMode: 'plan' }, turn('acceptEdits')]).permissionMode).toBe('acceptEdits');
    // A user record without a stamp (a tool result, an older CLI) says nothing.
    expect(transcriptSettings([turn('bypassPermissions'), { type: 'user', message: { role: 'user', content: [] } }]).permissionMode).toBe('bypassPermissions');
  });

  it('dates the mode: a prompt by its own timestamp, a permission-mode record by the last one before it', () => {
    const at = (iso: string) => Date.parse(iso);
    const prompt = { type: 'user', permissionMode: 'bypassPermissions', timestamp: '2026-09-23T11:10:00.000Z', message: { role: 'user', content: 'go' } };
    expect(transcriptSettings([prompt]).permissionModeAt).toBe(at('2026-09-23T11:10:00.000Z'));
    const reply = { type: 'assistant', timestamp: '2026-09-23T11:10:05.000Z', message: { role: 'assistant', model: 'claude-opus-5', content: [] } };
    // A permission-mode record carries no timestamp; it cannot predate what precedes it.
    expect(transcriptSettings([prompt, reply, { type: 'permission-mode', permissionMode: 'plan' }])).toMatchObject({
      permissionMode: 'plan',
      permissionModeAt: at('2026-09-23T11:10:05.000Z'),
    });
    // Records without a mode move the clock but not the answer.
    expect(transcriptSettings([prompt, reply]).permissionModeAt).toBe(at('2026-09-23T11:10:00.000Z'));
  });
});

describe('images in replayed history', () => {
  const image = (chars: number) => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(chars) },
  });
  const userTurn = (uuid: string, chars: number, text = 'look at this') => ({
    type: 'user',
    uuid,
    timestamp: '2026-09-08T00:00:00.000Z',
    message: { role: 'user', content: [{ type: 'text', text }, image(chars)] },
  });
  const firstImage = (event: ClaudeStreamEvent) =>
    ((event.message as { content: Record<string, unknown>[] }).content.find((b) => b.type === 'image') ?? {}) as Record<string, unknown>;

  it('never truncates an image payload — a base64 tail is garbage, not a smaller image', () => {
    // 32 KB is the text cap; this is far over it and must come through whole.
    const event = { type: 'user', message: { role: 'user', content: [image(200_000)] } };
    const out = truncateReplayedContent(event);
    expect((firstImage(out).source as { data: string }).data).toHaveLength(200_000);
  });

  it('elides an image too large to be worth replaying, keeping the fact of it', () => {
    const out = recordToEvent(userTurn('u1', 4_000_000) as TranscriptRecord)!;
    const block = firstImage(out);
    expect(block.source).toBeUndefined();
    expect(block.runhqElided).toEqual({ mediaType: 'image/png', bytes: 3_000_000 });
    // The words the person typed are untouched.
    expect((out.message as { content: { text?: string }[] }).content[0].text).toBe('look at this');
  });

  it('drops the bytes of an image a tool returned — the activity line never shows it', () => {
    const out = recordToEvent({
      type: 'user',
      uuid: 'u2',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: [image(300_000)] }],
      },
    } as TranscriptRecord)!;
    const inner = (out.message as { content: { content: Record<string, unknown>[] }[] }).content[0].content[0];
    expect(inner.source).toBeUndefined();
    expect(inner.runhqElided).toBeTruthy();
  });

  it('keeps the newest pictures and elides older ones once the image budget is spent', () => {
    const records = [userTurn('a', 300_000), userTurn('b', 300_000), userTurn('c', 300_000)] as TranscriptRecord[];
    const { events, trimmed } = transcriptToEvents(records, { maxImageChars: 400_000 });
    expect(events).toHaveLength(3);
    // Newest first gets the budget; the oldest lose their bytes, not their turn.
    expect(firstImage(events[2]).source).toBeTruthy();
    expect(firstImage(events[1]).runhqElided).toBeTruthy();
    expect(firstImage(events[0]).runhqElided).toBeTruthy();
    expect(trimmed).toBe(false);
  });

  it('does not let a picture evict the conversation from the text budget', () => {
    const records = [
      { type: 'user', uuid: 'old', message: { role: 'user', content: [{ type: 'text', text: 'the first thing I asked' }] } },
      userTurn('new', 300_000),
    ] as TranscriptRecord[];
    const { events } = transcriptToEvents(records, { maxBytes: 2_000 });
    expect(events).toHaveLength(2);
    expect((events[0].message as { content: { text?: string }[] }).content[0].text).toBe('the first thing I asked');
  });
});

describe('conversationTurns', () => {
  // The turns as a reader would list them — what the job monitor hands the
  // stall assessment in place of a terminal screen.
  const events: ClaudeStreamEvent[] = [
    { type: 'runhq:session', claudeSessionId: 's1', cwd: '/w', resumed: false },
    { type: 'runhq:queued', uuid: 'q1', message: { role: 'user', content: [{ type: 'text', text: 'Fix the login redirect loop' }] } },
    { type: 'user', uuid: 'q1', isReplay: true, message: { role: 'user', content: 'Fix the login redirect loop' } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'thinking', thinking: 'hmm' }] } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Looking at the redirect.' }] } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'auth.ts' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'export function redirect() {}' }] } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Fix' } } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Fixed. ' }, { type: 'text', text: 'Want me to open a PR?' }] } },
    { type: 'result', subtype: 'success' },
  ];

  it('lists what was said, in order, without tool traffic, thinking, or partial deltas', () => {
    expect(conversationTurns(events, 10)).toEqual([
      { role: 'user', content: 'Fix the login redirect loop' },
      { role: 'assistant', content: 'Looking at the redirect.' },
      { role: 'assistant', content: 'Fixed. Want me to open a PR?' },
    ]);
  });

  it('folds one reply split across events (one message id) into one turn', () => {
    const split: ClaudeStreamEvent[] = [
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'First, ' }] } },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'then.' }] } },
    ];
    expect(conversationTurns(split, 10)).toEqual([{ role: 'assistant', content: 'First, then.' }]);
  });

  it('keeps the tail when asked for fewer turns than there are', () => {
    expect(conversationTurns(events, 1)).toEqual([{ role: 'assistant', content: 'Fixed. Want me to open a PR?' }]);
  });

  it('describes a picture rather than dropping the turn', () => {
    const withImage: ClaudeStreamEvent[] = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] } },
    ];
    expect(conversationTurns(withImage, 10)).toEqual([{ role: 'user', content: '[image]' }]);
  });
});

describe('refusedForSignIn', () => {
  // As claude 2.1.299 files a refused turn: the prompt, bookkeeping, then the
  // tagged synthetic failure (same record for never-signed-in, an expired
  // login and a 401 whose refresh failed).
  const prompt = (text: string, uuid = text): TranscriptRecord => ({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } });
  const refusal = (text = 'Failed to authenticate: OAuth session expired and could not be refreshed'): TranscriptRecord => ({
    type: 'assistant',
    error: 'authentication_failed',
    isApiErrorMessage: true,
    message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] },
  });
  const answer = (text: string): TranscriptRecord => ({ type: 'assistant', message: { id: `m-${text}`, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text }] } });
  const bookkeeping: TranscriptRecord[] = [
    { type: 'attachment', attachment: { type: 'date' } },
    { type: 'user', isMeta: true, message: { role: 'user', content: 'injected skill body' } },
  ];

  it('is the prompt the conversation ends refusing, read from the raw record', () => {
    const long = 'x'.repeat(50_000);
    expect(refusedForSignIn([prompt('earlier'), answer('done'), prompt(long), ...bookkeeping, refusal(), { type: 'last-prompt' }])).toEqual([
      [{ type: 'text', text: long }],
    ]);
  });

  it('is every refused turn at the end, oldest first, each once', () => {
    const records = [answer('hello'), prompt('one'), refusal(), prompt('two'), refusal(), prompt('one', 'resent'), refusal(), prompt('two', 'resent-2'), refusal()];
    expect(refusedForSignIn(records)).toEqual([[{ type: 'text', text: 'one' }], [{ type: 'text', text: 'two' }]]);
  });

  it('reads a turn the API refused with a 401 — filed with the same tagged failure', () => {
    // Captured from claude 2.1.299 with an invalid CLAUDE_CODE_OAUTH_TOKEN
    // (live: the tagged message, then a result with api_error_status 401 —
    // the result is never filed). Pinned against the binary in
    // claudeCliContract.live.test.ts.
    const filed401: TranscriptRecord = {
      type: 'assistant',
      error: 'authentication_failed',
      isApiErrorMessage: true,
      message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' }] },
    };
    expect(refusedForSignIn([prompt('second task'), filed401])).toEqual([[{ type: 'text', text: 'second task' }]]);
  });

  it('recognises an older CLI\'s untagged "Not logged in"', () => {
    const untagged: TranscriptRecord = { type: 'assistant', message: { id: 's', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } };
    expect(refusedForSignIn([{ type: 'user', message: { role: 'user', content: 'plain string prompt' } }, untagged])).toEqual(['plain string prompt']);
  });

  it('keeps a picture the prompt carried', () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } };
    expect(refusedForSignIn([{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'look' }, image] } }, refusal()])).toEqual([
      [{ type: 'text', text: 'look' }, image],
    ]);
  });

  it('is nothing once a later turn was answered, or when the conversation ends on another failure', () => {
    expect(refusedForSignIn([prompt('one'), refusal(), prompt('continue'), answer('on it')])).toEqual([]);
    const overloaded: TranscriptRecord = { type: 'assistant', error: 'rate_limit', message: { id: 's', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Overloaded' }] } };
    expect(refusedForSignIn([prompt('one'), overloaded])).toEqual([]);
    expect(refusedForSignIn([])).toEqual([]);
  });

  it('is nothing when the refusal ended a turn already under way: its prompt was answered in part', () => {
    const toolUse: TranscriptRecord = { type: 'assistant', message: { id: 'm', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } };
    const toolResult: TranscriptRecord = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } };
    expect(refusedForSignIn([prompt('build it'), toolUse, toolResult, refusal()])).toEqual([]);
  });

  it('ignores a sub-agent\'s refusal', () => {
    expect(refusedForSignIn([prompt('one'), answer('done'), { ...prompt('sub'), isSidechain: true }, { ...refusal(), isSidechain: true }])).toEqual([]);
  });
});

describe('recordToEvent — the CLI\'s failure tag', () => {
  it('carries an assistant record\'s `error` so a replayed sign-in refusal is recognisable', () => {
    const event = recordToEvent({
      type: 'assistant',
      error: 'authentication_failed',
      message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Failed to authenticate' }] },
    });
    expect(event?.error).toBe('authentication_failed');
  });
});

describe('refusedForUsageLimit', () => {
  // As the CLI files a turn refused for a plan limit (seen on file: a job's
  // kickoff refused at the session limit): the prompt, then the tagged
  // synthetic refusal naming the limit.
  const prompt = (text: string): TranscriptRecord => ({ type: 'user', uuid: text, message: { role: 'user', content: [{ type: 'text', text }] } });
  const limitRefusal: TranscriptRecord = {
    type: 'assistant',
    error: 'rate_limit',
    isApiErrorMessage: true,
    apiError: 'usage_limit_reached',
    apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1792057800, rateLimitType: 'five_hour' } },
    message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 9:50am (UTC)" }] },
  };
  const signInRefusal: TranscriptRecord = {
    type: 'assistant',
    error: 'authentication_failed',
    message: { id: 'syn2', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Failed to authenticate' }] },
  };

  it('is the prompt the conversation ends refusing for a limit', () => {
    expect(refusedForUsageLimit([prompt('# Task: allow deploying'), { type: 'last-prompt' }, limitRefusal])).toEqual([[{ type: 'text', text: '# Task: allow deploying' }]]);
  });

  // Both as filed on 10-26: ticket-e0000003 (a task notification the CLI took
  // up by itself) and ticket-e0000009 (partway through: a tool result, then
  // the limit; then a notification, refused too).
  const notification: TranscriptRecord = {
    type: 'user',
    origin: { kind: 'task-notification', producer: 'session-task' },
    message: { role: 'user', content: '<task-notification>\n<task-id>ab47</task-id>\n</task-notification>' },
  };
  const toolUse: TranscriptRecord = { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] } };
  const toolResult: TranscriptRecord = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '0' }] } };

  it('carries on a turn the CLI started by itself, rather than sending its notification as ours', () => {
    expect(refusedForUsageLimit([prompt('# Task'), toolUse, toolResult, notification, limitRefusal])).toEqual([USAGE_LIMIT_CONTINUATION]);
  });

  it('carries on a turn refused partway through — once, however often it was refused', () => {
    expect(refusedForUsageLimit([prompt('# Task'), toolUse, toolResult, limitRefusal, notification, limitRefusal])).toEqual([USAGE_LIMIT_CONTINUATION]);
  });

  it('and only that: a sign-in refusal is the other reader\'s', () => {
    expect(refusedForUsageLimit([prompt('a'), signInRefusal])).toEqual([]);
    expect(refusedForSignIn([prompt('a'), limitRefusal])).toEqual([]);
  });

  it('keeps the limit on the replayed refusal, in the live stream\'s spelling', () => {
    expect(recordToEvent(limitRefusal)).toMatchObject({
      type: 'assistant',
      error: 'rate_limit',
      api_error: 'usage_limit_reached',
      api_error_params: { rate_limit_info: { resetsAt: 1792057800, rateLimitType: 'five_hour' } },
    });
  });
});
