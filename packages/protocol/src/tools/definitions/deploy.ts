import { defineTool } from '../types.js';

export const deployTool = defineTool({
  id: 'deploy',
  label: 'Deploy',
  segment: 'deploy',
  description: 'Ship to your environments',
  summary:
    'Ship it: an environment per target, the live output of the run, the history of every deploy, and '
    + 'the tickets each one carried to production.',
  category: 'delivery',
  keywords: ['ship', 'release', 'production', 'staging', 'environment', 'build', 'rollout', 'cd'],
  status: 'stable',
  placement: 'strip',
  requires: [{ what: 'a deploy environment', section: 'deploy', focus: 'deploy-environments' }],
  dashboard: [
    { key: 'awaiting', title: 'Awaiting deploy', surfaces: ['project'], weight: 140, size: 'metric' },
  ],
});
