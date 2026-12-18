import { describe, it, expect } from 'vitest';
import {
  appendAgentRunLayers,
  defaultCapabilities,
  defaultClarificationPolicy,
  defaultGraphEvolutionPolicy,
  defaultGroundingPolicy,
  defaultReflectionPolicy,
  defaultWorkflowNodeRoutePolicy,
} from './promptLayers.js';

describe('appendAgentRunLayers', () => {
  it('returns the base prompt unchanged when no layers are supplied', () => {
    expect(appendAgentRunLayers('BASE')).toBe('BASE');
  });

  it('returns the base prompt unchanged when all layers are empty/whitespace', () => {
    const out = appendAgentRunLayers('BASE', {
      capabilities: '',
      clarificationPolicy: '   ',
      groundingPolicy: '\n\n',
      routePolicy: '',
    });
    expect(out).toBe('BASE');
  });

  it('appends a single layer in a tagged block', () => {
    const out = appendAgentRunLayers('BASE', { capabilities: 'tool1, tool2' });
    expect(out).toBe('BASE\n\n<capabilities>\ntool1, tool2\n</capabilities>');
  });

  it('appends layers in fixed order: capabilities, clarification_policy, grounding_policy, route_policy', () => {
    const out = appendAgentRunLayers('BASE', {
      routePolicy: 'route stuff',
      groundingPolicy: 'no fabrication',
      clarificationPolicy: 'ask first',
      capabilities: 'has X',
    });
    const lines = out.split('\n\n');
    expect(lines[0]).toBe('BASE');
    expect(lines[1]).toContain('<capabilities>');
    expect(lines[2]).toContain('<clarification_policy>');
    expect(lines[3]).toContain('<grounding_policy>');
    expect(lines[4]).toContain('<route_policy>');
  });

  it('trims layer bodies', () => {
    const out = appendAgentRunLayers('BASE', { capabilities: '  trimmed  \n' });
    expect(out).toContain('<capabilities>\ntrimmed\n</capabilities>');
  });

  it('does NOT render mainObjective/workflowTopology/stepInstructions — those go through composeAgentSystemPrompt', () => {
    const out = appendAgentRunLayers('BASE', {
      mainObjective: 'should not appear',
      workflowTopology: 'should not appear',
      stepInstructions: 'should not appear',
    });
    expect(out).toBe('BASE');
  });
});

describe('defaultClarificationPolicy', () => {
  it('offers default-and-inform as the first option (not just ask)', () => {
    const body = defaultClarificationPolicy();
    expect(body).toContain('DEFAULT-AND-INFORM');
    expect(body).toContain('ask_user');
    // default-and-inform must come BEFORE ask_user in the body (it's the first option).
    expect(body.indexOf('DEFAULT-AND-INFORM')).toBeLessThan(body.indexOf('ASK via'));
  });

  it('frames ASK as conditional on irreversibility / divergent branches / fact-bound work', () => {
    const body = defaultClarificationPolicy();
    expect(body).toMatch(/irreversible/i);
    expect(body).toMatch(/branches that lead to materially different work/i);
    expect(body).toMatch(/fact-bound/i);
  });

  it('sets an explicit zero-question budget as the default', () => {
    const body = defaultClarificationPolicy();
    expect(body).toMatch(/ZERO questions is the default/);
  });

  it('explicitly tells the agent never to ask about style / format / length unless they branch the work', () => {
    const body = defaultClarificationPolicy();
    expect(body).toMatch(/Never ask about style.*format.*length/i);
  });

  it('prefers options-bundled questions over open-ended ones', () => {
    const body = defaultClarificationPolicy();
    expect(body).toMatch(/options.*bundle|bundle.*options/i);
  });

  it('explicitly says decisiveness is not guessing AND requires stating the defaulted assumption', () => {
    const body = defaultClarificationPolicy();
    expect(body).toContain('not the same as guessing');
    expect(body).toMatch(/state the assumption/i);
  });
});

