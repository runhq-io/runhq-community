import { describe, it, expect } from 'vitest';
import type { Element, ElementContent, Root } from 'hast';
import { ENTITY_KIND_PROPERTY, ENTITY_VALUE_PROPERTY, rehypeChatEntities } from './rehypeChatEntities';

const JOB = 'job_ExampleJob000006';

const text = (value: string): ElementContent => ({ type: 'text', value });
const el = (tagName: string, ...children: ElementContent[]): Element =>
  ({ type: 'element', tagName, properties: {}, children });
const root = (...children: ElementContent[]): Root => ({ type: 'root', children });

function run(tree: Root): Root {
  rehypeChatEntities()(tree);
  return tree;
}

/** Every node's text, concatenated — what the reader ends up seeing. */
function flatten(node: Root | Element): string {
  return (node.children as ElementContent[])
    .map((c) => (c.type === 'text' ? c.value : c.type === 'element' ? flatten(c) : ''))
    .join('');
}

describe('rehypeChatEntities', () => {
  it('marks an id inside a paragraph', () => {
    const tree = run(root(el('p', text(`Opened ${JOB} just now`))));
    const p = tree.children[0] as Element;
    expect(p.children.map((c) => c.type)).toEqual(['text', 'element', 'text']);
    const marker = p.children[1] as Element;
    expect(marker.tagName).toBe('span');
    expect(marker.properties?.[ENTITY_KIND_PROPERTY]).toBe('job');
    expect(marker.properties?.[ENTITY_VALUE_PROPERTY]).toBe(JOB);
    expect(flatten(p)).toBe(`Opened ${JOB} just now`);
  });

  it('marks an id inside an inline code span — where agents put them', () => {
    const tree = run(root(el('p', text('the job '), el('code', text(JOB)))));
    const code = (tree.children[0] as Element).children[1] as Element;
    expect((code.children[0] as Element).properties?.[ENTITY_VALUE_PROPERTY]).toBe(JOB);
  });

  it('leaves a fenced code block untouched', () => {
    const tree = run(root(el('pre', el('code', text(`console.log('${JOB}')`)))));
    const code = (tree.children[0] as Element).children[0] as Element;
    expect(code.children).toEqual([text(`console.log('${JOB}')`)]);
  });

  it('never puts a link inside a link', () => {
    const tree = run(root(el('p', el('a', text(JOB)))));
    const anchor = (tree.children[0] as Element).children[0] as Element;
    expect(anchor.children).toEqual([text(JOB)]);
  });

  it('descends through nested markup', () => {
    const tree = run(root(el('ul', el('li', el('strong', text(`ticket-e0000037`))))));
    const strong = ((tree.children[0] as Element).children[0] as Element).children[0] as Element;
    const marker = strong.children[0] as Element;
    expect(marker.properties?.[ENTITY_KIND_PROPERTY]).toBe('taskBranch');
    expect(marker.properties?.[ENTITY_VALUE_PROPERTY]).toBe('e0000037');
  });

  it('leaves text with nothing to mark exactly as it was', () => {
    const before = root(el('p', text('nothing to see here')));
    const paragraph = before.children[0] as Element;
    const children = paragraph.children;
    run(before);
    expect(paragraph.children).toBe(children);
  });

  it('marks several references in one run of text', () => {
    const tree = run(root(el('p', text(`${JOB} closes ticket-e0000037`))));
    const markers = (tree.children[0] as Element).children.filter((c) => c.type === 'element') as Element[];
    expect(markers.map((m) => m.properties?.[ENTITY_KIND_PROPERTY])).toEqual(['job', 'taskBranch']);
  });
});
