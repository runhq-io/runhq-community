import { defineTool } from '../types.js';

/**
 * The id and segment stay `commits` — saved layouts and old URLs are full of
 * them — while the surface itself became the unified "Git" tool. The retired
 * `pulls` segment aliases to it (see `LEGACY_TOOL_ALIASES`).
 */
export const commitsTool = defineTool({
  id: 'commits',
  label: 'Git',
  segment: 'commits',
  description: 'Pull requests, branches and diffs',
  summary:
    'The repository side of the project: open pull requests and their reviews, every branch and '
    + 'worktree an agent is working in, and the diff behind each one.',
  category: 'delivery',
  keywords: ['git', 'github', 'pull request', 'pr', 'branch', 'worktree', 'diff', 'merge', 'commit', 'code review'],
  status: 'stable',
  placement: 'library',
  requires: [{ what: 'a GitHub repo', section: 'github', focus: 'github-link' }],
});
