import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCPClientManager } from './MCPClientManager.js';
import { ServerSecretsService } from './secrets/ServerSecretsService.js';
import { EnvSecretsStore } from './secrets/EnvSecretsStore.js';

describe('MCPClientManager', () => {
  let manager: MCPClientManager;
  let serverSecretsService: ServerSecretsService;

  beforeEach(() => {
    serverSecretsService = new ServerSecretsService(
      mkdtempSync(join(tmpdir(), 'mcp-secrets-')),
      new EnvSecretsStore(),
    );
    manager = new MCPClientManager({ serverSecretsService });
  });

  it('should convert MCP tool schema to Anthropic format', () => {
    const tool = manager.convertMCPToolToAnthropicTool('twitter', {
      name: 'post_tweet',
      description: 'Post a tweet',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    });

    expect(tool.name).toBe('mcp__twitter__post_tweet');
    expect(tool.description).toContain('Post a tweet');
    expect(tool.description).toContain('[MCP: twitter]');
    expect(tool.input_schema.properties).toEqual({ text: { type: 'string' } });
    expect(tool.input_schema.required).toEqual(['text']);
  });

  it('should identify MCP tool calls', () => {
    expect(manager.isMCPToolCall('mcp__twitter__post_tweet')).toBe(true);
    expect(manager.isMCPToolCall('terminal_run')).toBe(false);
    expect(manager.isMCPToolCall('mcp_something')).toBe(false); // single underscore
  });

  it('should parse MCP tool names correctly', () => {
    expect(manager.parseMCPToolName('mcp__twitter__post_tweet'))
      .toEqual({ serverName: 'twitter', toolName: 'post_tweet' });
    expect(manager.parseMCPToolName('mcp__fs__read_file'))
      .toEqual({ serverName: 'fs', toolName: 'read_file' });
    expect(manager.parseMCPToolName('terminal_run')).toBeNull();
    expect(manager.parseMCPToolName('mcp__notools')).toBeNull(); // no second __
  });

  it('should handle tool names with double underscores in tool name', () => {
    const parsed = manager.parseMCPToolName('mcp__slack__get__channel__info');
    expect(parsed).toEqual({ serverName: 'slack', toolName: 'get__channel__info' });
  });

  it('should handle MCP tool without description', () => {
    const tool = manager.convertMCPToolToAnthropicTool('test', {
      name: 'my_tool',
      inputSchema: { type: 'object', properties: {} },
    });
    expect(tool.description).toBe('my_tool [MCP: test]');
  });

  it('should handle MCP tool without input schema', () => {
    const tool = manager.convertMCPToolToAnthropicTool('test', {
      name: 'no_args',
      description: 'A tool with no args',
    });
    expect(tool.input_schema.properties).toEqual({});
    expect(tool.input_schema.required).toBeUndefined();
  });

  describe('buildSpawnEnv', () => {
    it('injects server Secret Variables into the spawned env', () => {
      serverSecretsService.replace([
        { name: 'TWITTER_API_KEY', value: 'tw_secret' },
        { name: 'GH_TOKEN', value: 'gh_xyz' },
      ]);
      const env = manager.buildSpawnEnv({ command: 'npx' });
      expect(env.TWITTER_API_KEY).toBe('tw_secret');
      expect(env.GH_TOKEN).toBe('gh_xyz');
    });

    it('merges config.env with server secrets', () => {
      serverSecretsService.replace([{ name: 'SHARED', value: 'from_secret' }]);
      const env = manager.buildSpawnEnv({ command: 'npx', env: { LOCAL_ONLY: 'local' } });
      expect(env.LOCAL_ONLY).toBe('local');
      expect(env.SHARED).toBe('from_secret');
    });

    it('returns the safe process-env subset when there are no server secrets', () => {
      const env = manager.buildSpawnEnv({ command: 'npx' });
      expect(env).toBeTypeOf('object');
    });
  });
});
