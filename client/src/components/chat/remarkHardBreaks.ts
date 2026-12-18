/**
 * A remark transform that turns soft line breaks into hard ones.
 *
 * Under plain CommonMark a single newline inside a block is a *soft* break
 * that renders as a space, so a chat message typed as
 *
 *     just trying to be practical
 *     alice — 7:38 PM
 *     yes makes sense
 *
 * reflows into one run-on paragraph. People writing in a chat box mean a
 * newline as a new line, so for human-authored text we rewrite each line
 * ending in the parsed tree into an mdast `break` node (which renders `<br>`).
 *
 * Deliberately dependency-free: this replaces `remark-breaks`, whose whole
 * implementation is one call to `mdast-util-find-and-replace`. Two extra
 * packages in the supply chain is a poor trade for the ~30 lines below.
 * Verified as a drop-in before that dependency was dropped — rendered output
 * was byte-identical to `remark-breaks` across a 31-case corpus (CRLF, lone
 * CR, code, tables, nested and loose lists, explicit hard breaks, raw HTML).
 *
 * Only `text` nodes are ever rewritten, and only nodes that have `children`
 * are descended into. That is what keeps code intact *by construction* rather
 * than by an exclusion list that could drift: fenced code, inline code and raw
 * HTML are `code` / `inlineCode` / `html` nodes holding a raw `value` string —
 * they are not `text`, and they have no children, so this transform can never
 * reach inside them.
 */

/** The structural view of mdast this transform needs — nothing more. */
interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

/** CRLF, lone CR and LF all count as a line ending (per CommonMark). */
const LINE_ENDING = /\r\n|\r|\n/;

/**
 * Split one text node into its lines, joined by `break` nodes.
 * Returns the node untouched when it spans a single line.
 */
function splitOnLineEndings(node: MdastNode): MdastNode[] {
  const lines = (node.value ?? '').split(LINE_ENDING);
  if (lines.length === 1) return [node];

  const out: MdastNode[] = [];
  for (const [index, line] of lines.entries()) {
    if (index > 0) out.push({ type: 'break' });
    // Built fresh rather than spread from `node`: a spread would copy the
    // original `position` onto every fragment, so each line would claim the
    // whole source range. Nothing downstream reads position here, and an
    // absent one is well-handled — a wrong one would quietly mislead.
    if (line) out.push({ type: node.type, value: line });
  }
  return out;
}

/** Rewrite a node's children in place, recursing into the ones that nest. */
function rewriteChildren(node: MdastNode): void {
  if (!node.children) return;

  const rewritten: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text') {
      rewritten.push(...splitOnLineEndings(child));
    } else {
      rewriteChildren(child);
      rewritten.push(child);
    }
  }
  node.children = rewritten;
}

/**
 * remark plugin: `remarkPlugins={[remarkHardBreaks]}`.
 *
 * Mutates the tree, which is the remark transformer convention.
 */
export function remarkHardBreaks() {
  return (tree: MdastNode): void => rewriteChildren(tree);
}
