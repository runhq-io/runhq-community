import { describe, it, expect } from 'vitest';
import type { PrAuditIssue } from '@runhq/server-protocol';
import { topIssuesBySeverity, SEVERITY_RANK } from './auditSeverity';

const issue = (severity: PrAuditIssue['severity'], title: string): PrAuditIssue => ({
  severity, title, detail: '', file: null, line: null,
});

describe('topIssuesBySeverity', () => {
  it('orders critical → major → minor and keeps the worst first', () => {
    const out = topIssuesBySeverity([
      issue('minor', 'm'), issue('critical', 'c'), issue('major', 'j'),
    ]);
    expect(out.shown.map((i) => i.title)).toEqual(['c', 'j', 'm']);
    expect(out.remainder).toBe(0);
  });

  it('caps at three and reports the remainder', () => {
    const out = topIssuesBySeverity([
      issue('critical', 'c1'), issue('major', 'a1'), issue('major', 'a2'),
      issue('minor', 'n1'), issue('minor', 'n2'),
    ]);
    expect(out.shown.map((i) => i.title)).toEqual(['c1', 'a1', 'a2']);
    expect(out.remainder).toBe(2);
  });

  it('preserves input order within the same severity (stable)', () => {
    const out = topIssuesBySeverity([issue('minor', 'first'), issue('minor', 'second')], 5);
    expect(out.shown.map((i) => i.title)).toEqual(['first', 'second']);
  });

  it('exposes the rank map', () => {
    expect(SEVERITY_RANK.critical).toBeLessThan(SEVERITY_RANK.major);
    expect(SEVERITY_RANK.major).toBeLessThan(SEVERITY_RANK.minor);
  });
});
