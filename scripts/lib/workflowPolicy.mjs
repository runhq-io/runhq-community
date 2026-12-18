/**
 * GitHub Actions workflow policy for the public repository (no dependencies;
 * line-based, so it needs no YAML parser and cannot be fooled by anchors —
 * anything it can't classify is a violation):
 *
 *   - every `uses:` of a remote action/reusable workflow is pinned to a full
 *     40-hex commit SHA (tags and branches are mutable);
 *   - no `pull_request_target` trigger (it runs fork code with write tokens);
 *   - a top-level `permissions:` key exists (least-privilege default).
 */
export function checkWorkflow(file, text) {
  const out = [];
  const lines = text.split('\n');
  let topPermissions = false;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$/, '');
    if (/^permissions\s*:/.test(line)) topPermissions = true;
    if (/\bpull_request_target\b/.test(line)) {
      out.push({ file, line: i + 1, column: 1, rule: 'workflow-pull-request-target', description: 'pull_request_target is banned', match: raw.trim() });
    }
    const m = /^\s*(?:-\s*)?uses\s*:\s*["']?([^"'\s]+)["']?\s*$/.exec(line);
    if (m && !/^[>|]/.test(m[1])) {
      const ref = m[1];
      if (ref.startsWith('./')) return; // local action in this repository
      if (ref.startsWith('docker://')) {
        if (!/@sha256:[0-9a-f]{64}$/.test(ref)) out.push({ file, line: i + 1, column: 1, rule: 'workflow-unpinned', description: 'docker action not pinned by digest', match: ref });
        return;
      }
      if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+@[0-9a-f]{40}$/.test(ref)) {
        out.push({ file, line: i + 1, column: 1, rule: 'workflow-unpinned', description: 'action not pinned to a full commit SHA', match: ref });
      }
    } else if (/^\s*(?:-\s*)?uses\s*:/.test(line)) {
      out.push({ file, line: i + 1, column: 1, rule: 'workflow-unparsed', description: 'could not parse this uses: line', match: raw.trim() });
    }
  });
  if (!topPermissions) out.push({ file, line: 0, column: 0, rule: 'workflow-permissions', description: 'no top-level permissions: (set read-all or narrower)', match: file });
  return out;
}
