import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ClaudeSessionCatalog, confinedClaudeCatalog } from './ClaudeSessionCatalog.js';
import { projectSlug } from './transcriptPaths.js';

const CWD = '/app/data/home/projects/demo';
const SID_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const SID_B = 'bbbbbbbb-1111-2222-3333-444444444444';

let home: string;
let dir: string;

function line(record: unknown): string {
  return JSON.stringify(record) + '\n';
}

function userLine(text: string, extra: Record<string, unknown> = {}): string {
  return line({
    type: 'user',
    cwd: CWD,
    gitBranch: 'main',
    timestamp: '2026-09-01T12:00:00.000Z',
    uuid: `u-${text}`,
    message: { role: 'user', content: text },
    ...extra,
  });
}

function assistantLine(text: string, extra: Record<string, unknown> = {}): string {
  return line({
    type: 'assistant',
    cwd: CWD,
    timestamp: '2026-09-01T12:00:01.000Z',
    uuid: `a-${text}`,
    message: { role: 'assistant', id: `msg_${text}`, model: 'claude-opus-5', content: [{ type: 'text', text }] },
    ...extra,
  });
}

function write(sessionId: string, body: string, mtime?: Date): void {
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, body);
  if (mtime) fs.utimesSync(file, mtime, mtime);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-catalog-'));
  dir = path.join(home, '.claude', 'projects', projectSlug(CWD));
  fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('ClaudeSessionCatalog.list', () => {
  it('returns an empty list when the CLI has never run in this directory', async () => {
    const catalog = new ClaudeSessionCatalog({ homeDir: home });
    expect(await catalog.list('/somewhere/else')).toEqual([]);
  });

  it('summarises each conversation, newest first', async () => {
    write(SID_A, userLine('older question') + assistantLine('older answer'), new Date('2026-08-01T00:00:00Z'));
    write(SID_B, userLine('newer question') + assistantLine('newer answer'), new Date('2026-08-30T00:00:00Z'));

    const sessions = await new ClaudeSessionCatalog({ homeDir: home }).list(CWD);
    expect(sessions.map((s) => s.sessionId)).toEqual([SID_B, SID_A]);
    expect(sessions[0].title).toBe('newer question');
    expect(sessions[0].gitBranch).toBe('main');
    expect(sessions[0].model).toBe('claude-opus-5');
    expect(sessions[0].sizeBytes).toBeGreaterThan(0);
  });

  it('ignores files that are not session transcripts', async () => {
    write(SID_A, userLine('real'));
    fs.writeFileSync(path.join(dir, 'notes.jsonl'), userLine('not a session'));
    fs.writeFileSync(path.join(dir, `${SID_B}.jsonl.bak-nul-fix`), userLine('a backup'));
    fs.mkdirSync(path.join(dir, `${SID_B}`), { recursive: true });

    const sessions = await new ClaudeSessionCatalog({ homeDir: home }).list(CWD);
    expect(sessions.map((s) => s.sessionId)).toEqual([SID_A]);
  });

  it('skips an empty transcript', async () => {
    write(SID_A, '');
    expect(await new ClaudeSessionCatalog({ homeDir: home }).list(CWD)).toEqual([]);
  });

  it('discards a transcript that belongs to a different cwd (the directory slug is lossy)', async () => {
    // `/a/b.c` and `/a/b-c` slug to the same directory name, so the path alone
    // never proves ownership — the record's own cwd does.
    write(SID_A, userLine('mine'));
    write(SID_B, userLine('theirs', { cwd: '/app/data/home/projects/demo-other' }));

    const sessions = await new ClaudeSessionCatalog({ homeDir: home }).list(CWD);
    expect(sessions.map((s) => s.sessionId)).toEqual([SID_A]);
  });

  it('caps how many sessions it returns', async () => {
    for (let i = 0; i < 8; i++) {
      write(`aaaaaaaa-1111-2222-3333-00000000000${i}`, userLine(`q${i}`), new Date(2026, 0, i + 1));
    }
    const sessions = await new ClaudeSessionCatalog({ homeDir: home, maxSessions: 3 }).list(CWD);
    expect(sessions).toHaveLength(3);
    // Newest kept.
    expect(sessions[0].title).toBe('q7');
  });

  it('finds the title and the latest prompt without reading the whole file', async () => {
    const filler = Array.from({ length: 400 }, (_, i) => assistantLine(`filler ${i} ${'x'.repeat(300)}`)).join('');
    write(SID_A, userLine('the opening question') + filler + userLine('the latest question'));

    const catalog = new ClaudeSessionCatalog({ homeDir: home, headBytes: 4096, tailBytes: 4096 });
    const [session] = await catalog.list(CWD);
    expect(session.title).toBe('the opening question');
    expect(session.lastPrompt).toBe('the latest question');
  });
});

