/**
 * One-time migration (user_version 12): autonomous coder graphs stop telling a
 * member's own job that a customer reads it. Their say/milestone policy becomes
 * `{{$job.liveChatInstructions}}`, chosen per job from its ticket — see
 * workflow/migrateLiveChatInstructions.ts for why and for the exact-text scope.
 * This file runs the boot path on graphs shaped as the autonomous templates
 * stored them.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, LATEST_USER_VERSION } from './index.js';
import { buildClaudeKickoffCommand, buildCodexKickoffCommand, getTemplate } from '../workflow/templates.js';
import { SHIPPED_AUTONOMOUS_FINISH } from '../workflow/migrateLiveChatInstructions.js';
import { shellQuote } from '../utils/shellQuoting.js';

let tmpDir: string;
let dbPath: string;

interface TerminalData { command: string; liveCoder?: { kind: string; chatPrompt?: string } }

/** An autonomous graph as stored before the policy depended on the ticket. */
function shippedDefinition(kind: 'claude' | 'codex'): string {
  const data: TerminalData = kind === 'claude'
    ? {
        command: buildClaudeKickoffCommand('{{$job.allTaskDetails}}' + SHIPPED_AUTONOMOUS_FINISH),
        liveCoder: { kind: 'claude', chatPrompt: '{{$job.allTaskDetails}}' + SHIPPED_AUTONOMOUS_FINISH },
      }
    : {
        command: buildCodexKickoffCommand(shellQuote(SHIPPED_AUTONOMOUS_FINISH)),
        liveCoder: { kind: 'codex', chatPrompt: '{{$job.allTaskDetails}}' + SHIPPED_AUTONOMOUS_FINISH },
      };
  return JSON.stringify({
    nodes: [
      { id: 'trg_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: 'term_1', type: 'terminal', position: { x: 1, y: 0 }, data: { terminalId: 'terminal_1', ...data } },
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
const terminalData = (nodes: Array<{ type: string; data: unknown }>) =>
  nodes.find((n) => n.type === 'terminal')!.data as TerminalData;
const storedTerminal = (def: string) => terminalData((JSON.parse(def) as { nodes: Array<{ type: string; data: unknown }> }).nodes);
const setUserVersion = (v: number) => raw((db) => db.pragma(`user_version = ${v}`));
const boot = () => { initDb({ path: dbPath }); closeDb(); };

describe('autonomous live-chat policy one-time graph rewrite (user_version 12)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'live-chat-policy-'));
    dbPath = join(tmpDir, 'test.db');
    boot();
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([['claude', 'claude-code-widget'], ['codex', 'codex-widget']] as const)(
    'a stored %s autonomous coder ends up telling its coder exactly what a fresh %s does',
    (kind, templateId) => {
      insertAgent(kind, shippedDefinition(kind));
      insertJob(kind, shippedDefinition(kind));
      setUserVersion(11);
      boot();

      const fresh = terminalData(getTemplate(templateId).graph.nodes as Array<{ type: string; data: unknown }>);
      for (const table of ['agent_workflows', 'job_workflows'] as const) {
        const stored = storedTerminal(readDef(table, kind));
        expect(stored.command).toBe(fresh.command);
        expect(stored.liveCoder?.chatPrompt).toBe(fresh.liveCoder?.chatPrompt);
      }
      expect(raw((db) => db.pragma('user_version', { simple: true }))).toBe(LATEST_USER_VERSION);
    },
  );

  it('leaves a policy the user rewrote byte-for-byte alone', () => {
    const edited = shippedDefinition('claude').split('Post FREQUENT, SHORT').join('Post OCCASIONAL');
    insertAgent('edited', edited);
    setUserVersion(11);
    boot();
    expect(readDef('agent_workflows', 'edited')).toBe(edited);
  });

  it('runs exactly once: a user who later restores the old text keeps it', () => {
    insertAgent('once', shippedDefinition('claude'));
    setUserVersion(11);
    boot();
    raw((db) => db.prepare('UPDATE agent_workflows SET definition = ? WHERE id = ?').run(shippedDefinition('claude'), 'once'));
    boot();
    expect(readDef('agent_workflows', 'once')).toBe(shippedDefinition('claude'));
  });
});
