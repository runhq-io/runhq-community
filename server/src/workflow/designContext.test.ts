import { describe, it, expect } from 'vitest';
import {
  extractSecretRefs,
  findUnknownSecretRefs,
  findUnresolvedNodeRefs,
  buildDesignEnvironmentContext,
} from './designContext.js';

const node = (id: string, type: string, data: Record<string, unknown>) =>
  ({ id, type, position: { x: 0, y: 0 }, data }) as never;

describe('extractSecretRefs', () => {
  it('finds inline {{secret.NAME}} references anywhere in node data', () => {
    const def = {
      nodes: [
        node('n1', 'http', {
          url: 'https://example.com/wp-json/wp/v2/posts',
          headers: { Authorization: 'Basic {{secret.WP_BASIC_AUTH}}' },
          body: { token: '{{ secret.API_TOKEN }}' }, // whitespace-tolerant
        }),
        node('n2', 'terminal', { command: 'curl -u "{{secret.WP_USERNAME}}:{{secret.WP_PASSWORD}}" …' }),
      ],
    };
    expect(extractSecretRefs(def)).toEqual([
      'API_TOKEN',
      'WP_BASIC_AUTH',
      'WP_PASSWORD',
      'WP_USERNAME',
    ]);
  });

  it('includes names from a terminal node secrets allowlist (name-valued array)', () => {
    const def = {
      nodes: [
        node('t1', 'terminal', {
          command: 'fly deploy',
          secrets: ['FLY_API_TOKEN', 'CLOUDFLARE_API_TOKEN'],
        }),
      ],
    };
    expect(extractSecretRefs(def)).toEqual(['CLOUDFLARE_API_TOKEN', 'FLY_API_TOKEN']);
  });

  it('dedupes across nodes and ignores nodes without data or refs', () => {
    const def = {
      nodes: [
        node('a', 'http', { url: 'https://x/{{secret.A}}' }),
        node('b', 'terminal', { command: 'echo {{secret.A}}' }),
        node('c', 'end', {}),
      ],
    };
    expect(extractSecretRefs(def)).toEqual(['A']);
  });

  it('returns [] for an empty definition', () => {
    expect(extractSecretRefs({ nodes: [] })).toEqual([]);
  });
});

describe('findUnknownSecretRefs', () => {
  it('reports only names missing from the known list', () => {
    const def = {
      nodes: [
        node('h', 'http', { headers: { a: '{{secret.WP_BASIC_AUTH}}', b: '{{secret.WP_HOST}}' } }),
        node('t', 'terminal', { command: 'deploy', secrets: ['WP_USER'] }),
      ],
    };
    expect(findUnknownSecretRefs(def, ['WP_BASIC_AUTH', 'WP_USERNAME', 'WP_PASSWORD'])).toEqual([
      'WP_HOST',
      'WP_USER',
    ]);
  });

  it('returns [] when everything resolves', () => {
    const def = { nodes: [node('h', 'http', { url: '{{secret.A}}' })] };
    expect(findUnknownSecretRefs(def, ['A'])).toEqual([]);
  });
});

describe('extractSecretRefs — basicAuth helper', () => {
  it('captures both secret NAMES from {{basicAuth.USER.PASS}}', () => {
    const def = {
      nodes: [
        node('wnode_h', 'http', { headers: { Authorization: 'Basic {{basicAuth.WP_USER.WP_PASS}}' } }),
      ],
    };
    expect(extractSecretRefs(def)).toEqual(['WP_PASS', 'WP_USER']);
  });
});

