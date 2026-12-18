/**
 * One-time migration: append the autonomous finish-up instructions (commit →
 * push → `runhq ready-for-review`) as visible text to stored workflow graphs
 * that contain a Worktree node.
 *
 * The Worktree node executor used to inject those instructions into
 * `$job.allTaskDetails` invisibly at run time. The injection was removed —
 * the instructions are template content in the Terminal command now — so
 * snapshotted graphs (agent_workflows / job_workflows) must be rewritten once
 * or existing autonomous agents would finish a task and never push or signal
 * ready. Gated on `PRAGMA user_version` (v3) so it runs exactly once: a user
 * who deliberately deletes the instructions afterwards never has them
 * re-appended. The graph transformation itself is unit-tested in
 * workflow/migrateWorktreeInstructions.test.ts; this file tests the DB sweep.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb } from './index.js';
import { AUTONOMOUS_FINISH_SENTINEL } from '../workflow/templates.js';

let tmpDir: string;
let dbPath: string;

const OLD_CODEX_CMD = 'codex --sandbox danger-full-access --ask-for-approval never {{$job.allTaskDetails}}';

function makeDefinition(opts: { worktree: boolean; command: string }): string {
  const nodes: unknown[] = [
    { id: 'trg_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'term_1', type: 'terminal', position: { x: 2, y: 0 }, data: { terminalId: 'terminal_1', command: opts.command } },
  ];
  if (opts.worktree) {
    nodes.push({ id: 'wt_1', type: 'worktree', position: { x: 1, y: 0 }, data: { label: 'Branch + worktree' } });
  }
  return JSON.stringify({ nodes, edges: [] });
}

function insertAgentWorkflow(id: string, definition: string) {
  const raw = new Database(dbPath);
  // Fixture shortcut: better-sqlite3 enforces foreign keys by default, but
  // materializing a full agent_entities parent row is irrelevant to what this
  // suite tests (the definition sweep reads/writes agent_workflows only).
  raw.pragma('foreign_keys = OFF');
  raw.prepare(
    'INSERT INTO agent_workflows (id, agent_id, version, definition, created_at, updated_at) VALUES (?, ?, 1, ?, 0, 0)',
  ).run(id, `agent_${id}`, definition);
  raw.close();
}

function readDefinition(id: string): string {
  const raw = new Database(dbPath);
  const row = raw.prepare('SELECT definition FROM agent_workflows WHERE id = ?').get(id) as { definition: string };
  raw.close();
  return row.definition;
}

function commandOf(definitionJson: string): string {
  const def = JSON.parse(definitionJson) as { nodes: Array<{ type: string; data: { command?: string } }> };
  return def.nodes.find(n => n.type === 'terminal')!.data.command!;
}

function setUserVersion(version: number) {
  const raw = new Database(dbPath);
  raw.pragma(`user_version = ${version}`);
  raw.close();
}

describe('worktree finish-up instructions one-time graph rewrite', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'worktree-instr-migration-'));
    dbPath = join(tmpDir, 'test.db');
    initDb({ path: dbPath });
    closeDb();
  });

  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rewrites worktree-backed graphs that relied on the removed runtime injection', () => {
    insertAgentWorkflow('wf_old', makeDefinition({ worktree: true, command: OLD_CODEX_CMD }));
    setUserVersion(2); // pretend the DB pre-dates this migration

    initDb({ path: dbPath });
    closeDb();

    const command = commandOf(readDefinition('wf_old'));
    expect(command).toContain(AUTONOMOUS_FINISH_SENTINEL);
    expect(command).toContain('runhq ready-for-review');
    // The fragment concatenates into the prompt argument — directly adjacent.
    expect(command).toContain("{{$job.allTaskDetails}}'");
  });

  it('leaves graphs without a worktree node untouched', () => {
    const def = makeDefinition({ worktree: false, command: OLD_CODEX_CMD });
    insertAgentWorkflow('wf_plain', def);
    setUserVersion(2);

    initDb({ path: dbPath });
    closeDb();

    const migrated = readDefinition('wf_plain');
    // This step gives such a graph nothing; the base-coder rewrite (10) later
    // gives it the worktree-aware finish-up instead — never the autonomous one.
    expect(commandOf(migrated)).not.toContain(AUTONOMOUS_FINISH_SENTINEL);
  });

  it('runs exactly once: instructions deleted by the user are never re-appended', () => {
    insertAgentWorkflow('wf_edited', makeDefinition({ worktree: true, command: OLD_CODEX_CMD }));
    setUserVersion(2);
    initDb({ path: dbPath });
    closeDb();

    // The user deliberately strips the finish-up policy from the command…
    const stripped = makeDefinition({ worktree: true, command: OLD_CODEX_CMD });
    const raw = new Database(dbPath);
    raw.prepare('UPDATE agent_workflows SET definition = ? WHERE id = ?').run(stripped, 'wf_edited');
    raw.close();

    // …and the next boot (user_version already 3) must respect that.
    initDb({ path: dbPath });
    closeDb();

    expect(readDefinition('wf_edited')).toBe(stripped);
  });
});
