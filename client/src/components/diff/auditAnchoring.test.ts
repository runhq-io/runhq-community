import { describe, it, expect } from 'vitest';
import type { PrAuditIssue } from '@runhq/server-protocol';
import { parsePatch } from './parsePatch';
import { anchorAuditIssues } from './auditAnchoring';

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1234567..89abcde 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,3 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  ' const c = 4;',
].join('\n');

const issue = (over: Partial<PrAuditIssue>): PrAuditIssue => ({
  severity: 'major', title: 't', detail: 'd', file: 'src/app.ts', line: null, ...over,
});

describe('anchorAuditIssues', () => {
  const files = parsePatch(PATCH);

  it('anchors inline when the file and line are present in the diff', () => {
    const [a] = anchorAuditIssues(files, [issue({ line: 2 })]);
    expect(a.placement).toBe('inline');
    expect(a.fileIndex).toBe(0);
    expect(a.line).toBe(2);
  });

  it('falls back to a file banner when the line is missing or out of range', () => {
    const out = anchorAuditIssues(files, [issue({ line: null }), issue({ line: 999 })]);
    expect(out.map((a) => a.placement)).toEqual(['banner', 'banner']);
    expect(out.every((a) => a.fileIndex === 0)).toBe(true);
  });

  it('marks issues whose file is not in the diff as orphans', () => {
    const [a] = anchorAuditIssues(files, [issue({ file: 'src/other.ts', line: 2 })]);
    expect(a.placement).toBe('orphan');
    expect(a.fileIndex).toBeNull();
  });

  it('treats a null file as an orphan', () => {
    const [a] = anchorAuditIssues(files, [issue({ file: null })]);
    expect(a.placement).toBe('orphan');
  });
});
