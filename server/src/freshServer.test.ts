import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { startServer, type RunHQServer } from './server.js';
import { createTestEdition } from './edition/testing/testEdition.js';
import type { ServerEdition } from './edition/serverEdition.js';
import { ProjectService } from './services/TankService.js';
import { AgentEntityService } from './services/AgentEntityService.js';
import { ServerSettingsService } from './services/ServerSettingsService.js';
import { WorkflowService } from './workflow/service.js';
import { getTemplate } from './workflow/templates.js';

/** The test edition with a seed hook that records its calls. */
function seedingEdition(seed: () => void): ServerEdition {
  const base = createTestEdition();
  return { ...base, attach: (core) => ({ ...base.attach(core), seedFreshServer: seed }) };
}

// A fresh server starts with what its edition seeds (EditionRuntime.seedFreshServer)
// and, in every edition, the built-in coder jobs run on and the support agent.
describe('a fresh server', () => {
  let server: RunHQServer | null = null;
  let baseDir: string;
  let prevBaseDir: string | undefined;

  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-server-test-'));
    prevBaseDir = process.env.PROJECT_BASE_DIR;
    process.env.PROJECT_BASE_DIR = baseDir;
  });

  afterEach(async () => {
    if (server) { await server.close(); server = null; }
    if (prevBaseDir === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBaseDir;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  it('with no seed hook (Community) has no project and no starter files, only the built-in agents', async () => {
    server = await startServer({ serverId: 'ws_seed', port: 3197, databasePath: ':memory:' }, createTestEdition());
    expect(new ProjectService(server.db).list('ws_seed')).toEqual([]);
    expect(fs.readdirSync(baseDir)).toEqual([]);
    const workflowSvc = new WorkflowService(server.db);
    const agents = new AgentEntityService(server.db, workflowSvc).list('ws_seed');
    expect(agents.map((a) => a.name)).toEqual(['Claude Coder', 'Support']);
    const coder = agents.find((a) => a.name === 'Claude Coder')!;
    expect(new ServerSettingsService(server.db).getDefaultJobAgentId('ws_seed')).toBe(coder.id);
  });

  it('runs the edition\'s seed hook once, on a fresh server only', async () => {
    const seed = vi.fn();
    const dbPath = path.join(baseDir, 'fresh.db');
    server = await startServer({ serverId: 'ws_seed', port: 3196, databasePath: dbPath }, seedingEdition(seed));
    expect(seed).toHaveBeenCalledTimes(1);
    await server.close();
    server = null;
    // The built-in agents now exist: a restart is not a fresh server.
    server = await startServer({ serverId: 'ws_seed', port: 3196, databasePath: dbPath }, seedingEdition(seed));
    expect(seed).toHaveBeenCalledTimes(1);
  });

  it('seeds "Claude Coder" with terminal enabled and the claude-code workflow', async () => {
    server = await startServer({ serverId: 'ws_seed', port: 3198, databasePath: ':memory:' }, createTestEdition());

    const workflowSvc = new WorkflowService(server.db);
    const agentSvc = new AgentEntityService(server.db, workflowSvc);

    const agent = agentSvc.list('ws_seed').find(a => a.name === 'Claude Coder');
    expect(agent).toBeDefined();
    expect(agent!.runtime).toBe('peonbot');
    expect(agent!.enabledTools).toEqual(['terminal']);

    const wf = workflowSvc.getForAgent(agent!.id);
    expect(wf).not.toBeNull();
    const def = wf!.definition;

    const trigger = def.nodes.find(n => n.type === 'trigger');
    const terminal = def.nodes.find(n => n.type === 'terminal');
    expect(trigger).toBeDefined();
    expect((trigger!.data as any).kind).toBe('job-started');
    expect(terminal).toBeDefined();
    const command = (terminal!.data as any).command as string;
    // The seeded coder runs the shipped claude-code template's kickoff — the
    // one place that renders the job's launch spec (pinned session id, task
    // name, bypass mode) into the idempotent start-or-resume shell source.
    const shipped = getTemplate('claude-code').graph.nodes.find(n => n.type === 'terminal')!;
    expect(command).toBe((shipped.data as { command: string }).command);
    // Start-or-resume, decided by the engine's answer to "does this job's
    // conversation exist?" — NOT by a marker file, which used to say "resume"
    // for a conversation the CLI had never written and left the coder unable to
    // start at all ("No conversation found with session ID: …").
    expect(command).not.toContain('.claude-sessions');
    expect(command).toContain("[ -n '{{$coder.sessionId}}' ]");                  // the real question
    expect(command).toContain('claude --resume');                                // resume branch
    expect(command).toContain('claude --session-id');                            // start branch
    expect(command).toContain('{{$job.allTaskDetails}}');                        // the task details are the prompt
    expect(command).toContain('When you have finished implementing the change above:'); // finish-up prompt fragment
    expect(command).toContain('pgrep -f "claude .*task:{{$job.taskId}}"');      // already-running no-op guard
    // Launch node must NOT capture (interactive, long-lived launch).
    expect((terminal!.data as any).captureOutput).not.toBe(true);

    expect(def.edges).toContainEqual(expect.objectContaining({
      source: trigger!.id,
      target: terminal!.id,
    }));
  });
});
