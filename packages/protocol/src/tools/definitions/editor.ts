import { defineTool } from '../types.js';

/**
 * Parked: the tool works and a URL still opens it, but the library does not
 * offer it while the Files tool and the Git tool's code browser cover most of
 * what it does. Unparking is `status: 'stable'`.
 */
export const editorTool = defineTool({
  id: 'editor',
  label: 'Editor',
  segment: 'editor',
  description: 'Edit code in the project folder',
  summary: 'An editable workspace over the project folder: a file tree, open tabs, and search across files.',
  category: 'workspace',
  keywords: ['code', 'edit', 'ide', 'search', 'write'],
  status: 'parked',
  placement: 'library',
});
