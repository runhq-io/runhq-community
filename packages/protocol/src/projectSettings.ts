/**
 * Project settings addresses — the sections of a project's Settings page and
 * the tabs of its tabbed sections.
 *
 * One vocabulary for everything that links into the page: the client's page
 * and its deep-link store, the tool catalog's requirements (a library card's
 * "Set it up" link), and the assistant's `navigate` targets. It
 * lives in the protocol so a requirement is checked by the compiler rather
 * than by a test that the client's registry happens to contain it.
 *
 * The sidebar groups the sections as the user thinks of them: the project's
 * own setup, then the settings of individual TOOLS (Preview, Git, Todo, Jobs,
 * Deploy, and an edition's own), then the Danger Zone. The ids are listed in sidebar
 * order. (`tabs` is Preview's and `github` is Git's: the ids predate their
 * move under Tools and stay, since bookmarked URLs and assistant targets name
 * them.)
 */
import type { ToolId } from './tools/index.js';
import { EDITION_SETTINGS_SECTIONS, type EditionSettingsTarget } from './edition.js';
import { insertAfter } from './registryOrder.js';

/** The sections every edition has, in sidebar order; an edition adds its own (edition.ts). */
const CORE_SETTINGS_SECTIONS = [
  'general', 'secrets', 'sdk', 'widget', 'forum', 'users', 'roles', 'sandbox', 'worktreeRules', 'coderGateway',
  'tabs', 'github', 'channels', 'jobs', 'deploy',
  'danger',
] as const;

type EditionSettingsSection = (typeof EDITION_SETTINGS_SECTIONS)[number]['section'];
export type ProjectSettingsSection = (typeof CORE_SETTINGS_SECTIONS)[number] | EditionSettingsSection;

/**
 * A settings section an edition adds (edition.ts): where it sits in the
 * sidebar, the tool it configures, its tabs, and the retired ids that land on
 * it — section ids folded into one of its tabs, and its own tab ids that were
 * renamed or moved (to one of its tabs, or to another section).
 */
export interface SettingsSectionSpec {
  section: string;
  after: string;
  tool?: string;
  tabs?: readonly string[];
  retiredSections?: Readonly<Record<string, string>>;
  retiredTabs?: Readonly<Record<string, { section: string; tab?: string }>>;
}

export const PROJECT_SETTINGS_SECTIONS: readonly ProjectSettingsSection[] = Object.freeze(
  insertAfter<ProjectSettingsSection>(
    CORE_SETTINGS_SECTIONS,
    EDITION_SETTINGS_SECTIONS.map((s: SettingsSectionSpec) => ({ id: s.section as ProjectSettingsSection, after: s.after })),
  ),
);

/** The tool each Tools-group section configures. */
const TOOL_OF_SECTION: ReadonlyMap<string, ToolId> = new Map<string, ToolId>([
  ['tabs', 'preview'],
  ['github', 'commits'],
  ['channels', 'todo'],
  ['jobs', 'jobs'],
  ['deploy', 'deploy'],
  ...EDITION_SETTINGS_SECTIONS.flatMap((s: SettingsSectionSpec) => (s.tool ? [[s.section, s.tool as ToolId] as const] : [])),
]);

/**
 * The sections that configure one TOOL, in sidebar order, and the tool each
 * configures. The page heads them "Tools" and names each one as the tool is
 * named (its catalog label), so renaming a tool renames its settings.
 */
export const PROJECT_SETTINGS_TOOL_SECTIONS: readonly { section: ProjectSettingsSection; tool: ToolId }[] = Object.freeze(
  PROJECT_SETTINGS_SECTIONS.flatMap((section) => {
    const tool = TOOL_OF_SECTION.get(section);
    return tool ? [{ section, tool }] : [];
  }),
);

/** The tool a settings section configures, if it is one of the Tools group. */
export function projectSettingsSectionTool(section: ProjectSettingsSection): ToolId | null {
  return TOOL_OF_SECTION.get(section) ?? null;
}

/** The settings section that configures a tool, if it has one — where the tool strip's gear leads. */
export function toolSettingsSection(tool: ToolId): ProjectSettingsSection | null {
  return PROJECT_SETTINGS_TOOL_SECTIONS.find((s) => s.tool === tool)?.section ?? null;
}

