import { defineTool } from '../types.js';

export const previewTool = defineTool({
  id: 'preview',
  label: 'Preview',
  segment: 'preview',
  description: 'Your running app and terminals',
  summary:
    'The running app and a shell next to it: browser panes over your dev servers, terminals in the '
    + 'project folder, and the process manager behind both.',
  category: 'workspace',
  keywords: ['browser', 'terminal', 'shell', 'dev server', 'localhost', 'workspace', 'run'],
  status: 'stable',
  placement: 'strip',
});
