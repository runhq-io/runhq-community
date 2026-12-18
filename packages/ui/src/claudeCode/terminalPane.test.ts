import { describe, it, expect } from 'vitest';
import {
  autoOpenDecision,
  chatComposerFor,
  chatOfferBlocker,
  chatOfferFor,
  conversationHome,
  defaultConversationFor,
  mirrorFooterFor,
  terminalPillFor,
  type TerminalPaneState,
} from './terminalPane';

const SID = '0e000016-0000-4000-8000-000000000000';
const THREAD = '0e000005-0000-7000-8000-000000000000';
const idle: TerminalPaneState = { isRunning: false, currentCommand: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false };
const claudeIdle: TerminalPaneState = { ...idle, isRunning: true, currentCommand: 'claude', claude: { claudeSessionId: SID, name: 'task:x', activity: 'idle' } };
// A `codex` TUI runs under its npm launcher, so the foreground reads `node`.
const codexRunning: TerminalPaneState = { ...idle, isRunning: true, currentCommand: 'node', codex: { threadId: THREAD } };
const claudeWorking: TerminalPaneState = { ...claudeIdle, claude: { ...claudeIdle.claude!, activity: 'working' } };

describe('chatOfferFor', () => {
  it('offers to watch the conversation a running claude is on', () => {
    expect(chatOfferFor(claudeIdle, 'claude')).toEqual({ kind: 'watch', claudeSessionId: SID });
  });
  it('offers to start a chat at an idle prompt', () => {
    expect(chatOfferFor(idle, 'claude')).toEqual({ kind: 'start' });
  });
  it('offers nothing while the shell runs something else', () => {
    expect(chatOfferFor({ ...idle, isRunning: true, currentCommand: 'vim' }, 'claude')).toBeNull();
    expect(chatOfferBlocker(null)).toMatch(/Free the shell/);
  });
  it('is honest about a claude it cannot identify', () => {
    const offer = chatOfferFor({ ...idle, isRunning: true, currentCommand: 'claude', claudeUnidentified: true }, 'claude');
    expect(offer).toEqual({ kind: 'unidentified', coder: 'claude' });
    expect(chatOfferBlocker(offer)).toMatch(/identify which conversation this claude/);
  });
  it('offers to watch the thread a running codex TUI is on — as for a claude', () => {
    // The reported bug: a Codex job's Formatted button was disabled while
    // its TUI ran ("Free the shell first"), where a Claude job's watched.
    const offer = chatOfferFor(codexRunning, 'codex');
    expect(offer).toEqual({ kind: 'watch', claudeSessionId: THREAD });
    expect(chatOfferBlocker(offer)).toBeNull();
  });
  it('offers a Codex coder its own chat at a free prompt, and is honest about a codex it cannot identify', () => {
    expect(chatOfferFor(idle, 'codex')).toEqual({ kind: 'start' });
    const offer = chatOfferFor({ ...idle, isRunning: true, currentCommand: 'node', codexUnidentified: true }, 'codex');
    expect(offer).toEqual({ kind: 'unidentified', coder: 'codex' });
    expect(chatOfferBlocker(offer)).toMatch(/identify which conversation this codex/);
    expect(chatOfferFor({ ...idle, isRunning: true, currentCommand: 'vim' }, 'codex')).toBeNull();
    expect(chatOfferBlocker({ kind: 'start' })).toBeNull();
  });
  it('reads each coder\'s own report: a claude is not watchable as a Codex job\'s thread', () => {
    expect(chatOfferFor(claudeIdle, 'codex')).toBeNull();
    expect(chatOfferFor(codexRunning, 'claude')).toBeNull();
  });
});

