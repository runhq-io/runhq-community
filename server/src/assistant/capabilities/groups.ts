import type { CapabilityGroup } from './types.js';

/** Native groups' paragraphs, in the same `- id: text` form as renderModuleDescriptions. */
export function renderGroupDescriptions(groups: readonly CapabilityGroup[]): string {
  return groups.map((g) => `- ${g.id}: ${g.describe}`).join('\n');
}