describe('defaultGraphEvolutionPolicy', () => {
  it('tells the agent when to call modify_workflow (recurrence, distinct phases, deterministic routing, live-beyond-run)', () => {
    const body = defaultGraphEvolutionPolicy();
    expect(body).toContain('modify_workflow');
    expect(body).toMatch(/RECURS|recurring|cron/i);
    expect(body).toMatch(/DISTINCT PHASES|phases/i);
    expect(body).toMatch(/DETERMINISTIC ROUTING|conditions/i);
    expect(body).toMatch(/LIVES BEYOND THIS RUN|recurring/i);
  });

  it('tells the agent when NOT to evolve the graph (one-shot, already-correct shape)', () => {
    const body = defaultGraphEvolutionPolicy();
    expect(body).toMatch(/DO NOT/);
    expect(body).toMatch(/one-shot|already matches/i);
  });

  it('encourages batched atomic ops with thenTakeEdgeId for routing', () => {
    const body = defaultGraphEvolutionPolicy();
    expect(body).toMatch(/atomic|one .* call|thenTakeEdgeId/i);
  });

  it('tells the agent the pipeline IS the response (no inline output after evolving)', () => {
    const body = defaultGraphEvolutionPolicy();
    expect(body).toMatch(/pipeline IS|do not also produce inline/i);
  });
});

describe('appendAgentRunLayers — graph_evolution_policy block', () => {
  it('renders graph_evolution_policy between grounding and route', () => {
    const out = appendAgentRunLayers('BASE', {
      capabilities: 'caps',
      clarificationPolicy: 'clar',
      groundingPolicy: 'ground',
      graphEvolutionPolicy: 'graph',
      routePolicy: 'route',
    });
    const blocks = out.split('\n\n').filter(s => s.startsWith('<'));
    expect(blocks.map(b => b.match(/<([^>]+)>/)?.[1])).toEqual([
      'capabilities',
      'clarification_policy',
      'grounding_policy',
      'graph_evolution_policy',
      'route_policy',
    ]);
  });

  it('omits graph_evolution_policy when not supplied', () => {
    const out = appendAgentRunLayers('BASE', { capabilities: 'caps' });
    expect(out).not.toContain('graph_evolution_policy');
  });
});

describe('defaultReflectionPolicy', () => {
  it('explains the [REFLECTION:*] / [BAD_ROUTE] signal vocabulary', () => {
    const body = defaultReflectionPolicy();
    expect(body).toMatch(/\[REFLECTION:STALL\]/);
    expect(body).toMatch(/\[REFLECTION:TOOL_FAILURE\]/);
    expect(body).toMatch(/\[BAD_ROUTE\]/);
  });

  it('tells the agent these are engine signals, not user messages', () => {
    const body = defaultReflectionPolicy();
    expect(body).toMatch(/NOT from the user|engine/i);
  });

  it('warns against the reflection spiral / reflexive re-planning', () => {
    const body = defaultReflectionPolicy();
    expect(body).toMatch(/reflection spiral|re-?plan/i);
    expect(body).toContain('ask_user');
  });
});

describe('appendAgentRunLayers — reflection_policy block', () => {
  it('renders reflection_policy after graph_evolution_policy and before route_policy', () => {
    const out = appendAgentRunLayers('BASE', {
      capabilities: 'caps',
      clarificationPolicy: 'clar',
      groundingPolicy: 'ground',
      graphEvolutionPolicy: 'graph',
      reflectionPolicy: 'reflect',
      routePolicy: 'route',
    });
    const blocks = out.split('\n\n').filter(s => s.startsWith('<'));
    expect(blocks.map(b => b.match(/<([^>]+)>/)?.[1])).toEqual([
      'capabilities',
      'clarification_policy',
      'grounding_policy',
      'graph_evolution_policy',
      'reflection_policy',
      'route_policy',
    ]);
  });

  it('omits reflection_policy when not supplied', () => {
    const out = appendAgentRunLayers('BASE', { capabilities: 'caps' });
    expect(out).not.toContain('reflection_policy');
  });

  it('includes reflectionPolicy default body with the signal markers when provided', () => {
    const prompt = appendAgentRunLayers('BASE', {
      capabilities: defaultCapabilities({ available: ['modify_workflow', 'ask_user', 'route'] }),
      clarificationPolicy: defaultClarificationPolicy(),
      groundingPolicy: defaultGroundingPolicy(),
      graphEvolutionPolicy: defaultGraphEvolutionPolicy(),
      reflectionPolicy: defaultReflectionPolicy(),
      routePolicy: defaultWorkflowNodeRoutePolicy([]),
    });
    expect(prompt).toMatch(/\[REFLECTION:STALL\]/);
    expect(prompt).toMatch(/\[REFLECTION:TOOL_FAILURE\]/);
    expect(prompt).toContain('<reflection_policy>');
  });
});

