import { randomUUID } from 'crypto';
import type { Channel, Project, ProjectTabEntry } from '@runhq/server-protocol';
import { resolvePreviewStartups, type ResolvedPreviewCommand } from './resolvePreviewCommands.js';

// Only Folder is intrinsic. The legacy `activity` tab (old animated
// ProjectView) was never opt-in and is not generated for new/seeded
// projects; the client also strips it from any persisted tabs.
const INTRINSIC = [
  { id: 'folder' as const, type: 'folder' as const },
] as const;

/** A preview tab: what the project's Preview shows (a page) or runs (a dev server). */
export type PreviewTab = Extract<ProjectTabEntry, { type: 'browser' } | { type: 'terminal' }>;

/** The project's preview tabs, in display order (the intrinsic tabs left out). */
export function previewTabsOf(project: Pick<Project, 'tabs'> | null | undefined): PreviewTab[] {
  const tabs = project?.tabs;
  if (!Array.isArray(tabs)) return [];
  return tabs.filter((t): t is PreviewTab => t.type === 'browser' || t.type === 'terminal');
}

export interface PreviewTabsAddition {
  /** The page the Preview opens: an http(s) URL, e.g. the dev server's `http://localhost:<port>`. */
  url?: string;
  /** The command a Preview terminal keeps running, e.g. the dev server. */
  command?: string;
  /** The terminal tab's name. */
  name?: string;
}

export interface PreviewTabsAdded {
  /** The whole tab strip to store. */
  tabs: ProjectTabEntry[];
  /** The tabs this addition created (one already there is not added twice). */
  added: PreviewTab[];
}

/**
 * Add a page and/or a dev-server terminal to a project's tab strip — what a
 * person does in Settings › Tabs, for a job that built the app and knows what
 * it serves (`runhq preview add`). Existing tabs stay, in order; new ones go
 * after the other preview tabs and before the intrinsic ones. A tab equal to
 * one there (same URL, same command) is not added again, so re-running is
 * harmless. Returns an error message for an invalid addition.
 */
export function addPreviewTabs(
  project: Pick<Project, 'tabs'> | null | undefined,
  addition: PreviewTabsAddition,
): PreviewTabsAdded | string {
  const url = addition.url?.trim() ?? '';
  const command = addition.command?.trim() ?? '';
  const name = addition.name?.trim() ?? '';
  if (!url && !command) return 'nothing to add: pass --url (the page to show) and/or --command (the dev server to run)';
  if (name && !command) return '--name names the terminal tab, so it needs --command';
  let href: string | null = null;
  if (url) {
    let parsed: URL | null = null;
    try { parsed = new URL(url); } catch { /* refused below */ }
    // `localhost:3000` parses, as protocol `localhost:`: the scheme check refuses it too.
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      return `--url must be a full http(s) URL, such as http://localhost:5173 (got ${JSON.stringify(url)})`;
    }
    href = parsed.href;
  }

  const current = Array.isArray(project?.tabs) ? project!.tabs! : [];
  const existing = previewTabsOf(project);
  const sameUrl = (t: PreviewTab) => {
    if (t.type !== 'browser') return false;
    try { return new URL(t.url).href === href; } catch { return t.url === href; }
  };
  const added: PreviewTab[] = [];
  if (href && !existing.some(sameUrl)) added.push({ id: randomUUID(), type: 'browser', url: href });
  if (command && !existing.some((t) => t.type === 'terminal' && t.command.trim() === command)) {
    added.push({ id: randomUUID(), type: 'terminal', name: name || 'dev server', command });
  }

  const intrinsic = current.filter((t) => t.type !== 'browser' && t.type !== 'terminal');
  return {
    tabs: [...existing, ...added, ...(intrinsic.length ? intrinsic : INTRINSIC.map((e) => ({ ...e })))],
    added,
  };
}

/**
 * The terminal commands a project workspace must spawn, derived from its
 * `tabs` (the source of truth post preview→tabs migration). Each terminal tab
 * becomes a `ResolvedPreviewCommand` whose `id` is the TAB id — that id is the
 * `commandId` the spawned session is tagged with, and the client binds a tab
 * to its session via `session.commandId === tab.id`. Mirrors
 * `resolvePreviewCommands` for the channel-backed path, but sourced from
 * `project.tabs` instead of `agentConfig.previewStartCommands` (a project's
 * files-channel owner has no such agentConfig — that omission is exactly why
 * project terminals never spawned and hung on "Connecting to terminal…").
 */
export function commandsFromProjectTabs(
  project: Pick<Project, 'tabs'> | null | undefined,
): ResolvedPreviewCommand[] {
  const tabs = project?.tabs;
  if (!Array.isArray(tabs)) return [];
  const out: ResolvedPreviewCommand[] = [];
  for (const tab of tabs) {
    if (tab.type !== 'terminal') continue;
    if (typeof tab.command !== 'string' || tab.command.trim() === '') continue;
    const cmd: ResolvedPreviewCommand = { id: tab.id, command: tab.command };
    if (tab.name) cmd.name = tab.name;
    out.push(cmd);
  }
  return out;
}

/**
 * The terminal commands the LEGACY tab-reconcile paths are allowed to spawn.
 *
 * Empty in `slot` mode. There, a project's tab terminals belong to the preview
 * slot (`PreviewSlotService`), which runs them in the occupant's checkout with
 * `$PORT` exported and tears them down on every swap. If the tab reconciler
 * also spawned them — which it does whenever a client opens the project view
 * with `reconcile`/`ensureOne` — the workspace would end up running a SECOND
 * copy of the whole dev stack outside the slot, either on the commands' default
 * ports or fighting the slot's copy for the pinned one.
 *
 * The server is the only place this can be enforced across client versions, so
 * it is enforced here rather than in the client's reconcile request.
 */
export function commandsForTabReconcile(
  project: (Pick<Project, 'tabs'> & { previewMode?: string | null }) | null | undefined,
): ResolvedPreviewCommand[] {
  return commandsFromProjectTabs(project);
}

/**
 * True when the preview SLOT owns this project's processes, so the legacy
 * tab-reconcile paths must spawn nothing at all.
 *
 * Callers must branch on this rather than on an empty command list: they treat
 * "no tab commands" as permission to fall back to the channel's legacy
 * `previewStartCommands` / `startingCommand`, which would spawn a second dev
 * stack outside the slot just the same.
 */
export function slotOwnsProcesses(
  project: { previewMode?: string | null } | null | undefined,
): boolean {
  return project?.previewMode === 'slot';
}

/**
 * Build a project's tab strip from its preview/browser channels.
 * channel-derived browser/terminal entries lead, in the given channel order;
 * the intrinsic folder tab is last (furthest-right).
 */
export function tabsFromPreviewChannels(channels: Channel[]): ProjectTabEntry[] {
  const out: ProjectTabEntry[] = [];
  for (const ch of channels) {
    const entries: ProjectTabEntry[] = resolvePreviewStartups(ch);
    out.push(...entries);
  }
  out.push(...INTRINSIC.map(e => ({ ...e })));
  return out;
}