describe('findUnresolvedNodeRefs', () => {
  it('flags a reference to a node id that does not exist (nickname/hallucination)', () => {
    const def = {
      nodes: [
        node('wnode_term', 'terminal', { command: 'echo hi' }),
        node('wnode_pub', 'http', { url: 'https://x', body: '{"id":"{{wnode_publish.body.id}}"}' }),
      ],
    };
    const w = findUnresolvedNodeRefs(def);
    expect(w.length).toBe(1);
    expect(w[0]!.ref).toBe('wnode_publish.body.id');
    expect(w[0]!.problem).toMatch(/does not exist/);
  });

  it('flags a wrong field path on an http node (.output.id — http exposes .body)', () => {
    const def = {
      nodes: [
        node('wnode_pub', 'http', { url: 'https://x' }),
        node('wnode_cmt', 'http', { url: 'https://y', body: '{"post":"{{wnode_pub.output.id}}"}' }),
      ],
    };
    const w = findUnresolvedNodeRefs(def);
    expect(w.length).toBe(1);
    expect(w[0]!.ref).toBe('wnode_pub.output.id');
    expect(w[0]!.available).toEqual(['status', 'headers', 'body']);
  });

  it('accepts the correct http field path (.body.id)', () => {
    const def = {
      nodes: [
        node('wnode_pub', 'http', { url: 'https://x' }),
        node('wnode_cmt', 'http', { url: 'https://y', body: '{"post":"{{wnode_pub.body.id}}"}' }),
      ],
    };
    expect(findUnresolvedNodeRefs(def)).toEqual([]);
  });

  it('does not flag dynamic fields of an agentic node (has instructions)', () => {
    const def = {
      nodes: [
        node('wnode_term', 'terminal', { command: 'claude -p', instructions: 'provide_output {comment}' }),
        node('wnode_cmt', 'http', { url: 'https://y', body: '{"c":"{{wnode_term.output.comment}}"}' }),
      ],
    };
    expect(findUnresolvedNodeRefs(def)).toEqual([]);
  });

  it('ignores well-known namespaces (secret / $job / basicAuth)', () => {
    const def = {
      nodes: [
        node('wnode_h', 'http', {
          url: 'https://x',
          headers: { Authorization: 'Basic {{basicAuth.WP_USER.WP_PASS}}' },
          body: '{{secret.X}} {{$job.taskTitle}}',
        }),
      ],
    };
    expect(findUnresolvedNodeRefs(def)).toEqual([]);
  });
});

describe('buildDesignEnvironmentContext', () => {
  it('renders project folder + existing secret names', () => {
    const out = buildDesignEnvironmentContext({
      projectName: 'game engine',
      projectFolder: '/app/data/home/game-engine',
      secretNames: ['WP_PASSWORD', 'WP_BASIC_AUTH'],
      secretsAvailable: true,
    });
    expect(out).toContain('"game engine"');
    expect(out).toContain('/app/data/home/game-engine');
    expect(out).toContain('WP_BASIC_AUTH, WP_PASSWORD'); // sorted
    expect(out).toContain('cwd');
    // Never leak values — the renderer only ever receives names.
    expect(out).toContain('values are hidden');
  });

  it('says so when the project has no secrets yet', () => {
    const out = buildDesignEnvironmentContext({
      projectFolder: '/p',
      secretNames: [],
      secretsAvailable: true,
    });
    expect(out).toContain('No Secret Variables exist');
  });

  it('omits the secrets section entirely when no store is wired', () => {
    const out = buildDesignEnvironmentContext({
      projectFolder: '/p',
      secretNames: [],
      secretsAvailable: false,
    });
    expect(out).not.toContain('Secret Variable');
  });

  it('returns empty string when there is nothing to disclose', () => {
    expect(
      buildDesignEnvironmentContext({ secretNames: [], secretsAvailable: false }),
    ).toBe('');
  });

  it('lists existing memory namespaces when present', () => {
    const out = buildDesignEnvironmentContext({
      secretNames: [], secretsAvailable: false,
      memoryNamespaces: [{ namespace: 'posted', count: 30 }, { namespace: 'preferences', count: 3 }],
    });
    expect(out).toContain('cross-run memory namespaces');
    expect(out).toContain('posted (30)');
    expect(out).toContain('preferences (3)');
  });

  it('omits the memory section when there are no namespaces', () => {
    const out = buildDesignEnvironmentContext({
      secretNames: [], secretsAvailable: false, memoryNamespaces: [],
    });
    expect(out).not.toContain('cross-run memory');
  });
});
