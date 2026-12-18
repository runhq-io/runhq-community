import { describe, it, expect } from 'vitest';
import {
  getFinishProtocolInstructions,
  getWorkflowAuthoringInstructions,
  composeSystemPrompt,
} from './PromptLoader.js';

describe('getWorkflowAuthoringInstructions', () => {
  it('returns a non-trivial block', () => {
    const block = getWorkflowAuthoringInstructions();
    expect(typeof block).toBe('string');
    expect(block.length).toBeGreaterThan(500);
  });

  it('is wrapped in a discriminable xml-style tag for the agent to parse', () => {
    const block = getWorkflowAuthoringInstructions();
    expect(block).toMatch(/<workflow_authoring>/);
    expect(block).toMatch(/<\/workflow_authoring>/);
  });

  it('names the four primary principles', () => {
    const block = getWorkflowAuthoringInstructions().toLowerCase();
    // 1. Resolve ambiguity first
    expect(block).toMatch(/ambiguity|unspecified|clarify|clarification/);
    // 2. Match graph shape to task shape (recurrence → cron)
    expect(block).toMatch(/recurring|cron/);
    expect(block).toMatch(/one-shot/);
    // 3. Mutate, don't accumulate (delete stale edges, no orphans)
    expect(block).toMatch(/orphan|stale.*edge|delete/);
    // 4. Speak every turn — preambles
    expect(block).toMatch(/preamble|chat/);
  });

  it('names the three primary tool primitives by exact name', () => {
    const block = getWorkflowAuthoringInstructions();
    expect(block).toContain('ask_user');
    expect(block).toContain('ask_choice');
    expect(block).toContain('modify_workflow');
  });

  it('warns against adding a parallel cron trigger (vs repurposing the existing one)', () => {
    const block = getWorkflowAuthoringInstructions().toLowerCase();
    expect(block).toMatch(/repurpose|reuse the existing|parallel/);
  });

  it('is teaching principles, NOT hardcoded keyword detection', () => {
    const block = getWorkflowAuthoringInstructions().toLowerCase();
    // No imperative pattern-matching rules like "if user says 'daily' then..."
    // Instead, the block frames recurrence as a structural property the agent recognizes.
    expect(block).toMatch(/imply|signal|recogniz|principle/);
  });
});

describe('composeSystemPrompt — integration', () => {
  it('includes both finish_protocol and workflow_authoring blocks', () => {
    const prompt = composeSystemPrompt('# Test base prompt');
    expect(prompt).toContain('<finish_protocol>');
    expect(prompt).toContain('<workflow_authoring>');
  });

  it('orders workflow_authoring AFTER finish_protocol', () => {
    const prompt = composeSystemPrompt('# Test');
    const finishIdx = prompt.indexOf('<finish_protocol>');
    const authoringIdx = prompt.indexOf('<workflow_authoring>');
    expect(finishIdx).toBeGreaterThan(-1);
    expect(authoringIdx).toBeGreaterThan(finishIdx);
  });

  it('preserves the base prompt when one is supplied', () => {
    const prompt = composeSystemPrompt('# Custom base content goes here');
    expect(prompt).toContain('# Custom base content goes here');
    expect(prompt).toContain('<workflow_authoring>');
  });
});

describe('getFinishProtocolInstructions (regression — unchanged)', () => {
  it('still mentions job_status + FINISH ordering', () => {
    const block = getFinishProtocolInstructions();
    expect(block).toContain('job_status');
    expect(block).toContain('<FINISH/>');
  });
});
