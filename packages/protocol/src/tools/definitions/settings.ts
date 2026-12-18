import { defineTool } from '../types.js';

export const settingsTool = defineTool({
  id: 'settings',
  label: 'Settings',
  segment: 'settings',
  description: 'Project setup, secrets and integrations',
  summary:
    'Everything about this project that is configured rather than done: its name and branding, the '
    + 'integrations the other tools read, its secrets, permissions and channels.',
  category: 'project',
  keywords: ['configure', 'integrations', 'secrets', 'permissions', 'github', 'stripe', 'twilio', 'widget', 'preferences'],
  status: 'stable',
  placement: 'strip',
});
