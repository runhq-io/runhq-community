import { describe, it, expect, vi } from 'vitest';
import { buildSetSecretTool, MAX_SECRET_VALUE_LENGTH } from './setSecretTool.js';
import type { SecretVar } from '../services/secrets/EnvSecretsStore.js';

function makeStore(initial: SecretVar[] = []) {
  let vars = [...initial];
  return {
    deps: {
      read: vi.fn(() => [...vars]),
      replace: vi.fn((next: SecretVar[]) => {
        vars = [...next];
      }),
    },
    get vars() {
      return vars;
    },
  };
}

describe('set_secret tool', () => {
  it('stores a new secret and never echoes the value', async () => {
    const store = makeStore([{ name: 'EXISTING', value: 'old' }]);
    const tool = buildSetSecretTool(store.deps);

    const result = await tool.handle({ name: 'WP_PASSWORD', value: 'hunter2 secret' });

    expect(result.success).toBe(true);
    expect(store.vars).toContainEqual({ name: 'WP_PASSWORD', value: 'hunter2 secret' });
    expect(result.output).toContain('{{secret.WP_PASSWORD}}');
    expect(result.output).toContain('EXISTING, WP_PASSWORD'); // current name list
    expect(JSON.stringify(result)).not.toContain('hunter2'); // value never echoed
  });

  it('base64-encodes the value server-side when encoding:"base64" (Basic-auth pairs)', async () => {
    const store = makeStore();
    const tool = buildSetSecretTool(store.deps);

    const result = await tool.handle({
      name: 'WP_BASIC_AUTH',
      value: 'vumarehoro5668:hunter2 spaced pw',
      encoding: 'base64',
    });

    expect(result.success).toBe(true);
    const expected = Buffer.from('vumarehoro5668:hunter2 spaced pw', 'utf8').toString('base64');
    expect(store.vars).toContainEqual({ name: 'WP_BASIC_AUTH', value: expected });
    // raw "user:password" must never be persisted when base64 was requested
    expect(JSON.stringify(store.vars)).not.toContain('hunter2 spaced pw');
  });

  it('rejects an unsupported encoding', async () => {
    const store = makeStore();
    const tool = buildSetSecretTool(store.deps);
    const result = await tool.handle({ name: 'A', value: 'v', encoding: 'rot13' as never });
    expect(result.success).toBe(false);
    expect(result.error).toContain('encoding');
    expect(store.deps.replace).not.toHaveBeenCalled();
  });

  it('rejects non-UPPER_SNAKE_CASE names', async () => {
    const store = makeStore();
    const tool = buildSetSecretTool(store.deps);
    for (const bad of ['wp_password', 'WP-PASS', '1WP', 'WP PASS', '']) {
      const result = await tool.handle({ name: bad, value: 'v' });
      expect(result.success).toBe(false);
      expect(result.error).toContain('UPPER_SNAKE_CASE');
    }
    expect(store.deps.replace).not.toHaveBeenCalled();
  });

  it('rejects empty and oversized values', async () => {
    const store = makeStore();
    const tool = buildSetSecretTool(store.deps);

    expect((await tool.handle({ name: 'A', value: '' })).success).toBe(false);
    const huge = 'x'.repeat(MAX_SECRET_VALUE_LENGTH + 1);
    const result = await tool.handle({ name: 'A', value: huge });
    expect(result.success).toBe(false);
    expect(store.deps.replace).not.toHaveBeenCalled();
  });

  it('refuses to overwrite an existing secret without overwrite:true', async () => {
    const store = makeStore([{ name: 'WP_PASSWORD', value: 'original' }]);
    const tool = buildSetSecretTool(store.deps);

    const result = await tool.handle({ name: 'WP_PASSWORD', value: 'new' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('already exists');
    expect(store.vars).toEqual([{ name: 'WP_PASSWORD', value: 'original' }]);
  });

  it('overwrites when overwrite:true, preserving other vars and order', async () => {
    const store = makeStore([
      { name: 'A', value: '1' },
      { name: 'WP_PASSWORD', value: 'original' },
      { name: 'Z', value: '9' },
    ]);
    const tool = buildSetSecretTool(store.deps);

    const result = await tool.handle({ name: 'WP_PASSWORD', value: 'rotated', overwrite: true });

    expect(result.success).toBe(true);
    expect(result.output).toContain('overwrote');
    expect(store.vars).toEqual([
      { name: 'A', value: '1' },
      { name: 'WP_PASSWORD', value: 'rotated' },
      { name: 'Z', value: '9' },
    ]);
  });

  it('surfaces a friendly error when the project has no secrets store', async () => {
    const tool = buildSetSecretTool({
      read: () => {
        throw new Error('project p1 has no starting folder');
      },
      replace: () => {},
    });

    const result = await tool.handle({ name: 'A', value: 'v' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Project Settings');
  });

  it('surfaces persistence failures', async () => {
    const store = makeStore();
    store.deps.replace.mockImplementation(() => {
      throw new Error('disk full');
    });
    const tool = buildSetSecretTool(store.deps);

    const result = await tool.handle({ name: 'A', value: 'v' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('disk full');
  });
});
