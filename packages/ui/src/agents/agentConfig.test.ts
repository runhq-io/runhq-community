import { describe, it, expect } from 'vitest';
import {
  AGENT_CHARACTER_IDS,
  AGENT_MODEL_OPTIONS,
  AGENT_TOOL_CATEGORIES,
  AGENT_TOOL_CATEGORY_META,
  AGENT_TEMPLATE_VARIABLES,
  AGENT_COMMAND_PRESETS,
  AGENT_MCP_PRESETS,
  AGENT_SPRITE_FRAMES,
  AGENT_PERMISSION_FLAGS,
} from './agentConfig';

describe('agentConfig', () => {
  it('lists the seven selectable characters', () => {
    expect(AGENT_CHARACTER_IDS).toEqual(['bot', 'dog', 'fish', 'lobster', 'man', 'witch', 'woman']);
  });
  it('offers the three Claude models', () => {
    expect(AGENT_MODEL_OPTIONS.map((m) => m.value)).toEqual([
      'claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5-20251001',
    ]);
  });
  it('defines tool categories and metadata for each', () => {
    for (const key of Object.keys(AGENT_TOOL_CATEGORIES)) {
      expect(AGENT_TOOL_CATEGORY_META[key]).toBeDefined();
      expect(typeof AGENT_TOOL_CATEGORY_META[key].interactive).toBe('boolean');
    }
  });
  it('has a sprite frame size for every character', () => {
    for (const id of AGENT_CHARACTER_IDS) {
      expect(AGENT_SPRITE_FRAMES[id].frameWidth).toBeGreaterThan(0);
      expect(AGENT_SPRITE_FRAMES[id].frameHeight).toBeGreaterThan(0);
    }
  });
  it('exposes template vars, presets and permission flags', () => {
    expect(AGENT_TEMPLATE_VARIABLES.some((v) => v.name === '{{TASK_ID}}')).toBe(true);
    expect(AGENT_COMMAND_PRESETS.length).toBeGreaterThanOrEqual(2);
    expect(AGENT_MCP_PRESETS[0].label).toBe('Twitter');
    expect(AGENT_PERMISSION_FLAGS).toEqual(['view_agent', 'interact_agent', 'manage_agent', 'delete_agent']);
  });
});
