import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ClaudeConversationStore } from './claudeConversationStore.js';
import { jobClaudeSessionId } from './jobSession.js';
import { projectSlug } from './transcriptPaths.js';

const TASK = 'e0000039-5faf-4de1-a3d0-c9e07b52d67a';
const SID = jobClaudeSessionId(TASK);

let tmp: string;
const roots: string[] = [];

function writeTranscript(root: string, cwd: string, sessionId: string, body = '{"type":"user"}\n'): void {
  const dir = path.join(root, projectSlug(cwd));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), body);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-conv-'));
  roots.length = 0;
  roots.push(path.join(tmp, 'owner', '.claude', 'projects'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const store = () => new ClaudeConversationStore({ projectRoots: () => [...roots] });

describe('ClaudeConversationStore', () => {
  it('resolves nothing when the CLI has no conversation for the task', () => {
    // The whole bug: a marker file said "this job has a conversation" while the
    // CLI's store had none, so the relaunch ran `claude --resume <id>` and died
    // with "No conversation found with session ID".
    expect(store().resolve(TASK, '/work/ticket-e0000039')).toBeNull();
  });

  it('resolves the task\'s pinned id once the CLI has written that conversation', () => {
    writeTranscript(roots[0]!, '/work/ticket-e0000039', SID);
    expect(store().resolve(TASK, '/work/ticket-e0000039')).toBe(SID);
  });

  it('finds the conversation even when it was started in another directory', () => {
    // A job's coder may have run in the shared checkout before the worktree
    // existed; the CLI resumes by id across projects, so we must too.
    writeTranscript(roots[0]!, '/somewhere/else', SID);
    expect(store().resolve(TASK, '/work/ticket-e0000039')).toBe(SID);
  });

  it('finds a confined coder\'s conversation in its per-agent home', () => {
    const agentRoot = path.join(tmp, 'coder-homes', 'agent_1', '.claude', 'projects');
    roots.push(agentRoot);
    writeTranscript(agentRoot, '/work/ticket-e0000039', SID);
    expect(store().resolve(TASK, '/work/ticket-e0000039')).toBe(SID);
  });

  it('enumerates roots per lookup, so a home created later is still scanned', () => {
    const s = store();
    const agentRoot = path.join(tmp, 'coder-homes', 'agent_late', '.claude', 'projects');
    expect(s.resolve(TASK, '/work/x')).toBeNull();

    roots.push(agentRoot);
    writeTranscript(agentRoot, '/work/x', SID);
    expect(s.resolve(TASK, '/work/x')).toBe(SID);
  });

  it('treats an empty transcript as no conversation', () => {
    // `claude --session-id <id>` that exits before its first model turn writes
    // nothing resumable (verified on 2.1.273); a zero-byte file is the same.
    writeTranscript(roots[0]!, '/work/x', SID, '');
    expect(store().resolve(TASK, '/work/x')).toBeNull();
  });

  it('resolves without a cwd hint', () => {
    writeTranscript(roots[0]!, '/work/x', SID);
    expect(store().resolve(TASK, undefined)).toBe(SID);
  });

  it('survives a root that does not exist', () => {
    roots.push(path.join(tmp, 'not-there', '.claude', 'projects'));
    writeTranscript(roots[0]!, '/work/x', SID);
    expect(store().resolve(TASK, '/work/x')).toBe(SID);
  });

  it('does not resolve another task\'s conversation', () => {
    writeTranscript(roots[0]!, '/work/x', jobClaudeSessionId('some-other-task'));
    expect(store().resolve(TASK, '/work/x')).toBeNull();
  });

  describe('locate — the file a resume reads from', () => {
    // A relaunch decides start-vs-resume on this answer AND replays the chat's
    // history from the file it names: one lookup, so the two cannot disagree.
    it('names the transcript under the cwd hint when it is there', () => {
      writeTranscript(roots[0]!, '/work/ticket-e0000039', SID);
      expect(store().locate(SID, '/work/ticket-e0000039')).toBe(
        path.join(roots[0]!, projectSlug('/work/ticket-e0000039'), `${SID}.jsonl`),
      );
    });

    it('names the transcript filed under another directory when the hint misses', () => {
      writeTranscript(roots[0]!, '/somewhere/else', SID);
      expect(store().locate(SID, '/work/ticket-e0000039')).toBe(
        path.join(roots[0]!, projectSlug('/somewhere/else'), `${SID}.jsonl`),
      );
    });

    it('is null when the CLI holds no such conversation, and for a non-UUID id', () => {
      expect(store().locate(SID, '/work/ticket-e0000039')).toBeNull();
      expect(store().locate('task:not-a-uuid', '/work/ticket-e0000039')).toBeNull();
    });
  });
});
