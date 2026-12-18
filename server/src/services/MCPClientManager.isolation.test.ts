import { describe, it, expect, afterEach } from 'vitest';
import { MCPClientManager } from './MCPClientManager.js';
import { registerIsolation } from './principals/isolationRegistry.js';
import type { ServerSecretsService } from './secrets/ServerSecretsService.js';

const secrets = { asEnv: () => ({ OP_SECRET: 's' }) } as unknown as ServerSecretsService;

afterEach(() => registerIsolation(null));

describe('MCPClientManager.resolveSpawn under Isolate jobs', () => {
  const mgr = new MCPClientManager({ serverSecretsService: secrets });
  const config = { command: 'npx', args: ['example-mcp-server'], enabled: true };

  it('off: spawns the configured command directly (operator secrets included)', () => {
    const got = mgr.resolveSpawn('agent1', 'sales', config as any);
    expect(got.command).toBe('npx');
    expect(got.args).toEqual(['example-mcp-server']);
    expect(got.env.OP_SECRET).toBe('s');
  });

  it('on: routes the spawn through a per-integration tool principal, never the raw command as-is', () => {
    let gotPrincipal: unknown;
    registerIsolation({
      active: () => true,
      homeFor: () => '/home/x',
      accountFor: () => ({ uid: 300000, gid: 300000 }),
      git: () => null,
      launch: (req) => {
        gotPrincipal = req.principal;
        return { command: '/usr/bin/setpriv', args: ['--reuid=300000', '--', req.command, ...req.args], env: { HOME: '/t', MCP: '1' } };
      },
    });
    const got = mgr.resolveSpawn('agent1', 'sales', config as any);
    expect(got.command).toBe('/usr/bin/setpriv'); // the isolated wrapper, not `npx`
    expect(got.args).toContain('npx');
    expect(gotPrincipal).toMatchObject({ kind: 'tool' });
  });
});
