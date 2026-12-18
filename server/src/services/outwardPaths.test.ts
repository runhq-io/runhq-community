import { describe, expect, it } from 'vitest';
import { rewritePaths, serverDataPrefix, worktreePrefix } from './outwardPaths.js';

describe('outwardPaths', () => {
  const names: Record<string, string> = { 'mat-1.pdf': 'changes.pdf' };
  const data = serverDataPrefix('/app/data/', (local) => names[local] ?? null);
  const tree = worktreePrefix('/w/job1/');

  it('names an upload by its attachment name, else by its local file name', () => {
    expect(data.describe('/app/data/todo/uploads/mat-1.pdf')).toBe('attachment changes.pdf');
    expect(data.describe('/app/data/todo/uploads/img-9.png')).toBe('attachment img-9.png');
  });

  it('reads any other data path as its file name', () => {
    expect(data.describe('/app/data/todo/uploads/nested/x.txt')).toBe('x.txt');
    expect(data.describe('/app/data/runhq.db')).toBe('runhq.db');
  });

  it('replaces every path token in text and leaves look-alike prefixes alone', () => {
    expect(rewritePaths('a /app/data/todo/uploads/mat-1.pdf, b \'/app/data/x/y.json\' c', [data]))
      .toBe('a attachment changes.pdf, b \'y.json\' c');
    expect(rewritePaths('/app/data2/z and /app/datafile', [data])).toBe('/app/data2/z and /app/datafile');
  });

  it('makes worktree paths relative, the root itself `.`, and never matches a longer sibling', () => {
    expect(rewritePaths('Read /w/job1/src/a.ts', [tree])).toBe('Read src/a.ts');
    expect(rewritePaths('cd /w/job1 && ls', [tree])).toBe('cd . && ls');
    expect(rewritePaths('cat /w/job10/x and /w/job1x', [tree])).toBe('cat /w/job10/x and /w/job1x');
    expect(rewritePaths('see /x/w/job1/a', [tree])).toBe('see /x/w/job1/a');
  });

  it('prefers the longer prefix where they nest', () => {
    const nested = worktreePrefix('/app/data/worktrees/job_abc');
    expect(rewritePaths('Read /app/data/worktrees/job_abc/src/app.ts then /app/data/todo/uploads/mat-1.pdf', [data, nested]))
      .toBe('Read src/app.ts then attachment changes.pdf');
  });
});
