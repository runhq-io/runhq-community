import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isValidAgentId, readSubagentTranscript, subagentTranscriptPath } from './subagentTranscript.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-transcript-'));
  dirs.push(dir);
  return path.join(dir, 'agent-af18dfb12f95e0102.jsonl');
}

const AGENT = 'af18dfb12f95e0102';
let n = 0;
const uuid = () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, '0')}`;

/** Records in the shape claude 2.1.341 files a subagent's turns in: every one `isSidechain`, CLI bookkeeping between. */
const prompt = (text: string) => ({ type: 'user', isSidechain: true, agentId: AGENT, uuid: uuid(), promptId: 'p1', message: { role: 'user', content: text } });
const toolCall = (id: string, command: string) => ({
  type: 'assistant',
  isSidechain: true,
  agentId: AGENT,
  uuid: uuid(),
  message: { id: `msg-${id}`, role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
});
const toolResult = (id: string, text: string) => ({
  type: 'user',
  isSidechain: true,
  agentId: AGENT,
  uuid: uuid(),
  sourceToolAssistantUUID: 'x',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
});
const reply = (text: string) => ({
  type: 'assistant',
  isSidechain: true,
  agentId: AGENT,
  uuid: uuid(),
  message: { id: `msg-${text}`, role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
});
const bookkeeping = () => [
  { type: 'attachment', isSidechain: true, agentId: AGENT, uuid: uuid(), attachment: { type: 'skill_listing', content: 'x'.repeat(2000) } },
  { type: 'api-request-blob', agentId: AGENT, hash: 'h', message: { content: 'y'.repeat(2000) } },
];

const lines = (records: object[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

describe('subagent transcript address', () => {
  it('files an agent beside its session: <dir>/<sessionId>/subagents/agent-<agentId>.jsonl', () => {
    expect(subagentTranscriptPath('/h/.claude/projects/-w/0e000023-0000-4000-8000-000000000000.jsonl', AGENT)).toBe(
      `/h/.claude/projects/-w/0e000023-0000-4000-8000-000000000000/subagents/agent-${AGENT}.jsonl`,
    );
  });

  it('takes only ids that cannot leave the directory', () => {
    expect(isValidAgentId(AGENT)).toBe(true);
    for (const bad of ['', '../x', 'a/b', 'a.b', 'x'.repeat(65), 42, null]) expect(isValidAgentId(bad)).toBe(false);
    expect(() => subagentTranscriptPath('/a/s.jsonl', '../../etc/passwd')).toThrow();
  });
});

describe('readSubagentTranscript', () => {
  it('reads the agent\'s conversation — its prompt, tool calls, results, text — and drops the CLI\'s bookkeeping', () => {
    const file = tmpFile();
    fs.writeFileSync(file, lines([prompt('List /tmp'), ...bookkeeping(), toolCall('t1', 'ls /tmp'), toolResult('t1', 'a\nb'), ...bookkeeping(), reply('bg finished')]));

    const read = readSubagentTranscript(file, null);

    expect(read).toMatchObject({ reset: true, trimmed: false, found: true, next: fs.statSync(file).size });
    expect(read.events.map((e) => e.type)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(read.events[0].message).toEqual({ role: 'user', content: 'List /tmp' });
    expect((read.events[1].message as { content: Array<{ id: string }> }).content[0].id).toBe('t1');
    expect(read.events[3].message).toMatchObject({ content: [{ type: 'text', text: 'bg finished' }] });
  });

  it('follows a running agent: a read from `next` returns only what was appended since', () => {
    const file = tmpFile();
    fs.writeFileSync(file, lines([prompt('go'), toolCall('t1', 'sleep 8')]));
    const first = readSubagentTranscript(file, null);
    expect(first.events).toHaveLength(2);

    expect(readSubagentTranscript(file, first.next)).toMatchObject({ events: [], next: first.next, reset: false });

    fs.appendFileSync(file, lines([toolResult('t1', ''), ...bookkeeping(), reply('done')]));
    const second = readSubagentTranscript(file, first.next);
    expect(second.reset).toBe(false);
    expect(second.events.map((e) => e.type)).toEqual(['user', 'assistant']);
    expect(second.next).toBe(fs.statSync(file).size);
  });

  it('leaves a line the CLI is still writing for the next read', () => {
    const file = tmpFile();
    const whole = lines([prompt('go')]);
    const next = JSON.stringify(reply('half written'));
    fs.writeFileSync(file, whole + next.slice(0, 20));

    const first = readSubagentTranscript(file, null);
    expect(first.events).toHaveLength(1);
    expect(first.next).toBe(Buffer.byteLength(whole));

    fs.appendFileSync(file, next.slice(20) + '\n');
    const second = readSubagentTranscript(file, first.next);
    expect(second.events.map((e) => (e.message as { content: Array<{ text: string }> }).content[0].text)).toEqual(['half written']);
  });

  it('sends a fresh page to a reader whose offset does not address the file, or who is too far behind', () => {
    const file = tmpFile();
    fs.writeFileSync(file, lines([prompt('go'), reply('one'), reply('two')]));
    const size = fs.statSync(file).size;

    for (const after of [7, size + 100, -1, 1.5]) {
      const read = readSubagentTranscript(file, after);
      expect(read.reset).toBe(true);
      expect(read.events).toHaveLength(3);
    }
    expect(readSubagentTranscript(file, 0, { maxCatchUpBytes: 10 })).toMatchObject({ reset: true, next: size });
    expect(readSubagentTranscript(file, 0).reset).toBe(false);
  });

  it('keeps the newest work of a long agent inside the page budget, and says older work was left out', () => {
    const file = tmpFile();
    const records: object[] = [prompt('long job')];
    for (let i = 0; i < 40; i++) records.push(toolCall(`t${i}`, `step ${i} ${'z'.repeat(400)}`), toolResult(`t${i}`, 'ok'));
    records.push(reply('the end'));
    fs.writeFileSync(file, lines(records));

    const read = readSubagentTranscript(file, null, { maxBytes: 4000 });

    expect(read.trimmed).toBe(true);
    expect(read.events.length).toBeLessThan(records.length);
    expect(read.events[read.events.length - 1].message).toMatchObject({ content: [{ text: 'the end' }] });
    expect(JSON.stringify(read.events).length).toBeLessThan(4000);
  });

  it('reads an agent whose file is not written yet as an empty conversation, from its start', () => {
    const file = tmpFile();
    expect(readSubagentTranscript(file, null)).toEqual({ events: [], next: 0, reset: true, trimmed: false, found: false });
    expect(readSubagentTranscript(file, 0)).toEqual({ events: [], next: 0, reset: false, trimmed: false, found: false });

    fs.writeFileSync(file, lines([prompt('go')]));
    expect(readSubagentTranscript(file, 0)).toMatchObject({ reset: false, found: true, events: [{ type: 'user' }] });
  });
});