describe('terminalPillFor', () => {
  it('shows claude, and whether it is working', () => {
    expect(terminalPillFor(claudeIdle)).toEqual({ kind: 'coder', name: 'claude', working: false });
    expect(terminalPillFor(claudeWorking)).toEqual({ kind: 'coder', name: 'claude', working: true });
    // Not `node`: the launcher is not what is running.
    expect(terminalPillFor(codexRunning)).toEqual({ kind: 'coder', name: 'codex', working: false });
    expect(terminalPillFor({ ...idle, isRunning: true, currentCommand: 'node', codexUnidentified: true })).toEqual({ kind: 'coder', name: 'codex', working: false });
  });
  it('shows any other foreground process by name, and nothing at a prompt', () => {
    expect(terminalPillFor({ ...idle, isRunning: true, currentCommand: 'node' })).toEqual({ kind: 'process', name: 'node' });
    expect(terminalPillFor(idle)).toBeNull();
  });
  it('says the claude is in Chat when a chat-owned process runs outside an idle shell', () => {
    // The PTY alone shows nothing here — that is the empty terminal the
    // marker exists for. Liveness is not in the shared attachment, so the
    // pill does not claim the process is working.
    const process = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'process' as const };
    expect(terminalPillFor(idle, process)).toEqual({ kind: 'coder', name: 'claude', working: false, home: 'chat' });
    // A claude in the PTY is still reported from the PTY.
    expect(terminalPillFor(claudeWorking, process)).toEqual({ kind: 'coder', name: 'claude', working: true });
    const mirror = { ...process, kind: 'mirror' as const };
    expect(terminalPillFor(idle, mirror)).toBeNull();
  });
});

describe('chatComposerFor', () => {
  const mirror = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' as const };
  const process = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'process' as const };

  it('keeps a mirror read-only while the terminal drives the conversation, mid-turn or not', () => {
    // There is no process here to type into; the only way in is to take over.
    expect(chatComposerFor(claudeWorking, mirror)).toEqual({ delivery: 'terminal', terminalReleased: false });
    expect(chatComposerFor(claudeIdle, mirror)).toEqual({ delivery: 'terminal', terminalReleased: false });
  });

  it('notices when the terminal let the conversation go', () => {
    expect(chatComposerFor(idle, mirror)).toEqual({ delivery: 'terminal', terminalReleased: true });
  });

  it('offers nothing for a conversation that is not the one on screen', () => {
    // A take-over would stop THAT claude and attach to ITS conversation.
    const elsewhere = { ...claudeIdle, claude: { ...claudeIdle.claude!, claudeSessionId: 'bbbbbbbb-1111-2222-3333-444444444444' } };
    const moved = chatComposerFor(elsewhere, mirror);
    expect(moved.delivery).toBe('blocked');
    expect(moved.delivery === 'blocked' && moved.reason).toMatch(/another conversation/);
    expect(moved.delivery === 'blocked' && moved.cause).toBe('moved-on');
    const unknown = { ...idle, isRunning: true, currentCommand: 'claude', claudeUnidentified: true };
    const unidentified = chatComposerFor(unknown, mirror);
    expect(unidentified.delivery === 'blocked' && unidentified.reason).toMatch(/couldn't tell which conversation/);
    expect(unidentified.delivery === 'blocked' && unidentified.cause).toBe('unidentified');
  });

  it('gives a pane that owns its process the full composer', () => {
    expect(chatComposerFor(claudeWorking, process)).toEqual({ delivery: 'process' });
  });

  it('reads a Codex mirror against the terminal\'s codex, not its (absent) claude', () => {
    const codexMirror = { instanceId: 'codex-1', claudeSessionId: THREAD, kind: 'mirror' as const, coder: 'codex' as const };
    expect(chatComposerFor(codexRunning, codexMirror)).toEqual({ delivery: 'terminal', terminalReleased: false });
    expect(chatComposerFor(idle, codexMirror)).toEqual({ delivery: 'terminal', terminalReleased: true });
    const moved = chatComposerFor({ ...codexRunning, codex: { threadId: 'bbbbbbbb-1111-2222-3333-444444444444' } }, codexMirror);
    expect(moved.delivery === 'blocked' && moved.reason).toMatch(/another conversation/);
    const unknown = chatComposerFor({ ...idle, isRunning: true, currentCommand: 'node', codexUnidentified: true }, codexMirror);
    expect(unknown.delivery === 'blocked' && unknown.reason).toMatch(/^Codex is running/);
  });
});

describe('mirrorFooterFor', () => {
  it('offers to take over, and warns about a turn in flight only when the conversation says there is one', () => {
    const driving = { delivery: 'terminal' as const, terminalReleased: false };
    expect(mirrorFooterFor(driving, false)).toEqual({ terminalReleased: false, turnInFlight: false });
    expect(mirrorFooterFor(driving, true)).toEqual({ terminalReleased: false, turnInFlight: true });
  });

  it('has nothing to cancel once the terminal let go, whatever the transcript last said', () => {
    const released = { delivery: 'terminal' as const, terminalReleased: true };
    expect(mirrorFooterFor(released, true)).toEqual({ terminalReleased: true, turnInFlight: false });
  });

  it('draws no footer for a process, or where nothing can be offered', () => {
    expect(mirrorFooterFor({ delivery: 'process' }, true)).toBeNull();
    expect(mirrorFooterFor({ delivery: 'blocked', cause: 'moved-on', reason: 'x' }, true)).toBeNull();
  });
});

