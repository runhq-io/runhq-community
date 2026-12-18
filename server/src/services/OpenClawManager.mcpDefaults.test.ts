import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenClawManager } from './OpenClawManager.js';

const dirs: string[] = [];
const manager = (defaultMcpServers?: Record<string, { command: string; args: string[]; enabled: boolean }>) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'openclaw-mcp-'));
  dirs.push(dataDir);
  return new OpenClawManager({ dataDir, basePort: 18789, maxAgents: 1, defaultMcpServers });
};
const written = (m: OpenClawManager, agentId: string) =>
  JSON.parse(readFileSync(join(m.getAgentDataDir(agentId), 'mcp.json'), 'utf8')).mcpServers;

afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('OpenClawManager — the MCP servers an agent gets', () => {
  it('gets none by default: an edition without defaults (Community) adds no server', async () => {
    const m = manager();
    await m.writeMCPConfig('a1');
    expect(written(m, 'a1')).toEqual({});
  });

  it("gets the edition's defaults when its own config names none, and only its own when it does", async () => {
    const m = manager({ tools: { command: 'npx', args: ['some-mcp-server'], enabled: true } });
    await m.writeMCPConfig('a1');
    expect(Object.keys(written(m, 'a1'))).toEqual(['tools']);
    await m.writeMCPConfig('a2', { servers: { mine: { command: 'node', args: ['x.js'], enabled: true } } } as never);
    expect(Object.keys(written(m, 'a2'))).toEqual(['mine']);
  });
});
