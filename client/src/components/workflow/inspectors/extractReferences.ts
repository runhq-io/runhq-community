// Client-side mirror of the server's `templating.extractReferences`. We
// keep a separate copy rather than importing from the server package so
// the inspector remains a pure client-side dependency. The two
// implementations MUST stay in sync — the server's runtime resolver and
// the client's static checker would otherwise disagree on what counts as
// a reference.

const PLACEHOLDER = /\{\{\s*([\w$][\w$.]*)\s*\}\}/g;

/**
 * Pull every `{{path}}` reference out of a template string. Returns an
 * empty array for non-string input (the inspector calls this on
 * arbitrary `node.data.*` values that may be undefined).
 */
export function extractReferencesFromTemplate(template: unknown): string[] {
  if (typeof template !== 'string') return [];
  const matches = template.matchAll(PLACEHOLDER);
  const out: string[] = [];
  for (const m of matches) out.push(m[1]);
  return out;
}
