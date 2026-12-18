import { describe, it, expect } from 'vitest';
import type { PrAudit, PrAuditIssue } from '@runhq/server-protocol';
import { buildAuditFixInstruction } from './auditFixInstruction.js';

function audit(over: Partial<PrAudit> = {}): PrAudit {
  return {
    id: 'pra_1',
    projectId: 'p1',
    prNumber: 42,
    status: 'completed',
    verdict: 'fail',
    summary: 'Two real problems.',
    issues: [],
    error: null,
    trigger: 'manual',
    jobId: 'j1',
    headRef: 'feat/x',
    model: 'claude-sonnet-4-6',
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

const issue = (over: Partial<PrAuditIssue>): PrAuditIssue => ({
  severity: 'minor',
  title: 'Something',
  detail: 'Details',
  file: null,
  line: null,
  ...over,
});

describe('buildAuditFixInstruction', () => {
  it('orders findings critical → major → minor regardless of input order', () => {
    const text = buildAuditFixInstruction(
      audit({
        issues: [
          issue({ severity: 'minor', title: 'Nit' }),
          issue({ severity: 'critical', title: 'Crash' }),
          issue({ severity: 'major', title: 'Leak' }),
        ],
      }),
    );
    const order = ['Crash', 'Leak', 'Nit'].map((t) => text.indexOf(t));
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
    expect(text).toContain('1. [CRITICAL] Crash');
    expect(text).toContain('2. [MAJOR] Leak');
    expect(text).toContain('3. [MINOR] Nit');
  });

  it('includes file:line when localized, and bare file when no line', () => {
    const text = buildAuditFixInstruction(
      audit({
        issues: [
          issue({ severity: 'major', title: 'A', file: 'src/a.ts', line: 12 }),
          issue({ severity: 'major', title: 'B', file: 'src/b.ts', line: null }),
          issue({ severity: 'major', title: 'C', file: null, line: null }),
        ],
      }),
    );
    expect(text).toContain('Location: src/a.ts:12');
    expect(text).toContain('Location: src/b.ts');
    // An unlocalized issue contributes no Location line.
    expect(text.match(/Location:/g)).toHaveLength(2);
  });

  it('references the PR number, count, summary, and a push directive', () => {
    const text = buildAuditFixInstruction(
      audit({ prNumber: 7, summary: 'Bad concurrency.', issues: [issue({ severity: 'critical', title: 'Race' })] }),
    );
    expect(text).toContain('pull request #7');
    expect(text).toContain('found 1 issue that');
    expect(text).toContain('Audit summary: Bad concurrency.');
    expect(text.toLowerCase()).toContain('commit and push');
  });

  it('instructs the coder to signal completion with `runhq ready-for-review`', () => {
    // The reopened audit-fix job only advances the task back to `done`,
    // un-drafts the PR, and clears the "Fixing…" badge when the job reaches
    // status `completed`. Pushing alone never produces that event — the coder
    // must run `runhq ready-for-review`, the same authoritative finish-up every
    // other coder path uses. Omitting it here strands the task in_progress with
    // a draft PR and an audit stuck on "Fixing…" (the bug this covers).
    const text = buildAuditFixInstruction(
      audit({ issues: [issue({ severity: 'critical', title: 'Race' })] }),
    );
    expect(text).toContain('runhq ready-for-review');
  });

  it('pluralizes the issue count', () => {
    const text = buildAuditFixInstruction(
      audit({ issues: [issue({ title: 'A' }), issue({ title: 'B' })] }),
    );
    expect(text).toContain('found 2 issues that');
  });

  it('omits the summary line when the audit has no summary', () => {
    const text = buildAuditFixInstruction(
      audit({ summary: null, issues: [issue({ severity: 'major', title: 'A' })] }),
    );
    expect(text).not.toContain('Audit summary:');
  });
});
