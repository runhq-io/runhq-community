/**
 * The markdown half of chat entity links.
 *
 * Ids show up in a model's reply wherever it happens to write them — in
 * prose, in bold, in a list, and above all inside inline `code` spans, which
 * is where an agent puts an id by habit. None of those are addressable
 * through react-markdown's `components` map, because the thing to replace is
 * a TEXT node, not an element. A rehype plugin is the level where text nodes
 * exist: it rewrites each matched run into a marker element that the
 * `components` map then renders as a link (see `ChatMarkdown`).
 *
 * Two subtrees are left alone:
 *  - `a` — already a link; a link inside a link is invalid HTML and would
 *    steal the click from the one the author wrote.
 *  - `pre` — a fenced code block is a quoted artifact (a diff, a log, a file),
 *    not prose about the workspace, and peppering it with links would wreck
 *    both its look and its copy-paste.
 */
import type { Element, ElementContent, Root } from 'hast';
import { splitChatEntities, type ChatEntityRef } from './entityRefs';

/** hast property names for the reference a marker carries (`data-chat-entity-*` in the DOM). */
export const ENTITY_KIND_PROPERTY = 'dataChatEntityKind';
export const ENTITY_VALUE_PROPERTY = 'dataChatEntityValue';

/** Subtrees whose text is never linkified. */
const OPAQUE_TAGS = new Set(['a', 'pre', 'script', 'style']);

/** The marker element a matched run becomes. */
function marker(ref: ChatEntityRef, text: string): Element {
  return {
    type: 'element',
    tagName: 'span',
    properties: { [ENTITY_KIND_PROPERTY]: ref.kind, [ENTITY_VALUE_PROPERTY]: ref.value },
    children: [{ type: 'text', value: text }],
  };
}

/** Rewrite one node's children in place; returns whether anything changed. */
function rewrite(node: Root | Element): void {
  const out: ElementContent[] = [];
  let changed = false;
  for (const child of node.children as ElementContent[]) {
    if (child.type === 'text') {
      const segments = splitChatEntities(child.value);
      if (!segments.some((s) => s.kind === 'entity')) {
        out.push(child);
        continue;
      }
      changed = true;
      for (const segment of segments) {
        out.push(segment.kind === 'text' ? { type: 'text', value: segment.text } : marker(segment.ref, segment.text));
      }
      continue;
    }
    if (child.type === 'element' && !OPAQUE_TAGS.has(child.tagName)) rewrite(child);
    out.push(child);
  }
  if (changed) node.children = out as typeof node.children;
}

/** Mark every workspace reference in the tree's text. */
export function rehypeChatEntities() {
  return (tree: Root): void => {
    rewrite(tree);
  };
}
