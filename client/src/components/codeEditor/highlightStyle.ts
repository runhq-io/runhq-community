/**
 * The code token colours — shared by the Files editor (CodeEditor) and the
 * diff view (diff/highlightDiff), so the two can never drift apart.
 *
 * Every colour is a palette variable (client/tailwind.config.js), so code
 * reads right in Dark, Daylight and Sand: the light themes mirror each
 * family, keeping the contrast. Roles follow the familiar One Dark split:
 * keywords lilac, strings sage, numbers and constants apricot, functions the
 * accent, types lagoon, comments faint.
 */
import { HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';

/** A palette colour, as the theme on <html> sets it. */
export const paletteColor = (family: string, step: number, alpha?: number): string =>
  alpha === undefined ? `rgb(var(--${family}-${step}))` : `rgb(var(--${family}-${step}) / ${alpha})`;

const c = paletteColor;

export const codeHighlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.modifier], color: c('violet', 300) },
  { tag: [t.string, t.special(t.string), t.regexp, t.inserted], color: c('emerald', 300) },
  { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.name), t.standard(t.name)], color: c('orange', 300) },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: c('blue', 300) },
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: c('teal', 300) },
  { tag: [t.propertyName, t.attributeName], color: c('red', 300) },
  { tag: [t.variableName, t.definition(t.variableName)], color: c('slate', 200) },
  { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: c('slate', 400) },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: c('slate', 500), fontStyle: 'italic' },
  { tag: [t.meta, t.processingInstruction], color: c('slate', 400) },
  { tag: t.heading, color: c('blue', 300), fontWeight: '600' },
  { tag: t.strong, fontWeight: '600' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.link, color: c('blue', 300), textDecoration: 'underline' },
  { tag: [t.deleted, t.invalid], color: c('rose', 300) },
]);
