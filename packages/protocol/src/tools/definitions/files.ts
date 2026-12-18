import { defineTool } from '../types.js';

export const filesTool = defineTool({
  id: 'files',
  label: 'Files',
  segment: 'files',
  description: 'Browse project files',
  summary:
    'A file manager over the project folder: browse the tree, open a file, upload, rename and delete.',
  category: 'workspace',
  keywords: ['file', 'folder', 'upload', 'download', 'tree', 'browse'],
  status: 'stable',
  placement: 'strip',
});
