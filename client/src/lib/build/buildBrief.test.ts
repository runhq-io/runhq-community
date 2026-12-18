import { describe, it, expect } from 'vitest';
import { buildTaskBrief, buildTaskTitle } from './buildBrief';

describe('buildTaskTitle', () => {
  it('is the request itself when it fits a list row', () => {
    expect(buildTaskTitle('  a todo app  ')).toBe('a todo app');
  });

  it('takes only the first line of a multi-line request', () => {
    expect(buildTaskTitle('A CRM for my bakery\nWith orders and invoices')).toBe('A CRM for my bakery');
  });

  it('shortens a long first line to 80 characters with an ellipsis', () => {
    const title = buildTaskTitle('x'.repeat(200));
    expect(title).toHaveLength(80);
    expect(title.endsWith('…')).toBe(true);
  });
});

describe('buildTaskBrief', () => {
  it('quotes the request verbatim and names the project', () => {
    const brief = buildTaskBrief('a todo app', 'Todo App');
    expect(brief).toContain('"Todo App"');
    expect(brief).toContain('\n> a todo app\n');
  });

  it('keeps every line of a multi-paragraph request inside the quote', () => {
    const brief = buildTaskBrief('A CRM.\n\nUse Postgres.', 'CRM');
    expect(brief).toContain('> A CRM.\n>\n> Use Postgres.');
  });

  it('tells the coder it starts from an empty folder and must deliver something that runs', () => {
    const brief = buildTaskBrief('a todo app', 'Todo App');
    expect(brief).toMatch(/empty project folder/);
    expect(brief).toMatch(/working/);
    expect(brief).toMatch(/README/);
  });

  it('tells the coder to put what it built in the Preview, which starts empty', () => {
    const brief = buildTaskBrief('a todo app', 'Todo App');
    expect(brief).toMatch(/Preview starts empty/);
    expect(brief).toContain('`runhq preview add --command');
  });

  it('asks for a deploy environment only for a real deploy command that exits', () => {
    const brief = buildTaskBrief('a todo app', 'Todo App');
    expect(brief).toContain('`runhq deploy env add` only if');
    expect(brief).toMatch(/then exits/);
  });
});
