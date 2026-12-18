import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeCodeSessionManager, type ClaudeChild } from './ClaudeCodeSessionManager.js';

class FakeChild extends EventEmitter implements ClaudeChild {
  pid = 4242;
  stdin = { write: () => true };
  get stdout() {
    return { on: () => undefined };
  }
  get stderr() {
    return { on: () => undefined };
  }
  kill(): boolean {
    return true;
  }
}

const SESSION = '11111111-2222-4333-8444-000000000001';
const AGENT = 'af18dfb12f95e0102';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(opts: { locate: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agent-transcript-'));
  dirs.push(dir);
  const file = path.join(dir, `${SESSION}.jsonl`);
  const mgr = new ClaudeCodeSessionManager({
    spawnFn: () => new FakeChild(),
    defaultCwd: '/work',
    newSessionId: () => SESSION,
    transcripts: opts.locate ? { locate: (id) => (id === SESSION ? file : null) } : undefined,
  });
  const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/work' });
  return { mgr, id, dir };
}

describe('ClaudeCodeSessionManager.getAgentTranscript', () => {
  it('reads the agent the CLI filed beside the session\'s transcript under its task id', () => {
    const { mgr, id, dir } = setup({ locate: true });
    const agentDir = path.join(dir, SESSION, 'subagents');
    fs.mkdirSync(agentDir, { recursive: true });
    const records = [
      { type: 'user', isSidechain: true, agentId: AGENT, uuid: 'u1', message: { role: 'user', content: 'List /tmp' } },
      { type: 'assistant', isSidechain: true, agentId: AGENT, uuid: 'u2', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls /tmp' } }] } },
    ];
    fs.writeFileSync(path.join(agentDir, `agent-${AGENT}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const read = mgr.getAgentTranscript(id, AGENT, null);

    expect(read?.kind).toBe('read');
    if (read?.kind !== 'read') return;
    expect(read.read.found).toBe(true);
    expect(read.read.events.map((e) => e.uuid)).toEqual(['u1', 'u2']);
    // Another agent of the session: not on file (yet).
    expect(mgr.getAgentTranscript(id, 'a0000000000000000', null)).toMatchObject({ kind: 'read', read: { found: false, events: [] } });
  });

  it('is unavailable when the session\'s own transcript cannot be found, and undefined for no session', () => {
    const { mgr, id } = setup({ locate: false });
    expect(mgr.getAgentTranscript(id, AGENT, null)).toEqual({ kind: 'unavailable' });
    expect(mgr.getAgentTranscript('nope', AGENT, null)).toBeUndefined();
  });

  it('refuses an id that is not an agent\'s', () => {
    const { mgr, id } = setup({ locate: true });
    expect(() => mgr.getAgentTranscript(id, '../../secrets', null)).toThrow('Not an agent id');
  });
});
