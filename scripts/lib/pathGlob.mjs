/**
 * Path globs for repository-relative POSIX paths (no dependencies).
 *
 * Supported syntax — deliberately the small, unambiguous subset the export
 * manifest needs, so a glob means the same thing to every reader:
 *
 *   `**`      any number of whole path segments (including none); must be a
 *             segment of its own: `a/**`, or `**` followed by `/b`
 *   `*`       any run of characters inside one segment (never `/`)
 *   `?`       one character inside one segment
 *   `{a,b}`   alternation (no nesting)
 *
 * Every other character is literal. Dotfiles are matched like any other name
 * (an allowlist must be able to list `.github/**`).
 */

const cache = new Map();

/** Throws on syntax this module does not support, so typos fail loudly. */
export function assertValidGlob(glob) {
  if (typeof glob !== 'string' || glob.length === 0) throw new Error('glob must be a non-empty string');
  if (glob.startsWith('/') || glob.startsWith('./')) throw new Error(`glob "${glob}" must be repo-relative (no leading "/" or "./")`);
  if (glob.includes('\\')) throw new Error(`glob "${glob}" must use "/" separators`);
  if (glob.split('/').some((seg) => seg === '..' || seg === '.')) throw new Error(`glob "${glob}" may not contain "." or ".." segments`);
  for (const seg of glob.split('/')) {
    if (seg.includes('**') && seg !== '**') throw new Error(`glob "${glob}": "**" must be a whole path segment`);
  }
  let depth = 0;
  for (const ch of glob) {
    if (ch === '{') { depth += 1; if (depth > 1) throw new Error(`glob "${glob}": nested braces are not supported`); }
    if (ch === '}') { depth -= 1; if (depth < 0) throw new Error(`glob "${glob}": unbalanced "}"`); }
    if (ch === '[' || ch === ']') throw new Error(`glob "${glob}": character classes are not supported`);
  }
  if (depth !== 0) throw new Error(`glob "${glob}": unbalanced "{"`);
}

function escapeRe(s) {
  return s.replace(/[.+^$()|[\]\\]/g, '\\$&');
}

function segmentToRe(seg) {
  let out = '';
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else if (ch === '{') {
      const end = seg.indexOf('}', i);
      const alts = seg.slice(i + 1, end).split(',').map((a) => segmentToRe(a));
      out += `(?:${alts.join('|')})`;
      i = end;
    } else out += escapeRe(ch);
  }
  return out;
}

/** Compile a glob to an anchored RegExp (cached). */
export function globToRegExp(glob) {
  const hit = cache.get(glob);
  if (hit) return hit;
  assertValidGlob(glob);
  const segs = glob.split('/');
  let re = '^';
  for (let i = 0; i < segs.length; i += 1) {
    const last = i === segs.length - 1;
    if (segs[i] === '**') {
      // `a/**` matches everything under a; `**/b` and `a/**/b` match zero or more dirs.
      re += last ? '.*' : '(?:[^/]+/)*';
    } else {
      re += segmentToRe(segs[i]) + (last ? '' : '/');
    }
  }
  re += '$';
  const compiled = new RegExp(re);
  cache.set(glob, compiled);
  return compiled;
}

export function matchesGlob(path, glob) {
  return globToRegExp(glob).test(path);
}

export function matchesAny(path, globs) {
  for (const g of globs) if (globToRegExp(g).test(path)) return true;
  return false;
}
