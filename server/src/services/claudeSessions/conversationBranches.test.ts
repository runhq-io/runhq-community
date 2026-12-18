import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { branchArgs, isFork, MemoryConversationBranchLedger, readTranscriptTail, SqliteConversationBranchLedger } from './conversationBranches.js';
import { activeChain, branchPointBefore, transcriptToEvents, type TranscriptRecord } from './transcriptRecords.js';

const ID = '11111111-1111-4111-8111-111111111111';
const FORK = '22222222-2222-4222-8222-222222222222';

/**
 * A transcript in the CLI's shape (2.1.337): attachments ahead of the first
 * prompt, a stop-hook summary closing each turn, and — after a rewind to
 * before the second prompt and a new message — that message filed as a
 * sibling of the second prompt, both children of the first turn's summary.
 */
const user = (uuid: string, parentUuid: string | null, text: string): TranscriptRecord => ({
  type: 'user', uuid, parentUuid, isSidechain: false, message: { role: 'user', content: [{ type: 'text', text }] },
});
const assistant = (uuid: string, parentUuid: string, text: string): TranscriptRecord => ({
  type: 'assistant', uuid, parentUuid, isSidechain: false, message: { id: `msg-${uuid}`, role: 'assistant', content: [{ type: 'text', text }] },
});
const REWOUND: TranscriptRecord[] = [
  { type: 'session-owner' },
  { type: 'attachment', uuid: 'a1', parentUuid: null },
  { type: 'attachment', uuid: 'a2', parentUuid: 'a1' },
  user('u1', 'a2', 'Edit a.txt'),
  assistant('x1', 'u1', 'DONE'),
  { type: 'system', subtype: 'stop_hook_summary', uuid: 's1', parentUuid: 'x1' },
  user('u2', 's1', 'Reply TWO'),
  assistant('x2', 'u2', 'TWO'),
  { type: 'system', subtype: 'stop_hook_summary', uuid: 's2', parentUuid: 'x2' },
  user('u3', 's1', 'Reply THREE'),
  assistant('x3', 'u3', 'THREE'),
];

const texts = (records: TranscriptRecord[], leaf?: string | null) =>
  transcriptToEvents(records, { leaf }).events.map((e) => {
    const content = (e.message as { content: Array<{ text: string }> }).content;
    return content[0].text;
  });

describe('activeChain — the conversation is the branch the CLI resumes', () => {
  it('follows the newest entry back, leaving the abandoned turns out', () => {
    expect(texts(REWOUND)).toEqual(['Edit a.txt', 'DONE', 'Reply THREE', 'THREE']);
  });

  it('walks back from a given point (a rewind not yet written to)', () => {
    expect(texts(REWOUND, 's1')).toEqual(['Edit a.txt', 'DONE']);
    expect(texts(REWOUND, 'x2')).toEqual(['Edit a.txt', 'DONE', 'Reply TWO', 'TWO']);
  });

  it('a point that is not on file shows nothing rather than the wrong branch', () => {
    expect(texts(REWOUND, 'not-there')).toEqual([]);
  });

  it('continues through a compaction boundary to what was said before it', () => {
    const records: TranscriptRecord[] = [
      user('u1', null, 'before compaction'),
      assistant('x1', 'u1', 'old answer'),
      { type: 'system', subtype: 'compact_boundary', uuid: 'c1', parentUuid: null, logicalParentUuid: 'x1' },
      user('u2', 'c1', 'after compaction'),
    ];
    expect(texts(records)).toEqual(['before compaction', 'old answer', 'after compaction']);
  });

  it('reads records without a chain in file order (no parentUuid anywhere)', () => {
    const records: TranscriptRecord[] = [
      { type: 'user', uuid: 'p', message: { role: 'user', content: 'one' } },
      { type: 'assistant', uuid: 'q', message: { role: 'assistant', content: [{ type: 'text', text: 'two' }] } },
    ];
    expect(activeChain(records)).toBeNull();
    expect(transcriptToEvents(records).events).toHaveLength(2);
  });
});

describe('branchPointBefore', () => {
  it('is the entry the message was written after', () => {
    expect(branchPointBefore(REWOUND, 'u2')).toEqual({ at: 's1' });
    expect(branchPointBefore(REWOUND, 'u1')).toEqual({ at: 'a2' });
  });

  it('null at for the very first entry, null for anything not the person’s message', () => {
    expect(branchPointBefore([user('u0', null, 'hi')], 'u0')).toEqual({ at: null });
    expect(branchPointBefore(REWOUND, 'x1')).toBeNull();
    expect(branchPointBefore(REWOUND, 'nope')).toBeNull();
    const toolResult: TranscriptRecord = {
      type: 'user', uuid: 't1', parentUuid: 'x1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu', content: 'ok' }] },
    };
    expect(branchPointBefore([toolResult], 't1')).toBeNull();
  });
});

describe('branchArgs — the flags verified against claude 2.1.337', () => {
  it('a rewind resumes the conversation itself at the point', () => {
    expect(branchArgs(ID, { source: ID, at: 's1' })).toEqual(['--resume', ID, '--resume-session-at=s1']);
    expect(isFork(ID, { source: ID, at: 's1' })).toBe(false);
  });

  it('a fork keeps its own id, from the whole conversation or from a point', () => {
    expect(branchArgs(FORK, { source: ID, at: null })).toEqual(['--resume', ID, '--fork-session', '--session-id', FORK]);
    expect(branchArgs(FORK, { source: ID, at: 's1' })).toEqual(['--resume', ID, '--fork-session', '--session-id', FORK, '--resume-session-at=s1']);
    expect(isFork(FORK, { source: ID, at: null })).toBe(true);
  });
});

describe('ledgers', () => {
  it('memory ledger records, reads and forgets', () => {
    const ledger = new MemoryConversationBranchLedger();
    ledger.record(FORK, { source: ID, at: 's1', name: 'Fork: x' });
    expect(ledger.get(FORK)).toEqual({ source: ID, at: 's1', name: 'Fork: x' });
    ledger.forget(FORK);
    expect(ledger.get(FORK)).toBeNull();
  });

  it('sqlite ledger survives a reopen and overwrites per conversation', () => {
    const sqlite = new Database(':memory:');
    sqlite.prepare(`CREATE TABLE claude_conversation_branches (claude_session_id TEXT PRIMARY KEY, source_session_id TEXT NOT NULL, resume_at TEXT, name TEXT, set_at INTEGER NOT NULL)`).run();
    const ledger = new SqliteConversationBranchLedger(sqlite);
    ledger.record(ID, { source: ID, at: 'x1' });
    ledger.record(ID, { source: ID, at: 's1' });
    expect(new SqliteConversationBranchLedger(sqlite).get(ID)).toEqual({ source: ID, at: 's1', name: null });
    ledger.forget(ID);
    expect(ledger.get(ID)).toBeNull();
  });
});

describe('readTranscriptTail', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('reads the newest records, dropping a line cut by the bound', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branches-'));
    const file = path.join(dir, `${ID}.jsonl`);
    fs.writeFileSync(file, REWOUND.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const whole = readTranscriptTail(file);
    expect(whole?.truncated).toBe(false);
    expect(whole?.records).toHaveLength(REWOUND.length);
    const tail = readTranscriptTail(file, 300);
    expect(tail?.truncated).toBe(true);
    expect(tail!.records.length).toBeGreaterThan(0);
    expect(tail!.records.length).toBeLessThan(REWOUND.length);
    expect(readTranscriptTail(path.join(dir, 'missing.jsonl'))).toBeNull();
  });
});
