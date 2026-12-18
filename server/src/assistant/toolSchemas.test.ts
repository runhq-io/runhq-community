/**
 * Every tool the assistant advertises must be a valid JSON Schema of the
 * shape the Anthropic API accepts (`type: 'object'` root, `properties`,
 * optional `required` naming real properties) — a malformed schema fails
 * the WHOLE request, and the failure only shows up live. So the schemas are
 * compiled here with a real validator, and the navigate target is exercised
 * against the shapes the client resolver expects.
 */
import { buildModules } from './modules/index.js';
import { describe, it, expect } from 'vitest';
import { Ajv } from 'ajv';
import { ASSISTANT_CLIENT_TOOLS } from '@runhq/server-protocol';
import { AssistantToolRegistry, type AssistantWorkspaceReads } from './AssistantToolRegistry.js';
import { buildChatCapabilities } from './capabilities/chats.js';

const reads = {
  serverName: () => 's', listProjects: () => [], getProject: () => null, listTasks: async () => [], listJobs: () => [],
  getChannel: () => null, roomMessages: () => [], memberName: () => undefined,
  hasServerPermission: () => true, hasChannelPermission: () => true,
} satisfies AssistantWorkspaceReads;

const definitions = new AssistantToolRegistry(reads, {
  serverId: 's', modules: buildModules({ projectService: { get: () => null } }),
  capabilities: buildChatCapabilities({ listChannels: () => [], lastMessageTimes: () => ({}), untrustedChat: () => false }),
}).definitions();
// Anthropic's schema dialect is JSON Schema draft 2020-12 in spirit; `strict:
// false` keeps ajv from rejecting the `description` keywords it does not
// model, which the API accepts and the model reads.
const ajv = new Ajv({ strict: false, allErrors: true });

describe('assistant tool schemas', () => {
  it('advertises every server read tool and every client action tool, with unique names', () => {
    const names = definitions.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of ASSISTANT_CLIENT_TOOLS) expect(names).toContain(t.name);
    expect(names).toEqual(expect.arrayContaining(['get_workspace_overview', 'list_tasks', 'list_jobs', 'list_deploy_environments', 'list_chats', 'read_chat', 'get_project_readiness']));
  });

  it.each(definitions.map((d) => [d.name, d] as const))('%s has a valid object schema whose required keys exist', (_name, def) => {
    expect(def.input_schema.type).toBe('object');
    expect(def.description.length).toBeGreaterThan(20);
    expect(def.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    const validate = ajv.compile(def.input_schema as object);
    expect(typeof validate).toBe('function');
    for (const key of def.input_schema.required ?? []) {
      expect(Object.keys(def.input_schema.properties)).toContain(key);
    }
  });

  it('accepts the navigate targets the client resolver understands, and rejects a target without a kind', () => {
    const navigate = definitions.find((d) => d.name === 'navigate')!;
    const validate = ajv.compile(navigate.input_schema as object);
    for (const target of [
      { kind: 'project_tab', projectId: 'p', tab: 'jobs' },
      { kind: 'job', projectId: 'p', jobId: 'j' },
      { kind: 'task', projectId: 'p', taskId: 't' },
      { kind: 'project_settings', projectId: 'p', section: 'github' },
      { kind: 'server_settings', section: 'team' },
      { kind: 'home', section: 'settings/billing' },
      { kind: 'dashboard' },
      { kind: 'chat_room', channelId: 'c' },
      { kind: 'tool_library', projectId: 'p' },
      { kind: 'tool_library', projectId: 'p', tool: 'revenue' },
    ]) {
      expect(validate({ target })).toBe(true);
    }
    expect(validate({ target: { projectId: 'p' } })).toBe(false);
    expect(validate({ target: { kind: 'elsewhere' } })).toBe(false);
    expect(validate({})).toBe(false);
  });

  it('every client tool carries a label and honest annotations', () => {
    // Codex refuses an MCP tool that declares neither readOnlyHint nor
    // destructiveHint:false, and the status line is rendered from `label` —
    // a tool missing either would break the coder engine silently.
    for (const tool of ASSISTANT_CLIENT_TOOLS) {
      expect(tool.label, tool.name).toMatch(/\S/);
      expect(typeof tool.annotations.readOnlyHint, tool.name).toBe('boolean');
      if (!tool.annotations.readOnlyHint) expect(tool.annotations.destructiveHint, tool.name).toBe(false);
    }
  });

  it('navigate accepts a focus anchor and rejects an unknown one', () => {
    const validate = ajv.compile(ASSISTANT_CLIENT_TOOLS.find((t) => t.name === 'navigate')!.input_schema);
    expect(validate({ target: { kind: 'project_settings', projectId: 'p', section: 'stripe', focus: 'stripe-key' } })).toBe(true);
    expect(validate({ target: { kind: 'project_settings', projectId: 'p', focus: 'nope' } })).toBe(false);
  });

  it('create_task / create_job / deploy_project require what their executors require', () => {
    const byName = new Map(definitions.map((d) => [d.name, d]));
    expect(byName.get('create_task')!.input_schema.required).toEqual(['projectId', 'title']);
    expect(byName.get('create_job')!.input_schema.required).toEqual(['projectId']);
    expect(byName.get('deploy_project')!.input_schema.required).toEqual(['projectId', 'environmentId']);
  });
});
