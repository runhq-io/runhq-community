/**
 * Some older agent messages emitted JSON fences in prose form, for example
 * `- ```json { ... }` or with the JSON object on the same line as the fence.
 * Normalize those shapes so Markdown can parse them as fenced code blocks.
 */
export function normalizeJsonCodeFences(content: string): string {
  if (!content || !content.includes('```')) return content;

  return content
    .replace(/(^|\n)[ \t]*[-\u2013\u2014][ \t]+(```+[ \t]*json\b)/gi, '$1$2')
    .replace(/([^\n])(```+[ \t]*json\b)/gi, '$1\n$2')
    .replace(/(^|\n)([ \t]{0,3}```+[ \t]*json\b)[ \t]+(?=[{[])/gi, '$1$2\n')
    .replace(/([}\]])[ \t]*(```+)(?=$|\n)/g, '$1\n$2');
}