describe('ClaudeSessionCatalog.transcript', () => {
  it('replays the conversation as stream-json events', async () => {
    write(
      SID_A,
      line({ type: 'custom-title', customTitle: 'T' }) +
        userLine('hello') +
        assistantLine('hi there') +
        line({ type: 'queue-operation', operation: 'enqueue' }),
    );

    const result = await new ClaudeSessionCatalog({ homeDir: home }).transcript(CWD, SID_A);
    expect(result?.trimmed).toBe(false);
    expect(result?.events.map((e) => e.type)).toEqual(['user', 'assistant']);
  });

  it('returns null for a session that has no transcript yet', async () => {
    expect(await new ClaudeSessionCatalog({ homeDir: home }).transcript(CWD, SID_A)).toBeNull();
  });

  it('refuses a session id that is not a UUID', async () => {
    expect(await new ClaudeSessionCatalog({ homeDir: home }).transcript(CWD, '../../../etc/passwd')).toBeNull();
  });

  it('refuses to replay a transcript belonging to another cwd', async () => {
    write(SID_A, userLine('theirs', { cwd: '/elsewhere' }));
    expect(await new ClaudeSessionCatalog({ homeDir: home }).transcript(CWD, SID_A)).toBeNull();
  });

  it('transcriptAt replays a file located by id wherever the CLI filed it, no cwd check', async () => {
    // Found by its exact session id (ClaudeConversationStore.locate), the file
    // IS that conversation even though its records name a directory other
    // than the one it is being resumed from — the lossy-slug ambiguity the
    // declared-cwd check guards against cannot arise from an id.
    write(SID_A, userLine('started in the checkout', { cwd: '/elsewhere' }) + assistantLine('hi', { cwd: '/elsewhere' }));
    const replay = await new ClaudeSessionCatalog({ homeDir: home }).transcriptAt(path.join(dir, `${SID_A}.jsonl`));
    expect(replay).not.toBeNull();
    expect(replay!.events.map((e) => e.type)).toEqual(['user', 'assistant']);
    expect(replay!.readTo).toBe(fs.statSync(path.join(dir, `${SID_A}.jsonl`)).size);
  });

  it('transcriptAt is null for a file that does not exist', async () => {
    expect(await new ClaudeSessionCatalog({ homeDir: home }).transcriptAt(path.join(dir, `${SID_B}.jsonl`))).toBeNull();
  });

  it('keeps the recent end of an oversized conversation and says it trimmed', async () => {
    const body = Array.from({ length: 200 }, (_, i) => userLine(`m${i} ${'x'.repeat(500)}`)).join('');
    write(SID_A, body);

    const result = await new ClaudeSessionCatalog({ homeDir: home }).transcript(CWD, SID_A, { maxBytes: 3000 });
    expect(result?.trimmed).toBe(true);
    const last = result!.events[result!.events.length - 1] as unknown as { message: { content: string } };
    expect(last.message.content.startsWith('m199 ')).toBe(true);
  });

  it('verifies ownership from the head even when only the tail is read', async () => {
    // The tail window can legitimately contain only bookkeeping records, and the
    // directory slug is lossy enough that a neighbouring project's conversation
    // lands in the same folder. Trusting whatever the tail happened to contain
    // would resume someone else's conversation.
    const bookkeeping = Array.from({ length: 400 }, () => line({ type: 'atis-latch', atis: '' })).join('');
    write(SID_A, userLine('theirs', { cwd: '/some/other/project' }) + bookkeeping);

    const catalog = new ClaudeSessionCatalog({ homeDir: home, maxReplayReadBytes: 2048, headBytes: 4096 });
    expect(await catalog.transcript(CWD, SID_A)).toBeNull();
  });

  it('reports a trim when the file itself is larger than the read cap', async () => {
    const body = Array.from({ length: 200 }, (_, i) => userLine(`m${i} ${'x'.repeat(500)}`)).join('');
    write(SID_A, body);

    const catalog = new ClaudeSessionCatalog({ homeDir: home, maxReplayReadBytes: 4096 });
    const result = await catalog.transcript(CWD, SID_A);
    expect(result?.trimmed).toBe(true);
    expect(result!.events.length).toBeGreaterThan(0);
  });
});

