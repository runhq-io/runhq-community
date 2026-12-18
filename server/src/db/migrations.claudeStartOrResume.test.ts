/**
 * One-time migration (user_version 9): let existing claude graphs START the
 * conversation they cannot resume.
 *
 * Definitions are snapshotted per agent and per job, so the template fix alone
 * reaches nobody who already has a graph: their stored kickoff still branches on
 * the marker file `~/.claude-sessions/<taskId>`, which the kickoff `touch`ed
 * BEFORE launching claude and which therefore outlives a conversation that was
 * never written. Those jobs run `claude --resume <pinned id>`, get "No
 * conversation found with session ID: <id>" (exit 1) and start no coder, for
 * good. The transformation is unit-tested in
 * workflow/migrateClaudeStartOrResume.test.ts; this file tests that the boot
 * path applies it to existing rows, once.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, LATEST_USER_VERSION } from './index.js';
import { addBrowserNoteToLaunches, noteLaunches } from '../workflow/migrateBrowserNote.js';
// Booting to the latest also runs migration 15, which gives every launch the browser note (migrateBrowserNote.ts).
const withNote = (command: string): string => noteLaunches(command) ?? command;
const afterLatest = (definitionJson: string): string => addBrowserNoteToLaunches(definitionJson) ?? definitionJson;


let tmpDir: string;
let dbPath: string;

/** The command stored for a job whose Run button was dead. */
const MARKER_KICKOFF =
  'mkdir -p ~/.claude-sessions; M=~/.claude-sessions/{{$job.taskId}}; ' +
  'if pgrep -f "claude .*task:{{$job.taskId}}" >/dev/null 2>&1; ' +
  'then echo "claude session already active for task {{$job.taskId}}"; ' +
  'elif [ -f "$M" ]; then claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}} --dangerously-skip-permissions; ' +
  "else touch \"$M\"; claude --session-id {{$job.claudeSessionId}} {{$job.allTaskDetails}}' my own finish-up text' " +
  '--name task:{{$job.taskId}} --dangerously-skip-permissions; fi';
const UNGUARDED_LIVE =
  'claude --resume {{$job.claudeSessionId}} --name task:{{$job.taskId}} {{$trigger.message}} --dangerously-skip-permissions';
// Carries a finish-up so the later coder-finish-up rewrite (10) has nothing to add either.
const CODEX_CMD =
  'S={{$coder.sessionId}}; if [ -n "$S" ]; then codex resume "$S"; else codex {{$job.allTaskDetails}}\' then runhq ready-for-review\'\nfi';

function definition(command: string, liveCommand?: string): string {
  const nodes: unknown[] = [
    { id: 'trg_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'term_1', type: 'terminal', position: { x: 2, y: 0 }, data: { terminalId: 'terminal_1', command, liveCoder: { kind: 'claude' } } },
  ];
  if (liveCommand) {
    nodes.push({ id: 'lc_1', type: 'live-coder', position: { x: 3, y: 0 }, data: { kind: 'claude', terminalId: 'terminal_1', command: liveCommand } });
  }
  return JSON.stringify({ nodes, edges: [] });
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
const commandOf = (def: string, type: 'terminal' | 'live-coder') =>
  (JSON.parse(def) as { nodes: Array<{ type: string; data: { command?: string } }> }).nodes.find((n) => n.type === type)!.data.command!;
const setUserVersion = (v: number) => raw((db) => db.pragma(`user_version = ${v}`));

describe('claude start-or-resume one-time graph rewrite (user_version 9)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'claude-start-or-resume-'));
    dbPath = join(tmpDir, 'test.db');
    initDb({ path: dbPath });
    closeDb();
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('takes the marker away in agent masters AND job snapshots, keeping user edits', () => {
    insertAgent('a1', definition(MARKER_KICKOFF, UNGUARDED_LIVE));
    insertJob('j1', definition(MARKER_KICKOFF));
    setUserVersion(8); // a database from before this migration
    initDb({ path: dbPath });
    closeDb();

    for (const [table, id] of [['agent_workflows', 'a1'], ['job_workflows', 'j1']] as const) {
      const cmd = commandOf(readDef(table, id), 'terminal');
      expect(cmd).not.toContain('.claude-sessions');
      expect(cmd).not.toContain('$M');
      expect(cmd).toContain("elif [ -n '{{$coder.sessionId}}' ]; then claude --resume {{$job.claudeSessionId}}");
      expect(cmd).toContain('claude --session-id {{$job.claudeSessionId}} {{$job.allTaskDetails}}');
      expect(cmd).toContain("' my own finish-up text'"); // the user's edit survives
      expect(cmd).toContain('pgrep -f "claude .*task:{{$job.taskId}}"');
    }
    expect(commandOf(readDef('agent_workflows', 'a1'), 'live-coder'))
      .toBe(withNote(`if [ -n '{{$coder.sessionId}}' ]; then ${UNGUARDED_LIVE}; else ${UNGUARDED_LIVE.replace('--resume', '--session-id')}\nfi`));
    expect(raw((db) => db.pragma('user_version', { simple: true }))).toBe(LATEST_USER_VERSION);
  });

  it('leaves codex graphs byte-for-byte alone', () => {
    const codex = definition(CODEX_CMD);
    insertAgent('codex', codex);
    setUserVersion(8);
    initDb({ path: dbPath });
    closeDb();
    expect(readDef('agent_workflows', 'codex')).toBe(codex);
  });

  it('runs exactly once: a user who puts the old form back is not re-migrated', () => {
    insertAgent('edited', definition(MARKER_KICKOFF));
    setUserVersion(8);
    initDb({ path: dbPath });
    closeDb();
    const restored = definition(MARKER_KICKOFF);
    raw((db) => db.prepare('UPDATE agent_workflows SET definition = ? WHERE id = ?').run(restored, 'edited'));
    initDb({ path: dbPath });
    closeDb();
    expect(readDef('agent_workflows', 'edited')).toBe(restored);
  });
});