/** The Deploy section's tabs, in strip order. */
export const DEPLOY_SETTINGS_TABS = ['environments', 'audits', 'automation', 'tests'] as const;
export type DeploySettingsTab = (typeof DEPLOY_SETTINGS_TABS)[number];

export function isDeploySettingsTab(value: unknown): value is DeploySettingsTab {
  return typeof value === 'string' && (DEPLOY_SETTINGS_TABS as readonly string[]).includes(value);
}

type TabbedSettingsSection = 'deploy' | EditionSettingsTarget['section'];

/** A place in project settings: a section, and for a tabbed one (Deploy, an edition's) optionally one of its tabs. */
export type ProjectSettingsTarget =
  | { section: Exclude<ProjectSettingsSection, TabbedSettingsSection>; tab?: never }
  | { section: 'deploy'; tab?: DeploySettingsTab }
  | EditionSettingsTarget;

/** A tab of any tabbed section. */
export type ProjectSettingsTab = NonNullable<ProjectSettingsTarget['tab']>;

/**
 * The tabs of section `S` — never for a section this edition does not have,
 * so a surface written against a section that only some editions carry
 * (a stand-in's props, a page's state) type-checks in each.
 */
export type SettingsTabOf<S extends string> = NonNullable<Extract<ProjectSettingsTarget, { section: S }>['tab']>;

/** Each tabbed section's tabs, in strip order. */
const TABS_OF_SECTION: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['deploy', DEPLOY_SETTINGS_TABS],
  ...EDITION_SETTINGS_SECTIONS.flatMap((s: SettingsSectionSpec) => (s.tabs ? [[s.section, s.tabs] as const] : [])),
]);

/** A section's tabs, in strip order; empty for a section without tabs. */
export function projectSettingsTabs(section: ProjectSettingsSection): readonly string[] {
  return TABS_OF_SECTION.get(section) ?? [];
}

export function isProjectSettingsSection(value: unknown): value is ProjectSettingsSection {
  return typeof value === 'string' && (PROJECT_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/** One of section `section`'s tabs; false for every value when this edition has no such section. */
export function isSettingsTabOf<S extends string>(section: S, value: unknown): value is SettingsTabOf<S> {
  return typeof value === 'string' && (TABS_OF_SECTION.get(section)?.includes(value) ?? false);
}

/**
 * Section ids that were folded into a tab of another section. Bookmarked
 * `?section=` URLs, older workspace servers' assistant targets and
 * conversations that still name them must keep landing — so they are read
 * here, at the parse boundary, and nowhere else spells them.
 */
const RETIRED_SECTIONS: ReadonlyMap<string, ProjectSettingsTarget> = new Map(
  EDITION_SETTINGS_SECTIONS.flatMap((s: SettingsSectionSpec) =>
    Object.entries(s.retiredSections ?? {}).map(([old, tab]) => [old, { section: s.section, tab } as ProjectSettingsTarget] as const),
  ),
);

/** Per tabbed section: tab ids that were renamed or moved, and where each is today. */
const RETIRED_TABS: ReadonlyMap<string, Readonly<Record<string, { section: string; tab?: string }>>> = new Map(
  EDITION_SETTINGS_SECTIONS.flatMap((s: SettingsSectionSpec) => (s.retiredTabs ? [[s.section, s.retiredTabs] as const] : [])),
);

/**
 * Narrow untrusted strings — a URL's `?section=&tab=`, an assistant's
 * navigate target — to a place the page renders. Retired section ids map to
 * the tab they became and retired tabs to where they are now; a tab the
 * section does not have is dropped (the section still opens). Null when the
 * section names nothing.
 */
export function parseProjectSettingsTarget(section: unknown, tab?: unknown): ProjectSettingsTarget | null {
  if (typeof section !== 'string') return null;
  const folded = RETIRED_SECTIONS.get(section);
  if (folded) return folded;
  if (!isProjectSettingsSection(section)) return null;
  const tabs = TABS_OF_SECTION.get(section);
  if (!tabs) return { section } as ProjectSettingsTarget;
  if (typeof tab === 'string' && tabs.includes(tab)) return { section, tab } as ProjectSettingsTarget;
  const retired = RETIRED_TABS.get(section);
  const moved = typeof tab === 'string' && retired && Object.prototype.hasOwnProperty.call(retired, tab) ? retired[tab] : undefined;
  return (moved ?? { section }) as ProjectSettingsTarget;
}
