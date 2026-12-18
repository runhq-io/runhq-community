import { isToolId, resolveToolDestination, toolPlaceLabel, projectSettingsSectionTool, TOOLS, type ProjectSettingsTarget } from '@runhq/ui';
import { CRM_SETTINGS_TAB_META } from '../../crm-settings/crmSettingsTabs';

/**
 * A settings-section id as a menu label: `github` → "Github", `api-keys` →
 * "Api keys", `deployKeys` → "Deploy keys".
 *
 * Shared by everything that names a SURFACE to a human — the assistant's
 * action log ("Opened Server settings › Team") and the chat sidebar's
 * "Viewing:" line — so the same section is never spelled two ways.
 */
export function humanizeSection(section: string): string {
  const words = section.replace(/[-_]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A place in project settings as menu labels: `{ section: 'crm', tab: 'payments' }`
 * → ["CRM", "Payments"]. A section that configures a tool is named as the tool
 * is (the sidebar's own label for it); the rest are humanized ids.
 */
export function projectSettingsLabels({ section, tab }: ProjectSettingsTarget): string[] {
  const tool = projectSettingsSectionTool(section);
  const tabLabel = tab && (CRM_SETTINGS_TAB_META.find((t) => t.id === tab)?.label ?? humanizeSection(tab));
  return [tool ? TOOLS[tool].label : humanizeSection(section), ...(tabLabel ? [tabLabel] : [])];
}

/**
 * A place inside a tool's own strip (`ToolPlaces`), as that strip labels it:
 * a view → "Section › View", a retired id as the place it became. Anything
 * else is a humanized id.
 */
export function toolSectionLabel(tool: string, section: string): string {
  const destination = isToolId(tool) ? resolveToolDestination(tool, section) : undefined;
  if (destination?.kind === 'place') return toolPlaceLabel(tool as Parameters<typeof toolPlaceLabel>[0], destination.place);
  return humanizeSection(section);
}