describe('conversationHome', () => {
  const process = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'process' as const };
  const mirror = { ...process, kind: 'mirror' as const };

  it('is chat for a chat-owned process, whatever the shell says — the shell is empty by construction', () => {
    expect(conversationHome(process, null)).toBe('chat');
    expect(conversationHome(process, idle)).toBe('chat');
    expect(conversationHome(process, claudeWorking)).toBe('chat');
  });
  it('is unknown until the terminal has reported', () => {
    expect(conversationHome(null, null)).toBe('unknown');
    expect(conversationHome(mirror, null)).toBe('unknown');
  });
  it('is terminal when a claude runs in the PTY, identified or not, or a mirror tails it', () => {
    expect(conversationHome(null, claudeIdle)).toBe('terminal');
    expect(conversationHome(null, { ...idle, isRunning: true, currentCommand: 'claude', claudeUnidentified: true })).toBe('terminal');
    expect(conversationHome(mirror, idle)).toBe('terminal');
    // …and a codex TUI likewise, though its foreground is `node`.
    expect(conversationHome(null, codexRunning)).toBe('terminal');
    expect(conversationHome(null, { ...idle, isRunning: true, currentCommand: 'node', codexUnidentified: true })).toBe('terminal');
  });
  it('is none when nothing runs anywhere', () => {
    expect(conversationHome(null, idle)).toBe('none');
    expect(conversationHome(null, { ...idle, isRunning: true, currentCommand: 'vim' })).toBe('none');
  });
});

describe('defaultConversationFor', () => {
  it("picks the job's own conversation when nobody holds it", () => {
    expect(defaultConversationFor([{ sessionId: 'a' }, { sessionId: 'b', isJobConversation: true }])).toBe('b');
  });
  it('picks nothing when the job conversation is held elsewhere, or there is none', () => {
    expect(defaultConversationFor([{ sessionId: 'b', isJobConversation: true, liveTerminalId: 'terminal-1' }])).toBeNull();
    expect(defaultConversationFor([{ sessionId: 'b', isJobConversation: true, liveInstanceId: 'claude-2' }])).toBeNull();
    expect(defaultConversationFor([{ sessionId: 'a' }])).toBeNull();
  });
});

describe('autoOpenDecision — what the pane can open once it has landed on Chat', () => {
  const base = { coder: 'claude' as const, attachment: null, pending: false, jobConversationFree: null };
  it('mirrors a running, identified coder', () => {
    expect(autoOpenDecision({ ...base, offer: { kind: 'watch', claudeSessionId: SID } })).toBe('watch');
  });
  it('resumes the job\'s own conversation at an idle prompt only when it exists and is free', () => {
    expect(autoOpenDecision({ ...base, offer: { kind: 'start' }, jobConversationFree: true })).toBe('resume-job');
    expect(autoOpenDecision({ ...base, offer: { kind: 'start' }, jobConversationFree: false })).toBeNull();
    expect(autoOpenDecision({ ...base, offer: { kind: 'start' }, jobConversationFree: null })).toBeNull();
  });
  it('stays on the terminal when the coder cannot be identified, the shell is busy, or the coder is Codex', () => {
    expect(autoOpenDecision({ ...base, offer: { kind: 'unidentified', coder: 'claude' } })).toBeNull();
    expect(autoOpenDecision({ ...base, offer: null })).toBeNull();
    // Codex: a running TUI is watched like a claude; a free shell opens the job's own thread.
    expect(autoOpenDecision({ ...base, coder: 'codex', offer: { kind: 'watch', claudeSessionId: THREAD } })).toBe('watch');
    expect(autoOpenDecision({ ...base, coder: 'codex', offer: { kind: 'start' }, jobConversationFree: null })).toBe('resume-job');
    expect(autoOpenDecision({ ...base, coder: 'codex', offer: { kind: 'unidentified', coder: 'codex' } })).toBeNull();
  });
  it('does nothing while attached or busy', () => {
    const watch = { kind: 'watch' as const, claudeSessionId: SID };
    expect(autoOpenDecision({ ...base, attachment: { instanceId: 'c', claudeSessionId: SID, kind: 'mirror' }, offer: watch })).toBeNull();
    expect(autoOpenDecision({ ...base, pending: true, offer: watch })).toBeNull();
  });
});