/**
 * The CLI files a transcript under the RESOLVED working directory (it names the
 * project folder after the path the OS reports). A caller holding the same
 * directory by another name — a job row's `/root/worktrees/x` for the CLI's
 * `/app/data/home/worktrees/x` — must still find the conversation: the slug is
 * derived from the resolved path, and the transcript's own `cwd` (which the CLI
 * wrote resolved) is compared against the resolved path too.
 */
describe('ClaudeSessionCatalog — a directory reached through a symlink', () => {
  let root: string;
  let real: string;
  let link: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-catalog-link-'));
    fs.mkdirSync(path.join(root, 'data', 'wt'), { recursive: true });
    real = fs.realpathSync(path.join(root, 'data', 'wt'));
    fs.symlinkSync(path.join(root, 'data'), path.join(root, 'root'));
    link = path.join(root, 'root', 'wt');
    const realDir = path.join(home, '.claude', 'projects', projectSlug(real));
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(
      path.join(realDir, `${SID_A}.jsonl`),
      userLine('hello', { cwd: real }) + assistantLine('hi', { cwd: real }),
    );
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('lists and replays the conversation when asked by the symlinked name', async () => {
    const catalog = new ClaudeSessionCatalog({ homeDir: home });
    expect((await catalog.list(link)).map((s) => s.sessionId)).toEqual([SID_A]);
    const replay = await catalog.transcript(link, SID_A);
    expect(replay?.events.map((e) => e.type)).toEqual(['user', 'assistant']);
  });

  it('addresses the transcript file where the CLI put it, whichever name is used', () => {
    const catalog = new ClaudeSessionCatalog({ homeDir: home });
    expect(catalog.fileFor(link, SID_A)).toBe(catalog.fileFor(real, SID_A));
    expect(fs.existsSync(catalog.fileFor(link, SID_A))).toBe(true);
    expect(catalog.directoryFor(link)).toBe(catalog.directoryFor(real));
  });
});

describe('confinedClaudeCatalog — a sandboxed CLI’s conversations', () => {
  it('lists and replays them from the coder HOME, under the sandbox’s (unresolved) name for the directory', async () => {
    // Inside bwrap `/root` is a real directory, so a confined claude records
    // `/root/worktrees/x` — even where `/root` is a symlink on the host.
    const coderHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-coder-home-'));
    try {
      const sandboxCwd = '/root/worktrees/ticket-x';
      const hostCwd = '/app/data/home/worktrees/ticket-x';
      const confinedDir = path.join(coderHome, '.claude', 'projects', '-root-worktrees-ticket-x');
      fs.mkdirSync(confinedDir, { recursive: true });
      fs.writeFileSync(path.join(confinedDir, `${SID_A}.jsonl`), userLine('from the sandbox', { cwd: sandboxCwd }) + assistantLine('ok', { cwd: sandboxCwd }));

      const catalog = confinedClaudeCatalog({ homeDir: coderHome, asSeen: (cwd) => (cwd === hostCwd ? sandboxCwd : cwd) });

      expect((await catalog.list(hostCwd)).map((s) => s.sessionId)).toEqual([SID_A]);
      expect(catalog.fileFor(hostCwd, SID_A)).toBe(path.join(confinedDir, `${SID_A}.jsonl`));
      expect(JSON.stringify((await catalog.transcript(hostCwd, SID_A))?.events)).toContain('from the sandbox');
    } finally {
      fs.rmSync(coderHome, { recursive: true, force: true });
    }
  });
});
