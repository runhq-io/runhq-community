/**
 * One-time migration (user_version 10): give the base coder graphs that predate
 * the worktree-aware finish-up their "commit → push → `runhq ready-for-review`"
 * text.
 *
 * Definitions are snapshotted per agent at creation (and per job at fork), so a
 * workspace whose "claude coder" was seeded before the worktree-aware finish-up still
 * kicks off `claude {{$job.allTaskDetails}}` with nothing after it. Migration 3
 * only rewrote graphs that contain a Worktree node (the autonomous ones); the
 * base templates have none — their worktree is provisioned per task — so they
 * were never touched, and every later migration (5–9) keeps the prompt
 * byte-for-byte. Such a coder gets a worktree on a `ticket-` branch, does the
 * work, and stops at "I haven't committed this; tell me if you want a commit and
 * PR" — no push, no ready-for-review, no PR, the job never reaches merge-ready
 * unless someone asks by hand. The transformation is unit-tested in
 * workflow/migrateCoderFinishUp.test.ts; this file runs the boot path on the
 * graphs as they were actually stored.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, LATEST_USER_VERSION } from './index.js';
import { promptFromClaudeKickoff } from '../services/claudeSessions/jobClaudeLaunchSpec.js';
import { promptFromCodexKickoff } from '../workflow/codexKickoff.js';
import { WORKTREE_AWARE_FINISH_INSTRUCTIONS } from '../workflow/templates.js';
import { addBrowserNoteToLaunches, noteLaunches } from '../workflow/migrateBrowserNote.js';
// Booting to the latest also runs migration 15, which gives every launch the browser note (migrateBrowserNote.ts).
const withNote = (command: string): string => noteLaunches(command) ?? command;
const afterLatest = (definitionJson: string): string => addBrowserNoteToLaunches(definitionJson) ?? definitionJson;


let tmpDir: string;
let dbPath: string;

/** The claude-code template's Terminal command as seeded before the worktree-aware finish-up. */
const MAY_CLAUDE_KICKOFF =
  'mkdir -p ~/.claude-sessions; M=~/.claude-sessions/{{$job.taskId}}; if pgrep -f "claude .*task:{{$job.taskId}}" >/dev/null 2>&1; ' +
  'then echo "claude session already active for task {{$job.taskId}}"; elif [ -f "$M" ]; then claude --resume task:{{$job.taskId}} --dangerously-skip-permissions; ' +
  'else touch "$M"; claude {{$job.allTaskDetails}} --name task:{{$job.taskId}} --dangerously-skip-permissions; fi';
/** The codex template's Terminal command as seeded before the worktree-aware finish-up. */
const MAY_CODEX_KICKOFF = 'codex --sandbox danger-full-access --ask-for-approval never {{$job.allTaskDetails}}';

function definition(command: string): string {
  return JSON.stringify({
    nodes: [
      { id: 'trg_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: 'term_1', type: 'terminal', position: { x: 1, y: 0 }, data: { terminalId: 'terminal_1', command } },
    ],
    edges: [{ id: 'e1', source: 'trg_1', target: 'term_1' }],
  });
}

function raw<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  db.pragma('foreign_keys = OFF');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const insertAgent = (id: string, def: string) =>
  raw((db) => db.prepare('INSERT INTO agent_workflows (id, agent_id, version, definition, created_at, updated_at) VALUES (?, ?, 1, ?, 0, 0)').run(id, `agent_${id}`, def));
const insertJob = (id: string, def: string) =>
  raw((db) => db.prepare('INSERT INTO job_workflows (id, job_id, agent_id, definition, forked_from_version, forked_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, 0)').run(id, `job_${id}`, `agent_${id}`, def));
const readDef = (table: 'agent_workflows' | 'job_workflows', id: string) =>
  raw((db) => (db.prepare(`SELECT definition FROM ${table} WHERE id = ?`).get(id) as { definition: string }).definition);
const terminalCommand = (def: string) =>
  (JSON.parse(def) as { nodes: Array<{ type: string; data: { command?: string } }> }).nodes.find((n) => n.type === 'terminal')!.data.command!;
const setUserVersion = (v: number) => raw((db) => db.pragma(`user_version = ${v}`));
const boot = () => { initDb({ path: dbPath }); closeDb(); };

/** The prompt text the finish-up must end up in (shell quoting resolved). */
const FINISH = WORKTREE_AWARE_FINISH_INSTRUCTIONS;

describe('coder finish-up one-time graph rewrite (user_version 10)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'coder-finish-up-'));
    dbPath = join(tmpDir, 'test.db');
    boot();
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('a May-seeded claude coder, through EVERY boot migration, kicks off with the finish-up in its prompt', () => {
    insertAgent('claude', definition(MAY_CLAUDE_KICKOFF));
    insertJob('claude', definition(MAY_CLAUDE_KICKOFF));
    setUserVersion(0); // a database that has never run the one-time migrations
    boot();

    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const prompt = promptFromClaudeKickoff(terminalCommand(readDef(table, 'claude')));
      expect(prompt).toBe('{{$job.allTaskDetails}}' + FINISH);
    }
    expect(raw((db) => db.pragma('user_version', { simple: true }))).toBe(LATEST_USER_VERSION);
  });

  it('a May-seeded codex coder gets the same finish-up', () => {
    insertAgent('codex', definition(MAY_CODEX_KICKOFF));
    setUserVersion(0);
    boot();
    expect(promptFromCodexKickoff(terminalCommand(readDef('agent_workflows', 'codex'))))
      .toBe('{{$job.allTaskDetails}}' + FINISH);
  });

  it('leaves a graph that already tells its coder how to finish byte-for-byte alone', () => {
    const edited = definition(MAY_CLAUDE_KICKOFF.replace('{{$job.allTaskDetails}}', "{{$job.allTaskDetails}}' When done, commit and run runhq ready-for-review.'"));
    insertAgent('edited', edited);
    setUserVersion(9);
    boot();
    expect(readDef('agent_workflows', 'edited')).toBe(afterLatest(edited));
  });

  it('runs exactly once: a user who later deletes the finish-up does not get it back', () => {
    insertAgent('once', definition(MAY_CLAUDE_KICKOFF));
    setUserVersion(9);
    boot();
    const stripped = definition(MAY_CLAUDE_KICKOFF);
    raw((db) => db.prepare('UPDATE agent_workflows SET definition = ? WHERE id = ?').run(stripped, 'once'));
    boot();
    expect(readDef('agent_workflows', 'once')).toBe(stripped);
  });
});
