/**
 * Untrusted is ONE predicate. Seven sites used to spell it `=== 'widget'`,
 * which would have read an Evolve bake task — model-written text — as a
 * member's own work the moment the BE started writing them.
 *
 * So no production file in `server/src` may compare a source type to a
 * literal: trust goes through `isUntrustedTodoSource`, and a canonical
 * source becomes the todo's through `todoSourceTypeOf`. The walk parses
 * every file (comments and strings can't fool it, and a new file is covered
 * the day it lands) rather than grepping a hand-kept list of sites.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SRC_ROOT = resolve(__dirname, '..');

/**
 * The comparisons that are not trust decisions, each pinned by file AND
 * expression so any other comparison added to that file still fails:
 * - the create-todo route maps the request body's optional `sourceType` onto
 *   the canonical task's vocabulary.
 */
const ALLOWED: ReadonlyArray<{ file: string; expression: string }> = [
  { file: 'http/routes/todos.ts', expression: "body.sourceType === 'widget'" },
];

const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : productionFiles(path);
    const isSource = /\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name);
    const isTest = /\.(test|spec)\.tsx?$/.test(entry.name);
    return isSource && !isTest ? [path] : [];
  });
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isStringLiteral(node: ts.Expression): boolean {
  const inner = unwrap(node);
  return ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner);
}

/** `sourceType`, `todo.sourceType`, `todo?.sourceType`, `row['sourceType']`, `todoSourceType`… */
function namesASourceType(node: ts.Expression): boolean {
  const inner = unwrap(node);
  let name: string | undefined;
  if (ts.isIdentifier(inner)) name = inner.text;
  else if (ts.isPropertyAccessExpression(inner)) name = inner.name.text;
  else if (ts.isElementAccessExpression(inner) && ts.isStringLiteral(inner.argumentExpression)) {
    name = inner.argumentExpression.text;
  }
  return name !== undefined && /sourcetype$/i.test(name);
}

interface Offence { at: string; expression: string }

function literalSourceTypeComparisons(fileName: string, text: string): Offence[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const offences: Offence[] = [];
  const report = (node: ts.Node) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    offences.push({ at: `${fileName}:${line + 1}`, expression: node.getText(source) });
  };
  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
      const { left, right } = node;
      if ((namesASourceType(left) && isStringLiteral(right)) || (namesASourceType(right) && isStringLiteral(left))) {
        report(node);
      }
    }
    // `switch (todo.sourceType) { case 'widget': … }`, and the same turned
    // round: `switch ('widget') { case todo.sourceType: … }`.
    if (ts.isSwitchStatement(node)) {
      const cases = node.caseBlock.clauses.filter(ts.isCaseClause).map((clause) => clause.expression);
      if (namesASourceType(node.expression) && cases.some(isStringLiteral)) report(node.expression);
      else if (isStringLiteral(node.expression) && cases.some(namesASourceType)) report(node.expression);
    }
    // `['widget', 'evolve'].includes(todo.sourceType)`
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'includes' &&
      ts.isArrayLiteralExpression(unwrap(node.expression.expression)) &&
      node.arguments.some(namesASourceType)
    ) {
      report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return offences;
}

describe('untrusted is decided by isUntrustedTodoSource', () => {
  it('no production file compares a source type to a literal', () => {
    const offences = productionFiles(SRC_ROOT).flatMap((path) => {
      const file = relative(SRC_ROOT, path).split('\\').join('/');
      return literalSourceTypeComparisons(file, readFileSync(path, 'utf8')).filter(
        (offence) => !ALLOWED.some((allowed) => allowed.file === file && allowed.expression === offence.expression),
      );
    });
    expect(offences.map((o) => `${o.at}  ${o.expression}`)).toEqual([]);
    // Parses every production file with the TypeScript compiler: ~3 s alone,
    // past the 5 s default under the full parallel suite — budgeted like the
    // other whole-source scans (privacy.registry / privacy.broadcasts).
  }, 60_000);

  it('the one allowed mapping is still where it is pinned (a moved site must re-earn its exemption)', () => {
    for (const allowed of ALLOWED) {
      const text = readFileSync(join(SRC_ROOT, allowed.file), 'utf8');
      const found = literalSourceTypeComparisons(allowed.file, text).map((o) => o.expression);
      expect(found, allowed.file).toContain(allowed.expression);
    }
  });

  it('catches every spelling, and names file:line', () => {
    const text = [
      "// sourceType === 'widget' in a comment is not code",
      "const s = \"x.sourceType === 'widget'\";",
      "if (todo.sourceType === 'widget') {}",
      "if ('native' !== todo?.sourceType) {}",
      "if (sourceType == 'evolve') {}",
      "if ((row['sourceType'] as string) != 'native') {}",
      "if (todoSourceType === `widget`) {}",
      "switch (task.sourceType) { case 'widget': break; }",
      "if (['widget', 'evolve'].includes(task.sourceType)) {}",
      "if (isUntrustedTodoSource(task.sourceType)) {}",
      "if (task.sourceType === other.sourceType) {}",
      "switch (x?.sourceType) { case 'native': break; default: break; }",
      "switch ((x.sourceType as string)) { case `widget`: break; }",
      "switch ('widget') { case x.sourceType: break; }",
      "switch (x.sourceType) { case other.sourceType: break; }",
    ].join('\n');
    expect(literalSourceTypeComparisons('scratch.ts', text).map((o) => o.at)).toEqual([
      'scratch.ts:3', 'scratch.ts:4', 'scratch.ts:5', 'scratch.ts:6', 'scratch.ts:7', 'scratch.ts:8', 'scratch.ts:9',
      'scratch.ts:12', 'scratch.ts:13', 'scratch.ts:14',
    ]);
  });
});
