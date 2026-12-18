import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CodexSessionStore, accountHome, defaultRolloutRoot, findCodexSession, readFirstUserMessage, promptKey, CODEX_SESSIONS_DIR } from './codexSession.js';

let tmp: string;
let home: string;
let rolloutRoot: string;

const SID_A = '0e000003-0000-7000-8000-000000000000';
const SID_B = '0e000001-0000-7000-8000-000000000000';
const SID_C = '0e000002-0000-7000-8000-000000000000';

/**
 * Write a rollout exactly as codex does: a `session_meta` first line, then codex's
 * own `<environment_context>` user message, then the REAL prompt it was launched
 * with. (Verified against a live rollout — see codexSession.ts.)
 */
function writeRollout(sessionId: string, cwd: string, startedAt: Date, prompt: string): string {
  const file = path.join(rolloutRoot, `rollout-${startedAt.toISOString().replace(/[:.]/g, '-')}-${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [
    { timestamp: startedAt.toISOString(), type: 'session_meta', payload: { session_id: sessionId, id: sessionId, timestamp: startedAt.toISOString(), cwd } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>…' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<environment_context>\n  <cwd>${cwd}</cwd>\n</environment_context>` }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
  ];
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  fs.utimesSync(file, startedAt, startedAt);
  return file;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-session-'));
  home = path.join(tmp, 'home');
  rolloutRoot = path.join(tmp, 'codex', 'sessions');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(rolloutRoot, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const at = (ms: number) => new CodexSessionStore({ homeDir: home, rolloutRoots: () => [rolloutRoot], now: () => ms });
const TASK_A_PROMPT = 'Fix the login redirect loop';
const TASK_B_PROMPT = 'Add a dark mode toggle';
/** The templates append their finish-up policy to the task text, so the user message is a superset. */
const asLaunched = (prompt: string) => `${prompt}\n\n---\nWhen you have finished, commit and push.`;

describe('CodexSessionStore', () => {
  it('resolves null for a task codex was never launched for', () => {
    writeRollout(SID_A, '/work/proj', new Date(1_000_000), asLaunched(TASK_A_PROMPT));
    expect(at(2_000_000).resolve('task_a', '/work/proj')).toBeNull();
  });

  it('learns the session from the rollout codex wrote for it, then pins it', () => {
    const store = at(1_000_000);
    store.noteLaunch('task_a', TASK_A_PROMPT);
    writeRollout(SID_A, '/work/proj', new Date(1_000_500), asLaunched(TASK_A_PROMPT));

    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
    const marker = JSON.parse(fs.readFileSync(path.join(home, CODEX_SESSIONS_DIR, 'task_a'), 'utf8'));
    expect(marker.sessionId).toBe(SID_A);
    // The prompt is stored as a length + hash, never as text — a ticket body (or a
    // customer's live-chat message) has no business sitting in a marker file.
    expect(JSON.stringify(marker)).not.toContain(TASK_A_PROMPT);
  });

  // ---------------------------------------------------------------------------
  // The shared-checkout race. A launch timestamp alone CANNOT fix this: the
  // session that steals the resume is a NEWER one belonging to another task, and
  // a "since" window only rejects older ones. The prompt is what tells them apart.
  // ---------------------------------------------------------------------------
  describe('two tasks in ONE shared checkout (no worktree)', () => {
    const CWD = '/work/shared-checkout';

    it('each task resumes its OWN conversation, even though B\'s session is newer', () => {
      const a = at(1_000);
      a.noteLaunch('task_a', TASK_A_PROMPT);
      const b = at(2_000);
      b.noteLaunch('task_b', TASK_B_PROMPT);

      // Both codexes boot and write into the same directory; B's lands later.
      writeRollout(SID_A, CWD, new Date(3_000), asLaunched(TASK_A_PROMPT));
      writeRollout(SID_B, CWD, new Date(4_000), asLaunched(TASK_B_PROMPT));

      expect(a.resolve('task_a', CWD)).toBe(SID_A); // NOT SID_B, the newest
      expect(b.resolve('task_b', CWD)).toBe(SID_B);
    });

    it('a task whose codex has not booted yet does not adopt the other task\'s session', () => {
      const a = at(1_000);
      a.noteLaunch('task_a', TASK_A_PROMPT);
      at(2_000).noteLaunch('task_b', TASK_B_PROMPT);
      // Only B's codex has written anything so far.
      writeRollout(SID_B, CWD, new Date(3_000), asLaunched(TASK_B_PROMPT));

      expect(a.resolve('task_a', CWD)).toBeNull(); // start fresh, do NOT take B's
    });

    it('never adopts a session that predates the launch', () => {
      writeRollout(SID_C, CWD, new Date(1_000), asLaunched(TASK_A_PROMPT)); // an earlier run's
      const store = at(5_000);
      store.noteLaunch('task_a', TASK_A_PROMPT);
      expect(store.resolve('task_a', CWD)).toBeNull();

      writeRollout(SID_A, CWD, new Date(6_000), asLaunched(TASK_A_PROMPT)); // this run's
      expect(store.resolve('task_a', CWD)).toBe(SID_A);
    });

    it('keeps the pinned session when another task later runs in the same checkout', () => {
      const a = at(1_000);
      a.noteLaunch('task_a', TASK_A_PROMPT);
      writeRollout(SID_A, CWD, new Date(2_000), asLaunched(TASK_A_PROMPT));
      expect(a.resolve('task_a', CWD)).toBe(SID_A);

      writeRollout(SID_B, CWD, new Date(9_000), asLaunched(TASK_B_PROMPT));
      expect(a.resolve('task_a', CWD)).toBe(SID_A);
    });
  });

  it('ignores sessions from a different directory', () => {
    const store = at(1_000);
    store.noteLaunch('task_a', TASK_A_PROMPT);
    writeRollout(SID_A, '/some/other/dir', new Date(2_000), asLaunched(TASK_A_PROMPT));
    expect(store.resolve('task_a', '/work/proj')).toBeNull();
  });

  it('a PINNED marker survives a relaunch — the task does not disown its session', () => {
    const store = at(1_000);
    store.noteLaunch('task_a', TASK_A_PROMPT);
    writeRollout(SID_A, '/work/proj', new Date(2_000), asLaunched(TASK_A_PROMPT));
    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);

    at(9_000_000).noteLaunch('task_a', 'a totally different prompt');
    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
  });

  // ---------------------------------------------------------------------------
  // Two writers, one marker. The kickoff path launches with the task details; the
  // live-chat path launches with the framed message. A create-only marker would
  // leave whichever wrote second looking forever for a prompt it never sent.
  // ---------------------------------------------------------------------------
  it('an UNPINNED marker is rewritten by a later launch, so the second launch can still be found', () => {
    const store = at(1_000);
    // A live-chat message launches codex first (its prompt is the framed message)...
    store.noteLaunch('task_a', '[Live-chat message from Dev] any update?', true);
    // ...but that codex dies before ever writing a session.

    // Much later the kickoff launches with the task details. Its session MUST be
    // findable — a create-only marker would leave it hunting for a prompt it never
    // sent, and this task could never resume again.
    const later = at(1_000 + 300_000);
    later.noteLaunch('task_a', TASK_A_PROMPT);
    writeRollout(SID_A, '/work/proj', new Date(1_000 + 301_000), asLaunched(TASK_A_PROMPT));

    expect(later.resolve('task_a', '/work/proj')).toBe(SID_A);
  });

  it('refuses a task id that would escape the marker directory', () => {
    const store = at(1_000);
    store.noteLaunch('../../etc/passwd', TASK_A_PROMPT);
    expect(store.resolve('../../etc/passwd', '/work/proj')).toBeNull();
    expect(fs.existsSync(path.join(home, CODEX_SESSIONS_DIR))).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// The prefix hazard. One task's prompt can be a strict PREFIX of another's — real
// on the live-chat path ("continue" vs "continue please") and for todoless jobs,
// whose prompt is raw text with no task id in it. An anchored match alone still
// accepts BOTH sessions, so the match must also be unique and unclaimed.
// -----------------------------------------------------------------------------
describe('one task\'s prompt is a PREFIX of another\'s', () => {
  const CWD = '/work/shared-checkout';
  const SHORT = '[Live-chat message from Dev] continue';
  const LONG = '[Live-chat message from Dev] continue please, and also fix the tests';

  // The LIVE-CHAT path launches `codex <flags> '<framed message>'` — the prompt IS
  // the whole first user message, so it is matched on EQUALITY. That closes the
  // prefix hazard outright, which matters because live-chat messages are short and
  // one really is often a prefix of another.
  it('refuses to resume the longer task\'s session, even before its own exists', () => {
    const a = at(1_000);
    a.noteLaunch('task_short', SHORT, true);
    at(2_000).noteLaunch('task_long', LONG, true);
    // The LONGER task's codex writes first. Its first user message BEGINS with the
    // shorter task's entire prompt — an anchored match alone would take it.
    writeRollout(SID_B, CWD, new Date(3_000), LONG);

    expect(a.resolve('task_short', CWD)).toBeNull(); // must NOT take SID_B
  });

  it('each still resumes its own once both sessions exist', () => {
    const a = at(1_000);
    a.noteLaunch('task_short', SHORT, true);
    const b = at(2_000);
    b.noteLaunch('task_long', LONG, true);
    writeRollout(SID_B, CWD, new Date(3_000), LONG);
    writeRollout(SID_A, CWD, new Date(4_000), SHORT);

    expect(b.resolve('task_long', CWD)).toBe(SID_B);
    expect(a.resolve('task_short', CWD)).toBe(SID_A);
  });

  it('a session already pinned to another task is never a candidate', () => {
    const a = at(1_000);
    a.noteLaunch('task_a', TASK_A_PROMPT);
    const b = at(1_000);
    b.noteLaunch('task_b', TASK_A_PROMPT); // same text — an exact duplicate ticket
    writeRollout(SID_B, CWD, new Date(3_000), asLaunched(TASK_A_PROMPT));
    writeRollout(SID_A, CWD, new Date(4_000), asLaunched(TASK_A_PROMPT));

    // Both match both sessions → ambiguous → both refuse rather than swap histories.
    expect(a.resolve('task_a', CWD)).toBeNull();
    expect(b.resolve('task_b', CWD)).toBeNull();
  });

  // The KICKOFF path appends the finish-up instructions to the task details inside the
  // same shell argument, so its prompt is only a PREFIX of what codex received and can
  // only be anchored. The rival's marker is what disambiguates: the long task's session
  // matches a LONGER prompt, so it is theirs, and the short task gets its own.
  it('kickoff: each still resolves its own, using the rival\'s recorded prompt', () => {
    const shortDetails = '# Task: Fix login';
    const longDetails = '# Task: Fix login redirect loop';
    const a = at(1_000);
    a.noteLaunch('task_short', shortDetails);
    at(1_000).noteLaunch('task_long', longDetails);
    writeRollout(SID_B, CWD, new Date(3_000), asLaunched(longDetails));
    writeRollout(SID_A, CWD, new Date(4_000), asLaunched(shortDetails));

    expect(a.resolve('task_short', CWD)).toBe(SID_A);
  });
});

describe('findCodexSession', () => {
  const CWD = '/work/proj';

  it('REFUSES when two sessions match — picking either one would be a guess', () => {
    writeRollout(SID_A, CWD, new Date(2_000), asLaunched(TASK_A_PROMPT));
    writeRollout(SID_B, CWD, new Date(3_000), asLaunched(TASK_A_PROMPT));
    expect(findCodexSession({ rolloutRoots: [rolloutRoot], cwd: CWD, sinceMs: 1_000, prompt: promptKey(TASK_A_PROMPT) })).toBeNull();
  });

  it('excludes sessions pinned to another task', () => {
    writeRollout(SID_A, CWD, new Date(2_000), asLaunched(TASK_A_PROMPT));
    writeRollout(SID_B, CWD, new Date(3_000), asLaunched(TASK_A_PROMPT));
    // With SID_B spoken for, the remaining match is unambiguous.
    expect(findCodexSession({
      rolloutRoots: [rolloutRoot], cwd: CWD, sinceMs: 1_000,
      prompt: promptKey(TASK_A_PROMPT),
      excludeSessionIds: new Set([SID_B]),
    })).toBe(SID_A);
  });

  it('anchors the match at offset 0 — a prompt buried inside a message is not a match', () => {
    writeRollout(SID_A, CWD, new Date(2_000), `Some preamble. ${TASK_A_PROMPT}`);
    expect(findCodexSession({ rolloutRoots: [rolloutRoot], cwd: CWD, sinceMs: 1_000, prompt: promptKey(TASK_A_PROMPT) })).toBeNull();
  });

  it('refuses outright when there is no prompt to match on', () => {
    // A command that does not pass the task through leaves nothing to identify the
    // session by. "The only rollout in the window" is a guess, not an answer.
    writeRollout(SID_A, CWD, new Date(2_000), asLaunched(TASK_A_PROMPT));
    expect(findCodexSession({ rolloutRoots: [rolloutRoot], cwd: CWD, sinceMs: 1_000, prompt: promptKey('') })).toBeNull();
  });

  it('rejects a non-UUID id — an on-disk file is untrusted shell input', () => {
    fs.writeFileSync(
      path.join(rolloutRoot, 'rollout-evil.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: '$(touch /tmp/pwned)', cwd: CWD } }) + '\n',
    );
    expect(findCodexSession({ rolloutRoots: [rolloutRoot], cwd: CWD, prompt: promptKey(TASK_A_PROMPT) })).toBeNull();
  });
});

describe('readFirstUserMessage', () => {
  it('skips codex\'s own <environment_context> and returns the launch prompt', () => {
    const file = writeRollout(SID_A, '/work/proj', new Date(1_000), asLaunched(TASK_A_PROMPT));
    const msg = readFirstUserMessage(file);
    expect(msg).toContain(TASK_A_PROMPT);
    expect(msg).not.toContain('<environment_context>');
  });
});

// -----------------------------------------------------------------------------
// The prefix hazard, fully closed. Uniqueness alone was not enough: when our prompt
// is a strict prefix of another task's, THEIR session also begins with ours — and if
// ours has not booted yet, theirs is the only match, so it looked unambiguous.
//
// But we know what they launched with: their marker says so. A session matching a
// LONGER prompt than ours is theirs, and we step aside.
// -----------------------------------------------------------------------------
describe('a rival task launched with a LONGER prompt', () => {
  const CWD = '/work/shared-checkout';
  const SHORT = '# Task: Fix login';
  const LONG = '# Task: Fix login redirect loop';

  it('does not adopt the rival\'s session, even when it is the ONLY one on disk', () => {
    const a = at(1_000);
    a.noteLaunch('task_short', SHORT);
    at(1_000).noteLaunch('task_long', LONG);
    // Only the rival's codex has written anything. Its first user message begins with
    // our entire prompt — an anchored, unique, unclaimed match. It is still not ours.
    writeRollout(SID_B, CWD, new Date(3_000), asLaunched(LONG));

    expect(a.resolve('task_short', CWD)).toBeNull();
  });

  it('still resumes our own session once it appears', () => {
    const a = at(1_000);
    a.noteLaunch('task_short', SHORT);
    at(1_000).noteLaunch('task_long', LONG);
    writeRollout(SID_B, CWD, new Date(3_000), asLaunched(LONG));
    writeRollout(SID_A, CWD, new Date(4_000), asLaunched(SHORT));

    expect(a.resolve('task_short', CWD)).toBe(SID_A);
  });
});

describe('a task with SEVERAL unidentified launches', () => {
  // "Which launch do we keep?" is a false choice: the kickoff launches with the task
  // details and the live-chat path with the framed message, either can fire first, and
  // either can die before codex writes its rollout. Whichever we dropped would be the
  // real one under some ordering. So we keep them all.
  it('finds the KICKOFF session when a live-chat launch came first and died', () => {
    const store = at(1_000);
    store.noteLaunch('task_a', '[Live-chat message from Dev] any update?', true); // dies
    at(3_000).noteLaunch('task_a', TASK_A_PROMPT);                                 // lands
    writeRollout(SID_A, '/work/proj', new Date(5_000), asLaunched(TASK_A_PROMPT));

    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
  });

  it('finds the LIVE-CHAT session when the kickoff came first and died', () => {
    const framed = '[Live-chat message from Dev] any update?';
    const store = at(1_000);
    store.noteLaunch('task_a', TASK_A_PROMPT);        // dies
    at(3_000).noteLaunch('task_a', framed, true);     // lands
    writeRollout(SID_A, '/work/proj', new Date(5_000), framed);

    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
  });

  it('pins the FIRST launch whose session actually exists', () => {
    const store = at(1_000);
    store.noteLaunch('task_a', TASK_A_PROMPT);
    at(3_000).noteLaunch('task_a', '[Live-chat message from Dev] any update?', true);
    // BOTH landed — two codexes ran. The earlier launch is the one carrying the ticket.
    writeRollout(SID_A, '/work/proj', new Date(4_000), asLaunched(TASK_A_PROMPT));
    writeRollout(SID_B, '/work/proj', new Date(5_000), '[Live-chat message from Dev] any update?');

    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
  });

  it('once pinned, later launches never disown the session', () => {
    const store = at(1_000);
    store.noteLaunch('task_a', TASK_A_PROMPT);
    writeRollout(SID_A, '/work/proj', new Date(2_000), asLaunched(TASK_A_PROMPT));
    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);

    at(9_000).noteLaunch('task_a', 'something else entirely');
    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
  });
});

describe('marker formats we may find on disk', () => {
  const markerFile = (taskId: string, body: string) => {
    const dir = path.join(home, CODEX_SESSIONS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, taskId), body);
  };

  it('honours a PIN written by an older build, whatever else the file holds', () => {
    // A pin is self-sufficient. Throwing it away because a sibling field was renamed
    // would silently abandon the task's session and restart its work.
    markerFile('task_a', JSON.stringify({ launchedAt: 1, prompt: 'Fix it', sessionId: SID_A }));
    expect(at(9_000).resolve('task_a', '/work/proj')).toBe(SID_A);
  });

  it('honours a bare session id (the very first marker format)', () => {
    markerFile('task_a', SID_A);
    expect(at(9_000).resolve('task_a', '/work/proj')).toBe(SID_A);
  });

  it('ignores an unreadable marker rather than trusting it', () => {
    markerFile('task_a', 'not json, not a uuid');
    expect(at(9_000).resolve('task_a', '/work/proj')).toBeNull();
  });
});

describe('two tasks with byte-IDENTICAL prompts (a duplicated ticket)', () => {
  const CWD = '/work/shared-checkout';

  it('does not adopt the other task\'s session, even when it is the only one on disk', () => {
    // A rival prompt of EQUAL length that matches the same bytes explains the session
    // exactly as well as ours does. There is nothing to choose between them.
    const a = at(1_000);
    a.noteLaunch('task_a', TASK_A_PROMPT);
    at(1_000).noteLaunch('task_dup', TASK_A_PROMPT);
    writeRollout(SID_B, CWD, new Date(3_000), asLaunched(TASK_A_PROMPT));

    expect(a.resolve('task_a', CWD)).toBeNull();
  });

  it('both start fresh rather than swapping histories', () => {
    const a = at(1_000);
    a.noteLaunch('task_a', TASK_A_PROMPT);
    const b = at(1_000);
    b.noteLaunch('task_dup', TASK_A_PROMPT);
    writeRollout(SID_A, CWD, new Date(3_000), asLaunched(TASK_A_PROMPT));
    writeRollout(SID_B, CWD, new Date(4_000), asLaunched(TASK_A_PROMPT));

    expect(a.resolve('task_a', CWD)).toBeNull();
    expect(b.resolve('task_dup', CWD)).toBeNull();
  });
});

describe('a marker file we cannot make sense of', () => {
  const write = (body: string) => {
    const dir = path.join(home, CODEX_SESSIONS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'task_a'), body);
  };

  // This runs on the launch path of EVERY coder job. It must never throw.
  it.each([
    ['the JSON literal null', 'null'],
    ['a JSON number', '7'],
    ['a JSON string', '"hello"'],
    ['a JSON array', '[1,2,3]'],
    ['an empty file', ''],
    ['truncated JSON', '{"launches":'],
    ['a launches list of junk', '{"launches":[null,7,{"at":"nope"}]}'],
  ])('%s resolves to null instead of throwing', (_name, body) => {
    write(body);
    expect(() => at(9_000).resolve('task_a', '/work/proj')).not.toThrow();
    expect(at(9_000).resolve('task_a', '/work/proj')).toBeNull();
  });

  it('a pin still survives inside otherwise-garbage JSON', () => {
    write(JSON.stringify({ nonsense: true, sessionId: SID_A }));
    expect(at(9_000).resolve('task_a', '/work/proj')).toBe(SID_A);
  });
});

describe('rivals are scoped to the SAME directory', () => {
  // Codex stamps the cwd into every session, so a task in another worktree can never own
  // a session in ours. Treating it as a rival made us refuse a match that was never in
  // doubt — and identical prompts across worktrees are realistic: two live chats, both
  // saying "continue".
  it('a task in a DIFFERENT worktree with an identical prompt does not suppress our match', () => {
    // Real directories: a path that cannot be resolved proves nothing about where it was,
    // so it keeps competing. Two worktrees are only provably distinct if they both exist.
    const mine = fs.mkdtempSync(path.join(tmp, 'wt-a-'));
    const theirs = fs.mkdtempSync(path.join(tmp, 'wt-b-'));
    const framed = '[Live-chat message from Dev] continue';

    const a = at(1_000);
    a.noteLaunch('task_a', framed, true, mine);
    at(1_000).noteLaunch('task_b', framed, true, theirs);   // same words, other worktree

    writeRollout(SID_A, mine, new Date(3_000), framed);
    expect(a.resolve('task_a', mine)).toBe(SID_A);
  });

  it('but in the SAME directory an identical prompt IS a rival, and both refuse', () => {
    const cwd = '/work/shared';
    const framed = '[Live-chat message from Dev] continue';

    const a = at(1_000);
    a.noteLaunch('task_a', framed, true, cwd);
    at(1_000).noteLaunch('task_b', framed, true, cwd);
    writeRollout(SID_A, cwd, new Date(3_000), framed);

    expect(a.resolve('task_a', cwd)).toBeNull();
  });

  it('a session pinned to another task is excluded wherever it ran', () => {
    const mine = '/work/wt-a';
    const a = at(1_000);
    a.noteLaunch('task_a', TASK_A_PROMPT, false, mine);
    // task_b already owns SID_A, even though it launched elsewhere.
    fs.mkdirSync(path.join(home, CODEX_SESSIONS_DIR), { recursive: true });
    fs.writeFileSync(path.join(home, CODEX_SESSIONS_DIR, 'task_b'), JSON.stringify({ launches: [], sessionId: SID_A }));
    writeRollout(SID_A, mine, new Date(3_000), asLaunched(TASK_A_PROMPT));

    expect(a.resolve('task_a', mine)).toBeNull();
  });
});

describe('the launch list is bounded, but never drops the first launch', () => {
  it('keeps the kickoff findable after many later launches', () => {
    // The first launch is the kickoff — the one carrying the ticket. The cap exists to
    // stop a restart loop growing the file, not to forget the launch that mattered.
    const store = at(1_000);
    store.noteLaunch('task_a', TASK_A_PROMPT, false, '/work/proj');
    for (let i = 0; i < 12; i++) {
      at(2_000 + i).noteLaunch('task_a', `[Live-chat message from Dev] msg ${i}`, true, '/work/proj');
    }
    // The kickoff's codex was slow, but it landed.
    writeRollout(SID_A, '/work/proj', new Date(50_000), asLaunched(TASK_A_PROMPT));

    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
  });
});

describe('the same directory reached by two names (a symlinked worktree)', () => {
  // Worktree paths in this system ARE symlinks (/root/sessions/… → /app/data/home/sessions/…)
  // and codex stamps the RESOLVED path into every session. The rollout search canonicalised;
  // the rival check compared raw strings. So a rival that launched via the real path was
  // invisible to a task resolving via the link — and its session could be mis-pinned.
  it('sees a rival that launched via the OTHER name for the same directory', () => {
    const real = fs.mkdtempSync(path.join(tmp, 'real-'));
    const link = path.join(tmp, 'link');
    fs.symlinkSync(real, link);

    // KICKOFF prompts (whole=false → anchored, prefix-matched). This is the path where a
    // rival's marker is the only thing standing between us and their session; the
    // live-chat path is already protected by matching on equality.
    const SHORT = '# Task: Fix login';
    const LONG = '# Task: Fix login redirect loop';

    // The rival launches via the REAL path...
    at(1_000).noteLaunch('task_long', LONG, false, real);
    // ...and we launch via the SYMLINK. Same directory, different string.
    const a = at(1_000);
    a.noteLaunch('task_short', SHORT, false, link);

    // Only the rival's codex has written. Its session BEGINS with our whole prompt, so
    // it is an anchored, unique, unclaimed match — everything except actually ours.
    writeRollout(SID_B, real, new Date(3_000), asLaunched(LONG));

    // Must NOT pin the rival's session just because the two paths spell differently.
    expect(a.resolve('task_short', link)).toBeNull();
  });

  it('still resolves its own session through the symlink', () => {
    const real = fs.mkdtempSync(path.join(tmp, 'real2-'));
    const link = path.join(tmp, 'link2');
    fs.symlinkSync(real, link);

    const a = at(1_000);
    a.noteLaunch('task_a', TASK_A_PROMPT, false, link);
    writeRollout(SID_A, real, new Date(3_000), asLaunched(TASK_A_PROMPT));

    expect(a.resolve('task_a', link)).toBe(SID_A);
  });
});

describe('a repeated identical prompt does not shuffle the launch list', () => {
  it('keeps the kickoff in the slot the cap protects', () => {
    // Re-appending an identical prompt moved it to the END of the list — and out of slot 0,
    // the one the cap protects. Enough later launches then evicted the kickoff anyway.
    const store = at(1_000);
    store.noteLaunch('task_a', TASK_A_PROMPT, false, '/work/proj');          // the kickoff
    at(2_000).noteLaunch('task_a', '[Live-chat] a', true, '/work/proj');
    at(3_000).noteLaunch('task_a', TASK_A_PROMPT, false, '/work/proj');      // kickoff again
    for (let i = 0; i < 12; i++) {
      at(4_000 + i).noteLaunch('task_a', `[Live-chat] msg ${i}`, true, '/work/proj');
    }
    writeRollout(SID_A, '/work/proj', new Date(60_000), asLaunched(TASK_A_PROMPT));

    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
  });
});

describe('a rival whose recorded directory can no longer be resolved', () => {
  it('keeps competing — an unresolvable path proves nothing', () => {
    // A marker written by a build that stored the RAW path (before we canonicalised), whose
    // symlink has since gone. realpath fails, so we cannot prove the rival launched
    // elsewhere — and dropping it on that basis let a short kickoff pin the long task's
    // session. Refusing a resume is the safe way to be wrong.
    const real = fs.mkdtempSync(path.join(tmp, 'real3-'));
    const goneLink = path.join(tmp, 'link3-gone');

    const SHORT = '# Task: Fix login';
    const LONG = '# Task: Fix login redirect loop';

    // The rival's marker, as an older build left it: a raw path that no longer resolves.
    fs.mkdirSync(path.join(home, CODEX_SESSIONS_DIR), { recursive: true });
    fs.writeFileSync(path.join(home, CODEX_SESSIONS_DIR, 'task_long'), JSON.stringify({
      launches: [{ at: 1_000, ...promptKey(LONG, false), cwd: goneLink }],
    }));

    const a = at(1_000);
    a.noteLaunch('task_short', SHORT, false, real);
    writeRollout(SID_B, real, new Date(3_000), asLaunched(LONG));

    expect(a.resolve('task_short', real)).toBeNull();
  });
});

describe('the kickoff survives the cap wherever it landed', () => {
  it('even when a live-chat launch came in FIRST and a burst of them followed', () => {
    // Codex's scenario: chat launch first (dies), kickoff second (slow), then 12 more chat
    // launches. Protecting "slot 0" protected the CHAT launch and evicted the kickoff — the
    // one carrying the ticket.
    const store = at(1_000);
    store.noteLaunch('task_a', '[Live-chat] first', true, '/work/proj');   // slot 0, dies
    at(2_000).noteLaunch('task_a', TASK_A_PROMPT, false, '/work/proj');    // the kickoff
    for (let i = 0; i < 12; i++) {
      at(3_000 + i).noteLaunch('task_a', `[Live-chat] msg ${i}`, true, '/work/proj');
    }
    writeRollout(SID_A, '/work/proj', new Date(60_000), asLaunched(TASK_A_PROMPT));

    expect(store.resolve('task_a', '/work/proj')).toBe(SID_A);
  });

  it('and the list stays bounded', () => {
    const store = at(1_000);
    for (let i = 0; i < 50; i++) {
      at(1_000 + i).noteLaunch('task_a', `[Live-chat] msg ${i}`, true, '/work/proj');
    }
    const marker = JSON.parse(fs.readFileSync(path.join(home, CODEX_SESSIONS_DIR, 'task_a'), 'utf8'));
    expect(marker.launches.length).toBeLessThanOrEqual(8);
    expect(store.resolve('task_a', '/work/proj')).toBeNull();
  });
});

/**
 * Carried over from master's `latestCodexSessionId` test (that function is gone; this
 * store replaced it), because its intent still holds. A CONFINED (widget/untrusted) coder
 * runs with a per-agent HOME — `<dataDir>/coder-homes/<agentId>/.codex`, bound at
 * `~/.codex` inside its sandbox — so it writes its rollouts THERE, not in the owner's home
 * (see services/coderHome.ts). Scanning only the owner's home would leave every confined
 * codex agent unable to find its own session, and it would silently restart from the
 * ticket on every restart — the exact bug this module exists to fix.
 */
describe('a CONFINED coder writing into a per-agent coder-home', () => {
  /** Write a rollout under an arbitrary root (the shared helper writes under rolloutRoot). */
  function writeRolloutUnder(root: string, sessionId: string, cwd: string, at: Date, prompt: string): void {
    const saved = rolloutRoot;
    rolloutRoot = root;
    try { writeRollout(sessionId, cwd, at, prompt); } finally { rolloutRoot = saved; }
  }

  it('finds the session under an extra (coder-home) rollout root', () => {
    const coderHome = path.join(tmp, 'coder-homes', 'agent_1', '.codex', 'sessions');
    fs.mkdirSync(coderHome, { recursive: true });
    const cwd = fs.mkdtempSync(path.join(tmp, 'wt-'));

    const store = new CodexSessionStore({
      homeDir: home,
      rolloutRoots: () => [rolloutRoot, coderHome],   // the owner's home AND the agent's
      now: () => 1_000,
    });
    store.noteLaunch('task_a', TASK_A_PROMPT, false, cwd);

    // The confined codex writes ONLY into its own coder-home.
    writeRolloutUnder(coderHome, SID_A, fs.realpathSync(cwd), new Date(3_000), asLaunched(TASK_A_PROMPT));

    expect(store.resolve('task_a', cwd)).toBe(SID_A);
  });

  it('still returns null when no root holds a session for this directory', () => {
    const coderHome = path.join(tmp, 'coder-homes', 'agent_2', '.codex', 'sessions');
    fs.mkdirSync(coderHome, { recursive: true });
    const cwd = fs.mkdtempSync(path.join(tmp, 'wt2-'));

    const store = new CodexSessionStore({
      homeDir: home, rolloutRoots: () => [rolloutRoot, coderHome], now: () => 1_000,
    });
    store.noteLaunch('task_a', TASK_A_PROMPT, false, cwd);
    writeRolloutUnder(coderHome, SID_A, '/some/other/cwd', new Date(3_000), asLaunched(TASK_A_PROMPT));

    expect(store.resolve('task_a', cwd)).toBeNull();
  });
});

/**
 * The coder-homes are created LAZILY — when an agent's first confined terminal spawns, not
 * when the server boots. A store that snapshotted its roots at construction would miss every
 * agent created afterwards: their sessions would sit in a root nobody scans, resolve would
 * return null, and each restart would start the ticket over. So the roots are enumerated per
 * resolve, and this test creates the coder-home AFTER the store exists — which is the whole
 * point, and is exactly what the earlier confined-coder test failed to cover.
 */
describe('a coder-home created AFTER the store was constructed', () => {
  it('is still scanned — the roots are enumerated per resolve, not snapshotted', () => {
    const homesBase = path.join(tmp, 'coder-homes');
    fs.mkdirSync(homesBase, { recursive: true });
    const cwd = fs.mkdtempSync(path.join(tmp, 'wt-late-'));

    // Built while NO agent home exists yet — exactly how the server boots.
    const store = new CodexSessionStore({
      homeDir: home,
      rolloutRoots: () => [
        rolloutRoot,
        ...fs.readdirSync(homesBase).map(a => path.join(homesBase, a, '.codex', 'sessions')),
      ],
      now: () => 1_000,
    });
    store.noteLaunch('task_a', TASK_A_PROMPT, false, cwd);

    // NOW a new confined agent appears and writes its rollout.
    const late = path.join(homesBase, 'agent_late', '.codex', 'sessions');
    fs.mkdirSync(late, { recursive: true });
    const saved = rolloutRoot;
    rolloutRoot = late;
    try { writeRollout(SID_A, fs.realpathSync(cwd), new Date(3_000), asLaunched(TASK_A_PROMPT)); }
    finally { rolloutRoot = saved; }

    expect(store.resolve('task_a', cwd)).toBe(SID_A);
  });
});


describe('accountHome / defaultRolloutRoot repair a broken HOME', () => {
  const orig = process.env.HOME;
  const origCodex = process.env.CODEX_HOME;
  afterEach(() => {
    if (orig === undefined) delete process.env.HOME; else process.env.HOME = orig;
    if (origCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = origCodex;
  });

  it('a valid HOME is used as-is', () => {
    process.env.HOME = '/app/data/home';
    expect(accountHome()).toBe('/app/data/home');
  });

  it('HOME="/" (the broken staging boot) is repaired to the real account home, not "/"', () => {
    process.env.HOME = '/';
    const os = require('node:os');
    expect(accountHome()).toBe(os.userInfo().homedir);
    expect(accountHome()).not.toBe('/');
  });

  it('defaultRolloutRoot never scans /.codex under a broken HOME', () => {
    process.env.HOME = '/';
    delete process.env.CODEX_HOME;
    expect(defaultRolloutRoot().startsWith('/.codex')).toBe(false);
    expect(defaultRolloutRoot().endsWith('/.codex/sessions')).toBe(true);
  });
});

describe('unpin — a thread that holds nothing worth resuming', () => {
  it('forgets the pinned thread, so the task starts fresh', () => {
    const store = at(1_000_000);
    store.pin('task_a', SID_A);
    expect(store.unpin('task_a', SID_A)).toBe(true);
    expect(store.resolve('task_a', '/work/proj')).toBeNull();
  });

  it('never erases a newer pin on a late report about an older thread', () => {
    const store = at(1_000_000);
    store.pin('task_a', SID_B);
    expect(store.unpin('task_a', SID_A)).toBe(false);
    expect(store.resolve('task_a', '/work/proj')).toBe(SID_B);
  });
});
