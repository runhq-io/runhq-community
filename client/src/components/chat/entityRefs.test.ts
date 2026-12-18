import { describe, it, expect } from 'vitest';
import { scanChatEntities, splitChatEntities } from './entityRefs';

/** A real-shaped workspace id: prefix + 16 alphanumerics. */
const JOB = 'job_ExampleJob000006';
const TODO = 'todo_ExampleTodo00001';
const PROJ = 'proj_ExampleProj00003';
const UUID = '0e000015-0000-4000-8000-000000000000';

describe('scanChatEntities', () => {
  it('finds a prefixed job, task and project id', () => {
    expect(scanChatEntities(`see ${JOB}`)).toEqual([
      { kind: 'job', value: JOB, start: 4, end: 4 + JOB.length, text: JOB },
    ]);
    expect(scanChatEntities(TODO).map((m) => m.kind)).toEqual(['task']);
    expect(scanChatEntities(PROJ).map((m) => m.kind)).toEqual(['project']);
  });

  it('treats a legacy `tank_` id as a project', () => {
    expect(scanChatEntities('tank_ExampleProj00003').map((m) => m.kind)).toEqual(['project']);
  });

  it('finds a full task uuid as one reference, not four hex tokens', () => {
    expect(scanChatEntities(`task ${UUID} is open`)).toEqual([
      { kind: 'task', value: UUID, start: 5, end: 5 + UUID.length, text: UUID },
    ]);
  });

  it('reads a ticket branch slug as the short id inside it', () => {
    const [m] = scanChatEntities('pushed to ticket-e0000037');
    expect(m).toMatchObject({ kind: 'taskBranch', value: 'e0000037', text: 'ticket-e0000037' });
  });

  it('keeps a follow-up branch suffix inside the link text', () => {
    const [m] = scanChatEntities('the ticket-e0000037-tabs branch');
    expect(m).toMatchObject({ kind: 'taskBranch', value: 'e0000037', text: 'ticket-e0000037-tabs' });
  });

  it('finds a bare short ticket id', () => {
    expect(scanChatEntities('ticket e0000037')[0]).toMatchObject({ kind: 'taskShort', value: 'e0000037' });
  });

  it('finds a pull request number, with or without the word', () => {
    expect(scanChatEntities('PR #666 landed')[0]).toMatchObject({ kind: 'pullRequest', value: '666', text: '#666' });
    expect(scanChatEntities('(#12)')[0]).toMatchObject({ kind: 'pullRequest', value: '12' });
  });

  it('ignores partial tokens', () => {
    // Glued to other identifier characters on either side.
    expect(scanChatEntities('xa56d85df')).toEqual([]);
    expect(scanChatEntities('a56d85dff')).toEqual([]);
    expect(scanChatEntities('a56d85df_x')).toEqual([]);
    expect(scanChatEntities(`my_${JOB}`)).toEqual([]);
    // An id-shaped run that is too short or too long for a workspace id.
    expect(scanChatEntities('job_short')).toEqual([]);
  });

  it('ignores a `#` glued to a word, and a markdown heading', () => {
    expect(scanChatEntities('v2#666')).toEqual([]);
    expect(scanChatEntities('# Heading')).toEqual([]);
    expect(scanChatEntities('#0')).toEqual([]);
  });

  it('returns matches in document order without overlaps', () => {
    const text = `${JOB} closes ticket-e0000037 in ${PROJ} via #666`;
    const found = scanChatEntities(text);
    expect(found.map((m) => m.kind)).toEqual(['job', 'taskBranch', 'project', 'pullRequest']);
    for (let i = 1; i < found.length; i++) expect(found[i].start).toBeGreaterThanOrEqual(found[i - 1].end);
  });

  it('finds ids written inside prose, punctuation and code spans alike', () => {
    expect(scanChatEntities(`(\`${JOB}\`),`)[0]).toMatchObject({ kind: 'job', value: JOB });
  });
});

describe('splitChatEntities', () => {
  it('returns one plain run when nothing is named', () => {
    expect(splitChatEntities('nothing to see here')).toEqual([{ kind: 'text', text: 'nothing to see here' }]);
  });

  it('returns nothing for an empty string', () => {
    expect(splitChatEntities('')).toEqual([]);
  });

  it('interleaves plain and entity runs, preserving the original text exactly', () => {
    const text = `Opened ${JOB} for ticket-e0000037.`;
    const segments = splitChatEntities(text);
    expect(segments.map((s) => s.text).join('')).toBe(text);
    expect(segments.map((s) => s.kind)).toEqual(['text', 'entity', 'text', 'entity', 'text']);
  });
});