describe('defaultGroundingPolicy', () => {
  it('forbids fabricating specific facts without a tool result', () => {
    const body = defaultGroundingPolicy();
    expect(body).toMatch(/do not.*assert.*facts/i);
    expect(body).toContain('tool result');
  });

  it('lists ask_user and report_capability_gap as alternatives to fabrication', () => {
    const body = defaultGroundingPolicy();
    expect(body).toContain('ask_user');
    expect(body).toContain('report_capability_gap');
  });

  it('explicitly states fabrication is worse than admitting a gap', () => {
    expect(defaultGroundingPolicy()).toMatch(/fabrication is worse/i);
  });
});

describe('defaultCapabilities', () => {
  it('lists available tools verbatim', () => {
    const body = defaultCapabilities({ available: ['file_read', 'ask_user'] });
    expect(body).toContain('Available: file_read, ask_user');
  });

  it('renders (none) when the available list is empty', () => {
    const body = defaultCapabilities({ available: [] });
    expect(body).toContain('Available: (none)');
  });

  it('renders a NOT-available block + capability-gap instruction when provided', () => {
    const body = defaultCapabilities({
      available: ['file_read'],
      notAvailable: ['WebSearch', 'WebFetch'],
    });
    expect(body).toContain('NOT available: WebSearch, WebFetch');
    expect(body).toContain('report_capability_gap');
    expect(body).toMatch(/do not fabricate/i);
  });

  it('omits the NOT-available block when no unavailable tools are provided', () => {
    const body = defaultCapabilities({ available: ['file_read'] });
    expect(body).not.toContain('NOT available');
  });
});

describe('defaultWorkflowNodeRoutePolicy', () => {
  function edge(id: string, description?: string, isDefault?: boolean) {
    return { id, sourceId: 'n', targetId: 'm', data: { description, isDefault } } as any;
  }

  it('renders a route() instruction with the edge enum when outgoing edges exist', () => {
    const body = defaultWorkflowNodeRoutePolicy([edge('eA', 'success'), edge('eB', 'failure')]);
    expect(body).toContain('eA');
    expect(body).toContain('eB');
    expect(body).toContain('route');
    expect(body).toContain('success');
    expect(body).toContain('failure');
  });

  it('marks the default edge explicitly', () => {
    const body = defaultWorkflowNodeRoutePolicy([edge('eA', 'a', true), edge('eB', 'b')]);
    expect(body).toMatch(/eA \[default\]/);
  });

  it('renders a terminal-node policy when no outgoing edges', () => {
    const body = defaultWorkflowNodeRoutePolicy([]);
    expect(body).toContain('FINAL state');
    expect(body).not.toContain('route');
  });

  it('tells the agent to default to the most defensible edge when uncertain (not ask first)', () => {
    const body = defaultWorkflowNodeRoutePolicy([edge('eA', 'a')]);
    expect(body).toMatch(/most defensible edge/i);
    // ask_user is mentioned only as the irreversibility escape hatch.
    expect(body).toContain('ask_user');
    expect(body).toMatch(/irreversible/i);
    expect(body).not.toMatch(/be decisive/i);
  });
});
