/**
 * A job's past conversation, read from its coder's transcript.
 *
 * The reported bug: an ended job's Formatted view could not be read by anyone
 * — the view attaches to the job's coder terminal, and an ended job has none.
 * The transcript was on disk the whole time. These read it the way the
 * service does in the server: the conversation the job's next run would
 * resume, located by its session id.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isFiledMainMessage, type ClaudeArchiveCursor } from '@runhq/server-protocol';
import { JOB_TRANSCRIPT_BUDGET_BYTES, JobTranscriptService } from './jobTranscript.js';
import { ARCHIVE_PAGE_BYTES } from './claudeSessions/transcriptArchive.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${(n++).toString(16).padStart(12, '0')}`;

function writeClaudeTranscript(turns: Array<[string, string]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-transcript-'));
  dirs.push(dir);
  const file = path.join(dir, 'conversation.jsonl');
  const lines = turns.flatMap(([prompt, answer], i) => [
    JSON.stringify({ type: 'user', uuid: uuid(), sessionId: 's', timestamp: '2026-11-01T00:00:00Z', message: { role: 'user', content: prompt } }),
    JSON.stringify({ type: 'assistant', uuid: uuid(), sessionId: 's', timestamp: '2026-11-01T00:00:01Z', message: { id: `a${i}`, role: 'assistant', content: [{ type: 'text', text: answer }] } }),
  ]);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

const texts = (events: Array<Record<string, unknown>>) =>
  JSON.stringify(events);

describe('JobTranscriptService', () => {
  it('reads an ended job’s Claude conversation and closes it with the history marker', async () => {
    const file = writeClaudeTranscript([['Fix the BEST package carousel', 'Done — TOP2 and TOP3 now render.']]);
    const service = new JobTranscriptService({
      conversationOf: (jobId) => (jobId === 'job_1' ? { kind: 'claude', sessionId: 'sess-1' } : null),
      claudeFile: (id) => (id === 'sess-1' ? file : null),
      codexFile: () => null,
    });

    const read = await service.read('job_1');

    expect(read.found).toBe(true);
    if (!read.found) return;
    expect(read.coder).toBe('claude');
    expect(texts(read.events)).toContain('Fix the BEST package carousel');
    expect(texts(read.events)).toContain('TOP2 and TOP3 now render');
    expect(read.events.at(-1)).toEqual({ type: 'runhq:history', trimmed: false });
  });

  it('recentTurns: the newest spoken turns only, read from the transcript’s tail', async () => {
    const file = writeClaudeTranscript(
      Array.from({ length: 40 }, (_, i) => [`ask ${i} ${'p'.repeat(2000)}`, `answer ${i}`] as [string, string]),
    );
    const service = new JobTranscriptService({
      conversationOf: () => ({ kind: 'claude', sessionId: 'sess-1' }),
      claudeFile: () => file,
      codexFile: () => null,
    });

    const turns = await service.recentTurns('job_1', { limit: 4, maxBytes: 16 * 1024 });

    expect(turns.map((t) => [t.role, t.content.split(' ').slice(0, 2).join(' ')])).toEqual([
      ['user', 'ask 38'], ['assistant', 'answer 38'], ['user', 'ask 39'], ['assistant', 'answer 39'],
    ]);
    expect(await new JobTranscriptService({ conversationOf: () => null, claudeFile: () => null, codexFile: () => null })
      .recentTurns('job_1', { limit: 4, maxBytes: 1024 })).toEqual([]);
  });

  it('says there is nothing when the job’s coder holds no conversation', async () => {
    const service = new JobTranscriptService({ conversationOf: () => null, claudeFile: () => null, codexFile: () => null });
    expect(await service.read('job_1')).toEqual({ found: false });
  });

  it('says there is nothing when the transcript is no longer on disk', async () => {
    const service = new JobTranscriptService({
      conversationOf: () => ({ kind: 'claude', sessionId: 'sess-gone' }),
      claudeFile: () => null,
      codexFile: () => null,
    });
    expect(await service.read('job_1')).toEqual({ found: false });
  });

  it('pages back through a Claude transcript from the oldest message read', async () => {
    const file = writeClaudeTranscript([['first ask', 'first answer'], ['second ask', 'second answer']]);
    const service = new JobTranscriptService({
      conversationOf: () => ({ kind: 'claude', sessionId: 'sess-1' }),
      claudeFile: () => file,
      codexFile: () => null,
    });
    const secondAsk = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[2]!).uuid as string;

    const read = service.archive('job_1', { anchor: secondAsk }, 64 * 1024);

    expect(read.kind).toBe('page');
    if (read.kind !== 'page') return;
    expect(texts(read.page.events)).toContain('first ask');
    expect(texts(read.page.events)).not.toContain('second ask');
  });

  /** A Codex rollout of `turns` turns, each a person's ask, reasoning, a tool call with a long output, and a reply. */
  function writeCodexRollout(turns: number): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-transcript-codex-'));
    dirs.push(dir);
    const file = path.join(dir, 'rollout-2026-11-01T00-00-00-0e000006-0000-7000-8000-000000000000.jsonl');
    const records: unknown[] = [{ type: 'session_meta', payload: { id: '0e000006-0000-7000-8000-000000000000', cwd: '/w' } }];
    for (let i = 0; i < turns; i++) {
      records.push(
        { type: 'event_msg', payload: { type: 'task_started' } },
        { type: 'response_item', payload: { type: 'message', role: 'user', id: `msg_u${i}`, content: [{ type: 'input_text', text: `codex ask ${i}` }] } },
        { type: 'response_item', payload: { type: 'reasoning', id: `rs_${i}`, summary: [{ type: 'summary_text', text: `plan ${i}` }] } },
        { type: 'response_item', payload: { type: 'custom_tool_call', id: `ctc_${i}`, call_id: `call_${i}`, name: 'exec', input: 'tools.exec_command({cmd:"pnpm test"})' } },
        { type: 'response_item', payload: { type: 'custom_tool_call_output', id: `ctco_${i}`, call_id: `call_${i}`, output: [{ type: 'input_text', text: 'x'.repeat(20_000) }] } },
        { type: 'event_msg', payload: { type: 'item_completed', item: { call_id: `call_${i}`, output: 'x'.repeat(80_000) } } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', id: `msg_a${i}`, content: [{ type: 'output_text', text: `codex answer ${i}` }] } },
        { type: 'event_msg', payload: { type: 'task_complete' } },
      );
    }
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return file;
  }

  it('pages a long Codex conversation back from its opening read to the start, every turn once and in order', async () => {
    // ~20 KB a turn shown: 120 turns is four times the opening read's budget.
    const turns = 120;
    const file = writeCodexRollout(turns);
    const service = new JobTranscriptService({
      conversationOf: () => ({ kind: 'codex', sessionId: '0e000006-0000-7000-8000-000000000000' }),
      claudeFile: () => null,
      codexFile: () => file,
    });

    const read = await service.read('job_1');
    expect(read.found).toBe(true);
    if (!read.found) return;
    expect(read.coder).toBe('codex');
    expect(read.events.at(-1)).toEqual({ type: 'runhq:history', trimmed: true });
    expect(JSON.stringify(read.events).length).toBeLessThan(2 * JOB_TRANSCRIPT_BUDGET_BYTES);

    // The chat view's first cursor: the oldest message held with an id.
    let cursor: ClaudeArchiveCursor | null = { anchor: read.events.find(isFiledMainMessage)!.uuid };
    let held = read.events.slice(0, -1);
    let pages = 0;
    while (cursor) {
      const archive = service.archive('job_1', cursor, ARCHIVE_PAGE_BYTES);
      expect(archive.kind).toBe('page');
      if (archive.kind !== 'page') return;
      held = [...archive.page.events, ...held];
      cursor = archive.page.earlier === null ? null : { before: archive.page.earlier };
      pages++;
    }

    expect(pages).toBeGreaterThan(1);
    const asks = held.filter((e) => e.type === 'user' && typeof e.uuid === 'string').map((e) => e.uuid);
    expect(asks).toEqual(Array.from({ length: turns }, (_, i) => `msg_u${i}`));
    const answers = held.filter((e) => e.type === 'assistant' && String(e.uuid).startsWith('msg_a')).map((e) => e.uuid);
    expect(answers).toEqual(Array.from({ length: turns }, (_, i) => `msg_a${i}`));
    expect(held.filter((e) => e.type === 'result')).toHaveLength(turns);
  });

  it('says the earlier Codex conversation is unavailable when the rollout does not hold the cursor', () => {
    const file = writeCodexRollout(2);
    const service = new JobTranscriptService({
      conversationOf: () => ({ kind: 'codex', sessionId: 'thread' }),
      claudeFile: () => null,
      codexFile: () => file,
    });
    expect(service.archive('job_1', { anchor: 'msg_elsewhere' }, ARCHIVE_PAGE_BYTES)).toEqual({ kind: 'unavailable' });
  });
});
