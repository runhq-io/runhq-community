import { describe, it, expect } from 'vitest';
import { HARNESS_CASES } from '../tests-harness.js';

describe('HARNESS_CASES registry', () => {
  it('has the canonical cases, each fully specified', () => {
    const ids = HARNESS_CASES.map(c => c.id);
    expect(ids).toEqual(expect.arrayContaining(['blog', 'cat', 'vague-blog']));
    for (const c of HARNESS_CASES) {
      expect(c.id && c.label && c.prompt).toBeTruthy();
      expect(c.expectedOutcome.length).toBeGreaterThan(40);
      expect(Array.isArray(c.expectNodeTypes)).toBe(true);
      expect(c.expectNodeTypes.length).toBeGreaterThanOrEqual(2);
      expect(Array.isArray(c.askUserAnswers)).toBe(true);
    }
  });

  it('blog case expects a publish + generate node and references a Secret Variable', () => {
    const blog = HARNESS_CASES.find(c => c.id === 'blog')!;
    expect(blog.expectNodeTypes).toEqual(expect.arrayContaining(['trigger', 'chat']));
    expect(blog.expectedOutcome.toLowerCase()).toMatch(/wordpress|publish/);
    expect(blog.expectedOutcome.toLowerCase()).toMatch(/secret variable|\{\{secret\./);
  });
});
