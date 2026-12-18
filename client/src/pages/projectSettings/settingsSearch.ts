/**
 * Search across Project settings — every section, every tab of the tabbed
 * sections (the CRM's pages, Deploy's tabs) and the cards and fields on them,
 * so "deploy command" or "twilio" finds its place without knowing which
 * section holds it.
 *
 * Places (sections and tabs) are indexed from the same lists the rail and the
 * tab strips draw from, so they cannot drift. Cards and fields are listed in
 * {@link SETTINGS_FIELDS}: each names the place it is on and the words the
 * page itself shows for it (its card title, its label), which is what
 * {@link revealSettingsField} looks for on the page to scroll it into view.
 */
import type { ProjectSettingsTarget } from '@runhq/ui';
import { CRM_SETTINGS_FIELDS } from '@/components/crm-settings/crmSettingsSearch';
import { PUBLIC_PAGE_SETTINGS_FIELDS, WIDGET_SETTINGS_FIELDS } from '@/components/widget/widgetSettingsSearch';

/**
 * Words the page draws: as written, or — where the page translates them — the
 * key of the `projects` namespace it draws them from.
 */
export type PageText = string | { t: string };

/** A field or card on a settings page, and the words the page shows for it. */
export interface SettingsField {
  place: ProjectSettingsTarget;
  /** The card's title as the page draws it — or, for a card itself, its title. */
  card?: PageText;
  /** The field's label as the page draws it; absent for a card. */
  label?: PageText;
  /* Neither card nor label: more words for the place (section or tab) itself. */
  /** Other words people search for it by. */
  keywords?: readonly string[];
}

/** One search hit: where it is, what it is called, and how to find it on the page. */
export interface SettingsSearchItem {
  id: string;
  place: ProjectSettingsTarget;
  /** What the result says. */
  title: string;
  /** Where it is: section, then tab, then card (each only when it is not the title). */
  path: readonly string[];
  /** What to find on the page once it is open; absent for a section or tab itself. */
  anchor?: { card?: string; label?: string };
  /** Searched, never shown. */
  keywords: readonly string[];
}

/** A section or tab, as the rail or a tab strip names it. */
export interface SettingsPlaceMeta {
  label: string;
  purpose?: string;
}

const deploy = (tab: 'environments' | 'audits' | 'automation' | 'tests'): ProjectSettingsTarget => ({ section: 'deploy', tab });
type CrmTab = Extract<ProjectSettingsTarget, { section: 'crm' }>['tab'] & string;

/**
 * The cards and fields of each page, in rail order. A card title or label here
 * must be the words the page draws, or the page opens without pointing at it.
 */
export const SETTINGS_FIELDS: readonly SettingsField[] = [
  // General
  { place: { section: 'general' }, card: { t: 'generalSettings' }, label: { t: 'projectName' }, keywords: ['project name', 'rename'] },
  { place: { section: 'general' }, card: { t: 'generalSettings' }, label: { t: 'agentStartFolder' }, keywords: ['folder', 'directory', 'path', 'working directory', 'cwd'] },
  // Public page (the widget's module: absent from a Community build)
  ...PUBLIC_PAGE_SETTINGS_FIELDS,
  // Secrets
  { place: { section: 'secrets' }, keywords: ['env', '.env', 'environment variables', 'api key', 'token', 'password'] },
  // SDK, Widget, Forum, Roles (the widget's own module: absent from a Community build)
  ...WIDGET_SETTINGS_FIELDS,
  // Sandbox
  { place: { section: 'sandbox' }, card: 'Jobs and terminals', label: 'Sandbox', keywords: ['isolation', 'docker'] },
  { place: { section: 'sandbox' }, card: 'Jobs and terminals', label: 'Trusted project', keywords: ['trust'] },
  { place: { section: 'sandbox' }, card: 'Allowed folders', keywords: ['mounts', 'paths', 'access'] },
  // Worktree rules
  { place: { section: 'worktreeRules' }, card: 'Widget tickets' },
  { place: { section: 'coderGateway' }, keywords: ['gateway', 'litellm', 'bedrock', 'vertex', 'ollama', 'base url', 'anthropic_base_url', 'model provider'] },
  { place: { section: 'coderGateway' }, card: 'Claude Code', label: { t: 'coderGatewayBaseUrl' } },
  { place: { section: 'coderGateway' }, card: 'Claude Code', label: { t: 'coderGatewayAuthToken' }, keywords: ['token', 'key'] },
  { place: { section: 'coderGateway' }, card: 'Codex', label: { t: 'coderGatewayBaseUrl' } },
  { place: { section: 'coderGateway' }, card: 'Codex', label: { t: 'coderGatewayApiKey' }, keywords: ['key'] },
  { place: { section: 'worktreeRules' }, card: 'Blocked paths', keywords: ['deny', 'hidden files', 'read'] },
  // Preview
  { place: { section: 'tabs' }, card: 'Set up with AI' },
  { place: { section: 'tabs' }, card: 'Commands', label: { t: 'prPreviewSetupCommandLabel' }, keywords: ['install command', 'setup command'] },
  { place: { section: 'tabs' }, card: 'Commands', label: { t: 'prPreviewStartCommandsLabel' }, keywords: ['start command', 'dev server', 'run'] },
  { place: { section: 'tabs' }, label: { t: 'previewFieldAddress' }, keywords: ['port', 'url'] },
  // Git
  { place: { section: 'github' }, card: 'Link a repository', keywords: ['github', 'repo', 'connect'] },
  { place: { section: 'github' }, label: 'Base branch', keywords: ['main', 'master', 'default branch'] },
  // Todo
  { place: { section: 'channels' }, card: 'Channels', keywords: ['task channels', 'todo'] },
  // Jobs
  { place: { section: 'jobs' }, card: 'Automation', label: 'Audit pull requests', keywords: ['review', 'pr'] },
  { place: { section: 'jobs' }, card: 'Automation', label: 'Fix what the audit finds' },
  { place: { section: 'jobs' }, card: 'Automation', label: 'Resolve merge conflicts', keywords: ['rebase', 'conflict'] },
  { place: { section: 'jobs' }, card: 'Automation', label: 'Merge when ready', keywords: ['auto merge', 'automerge'] },
  { place: { section: 'jobs' }, card: 'Automation', label: 'Auto-sync local base branch', keywords: ['pull', 'sync'] },
  { place: { section: 'jobs' }, card: 'Shipped jobs', keywords: ['auto close', 'archive', 'close jobs'] },
  { place: { section: 'jobs' }, card: 'Shipped jobs', label: 'Deployed to' },
  // Deploy › Environments
  { place: deploy('environments'), label: 'Branch' },
  { place: deploy('environments'), label: 'URL', keywords: ['address', 'domain'] },
  { place: deploy('environments'), label: 'Color', keywords: ['colour', 'badge'] },
  { place: deploy('environments'), label: 'Test command', keywords: ['tests', 'ci'] },
  { place: deploy('environments'), label: 'Deploy command', keywords: ['ship', 'release', 'script'] },
  { place: deploy('environments'), label: 'After a deploy' },
  { place: deploy('environments'), label: 'History', keywords: ['changes', 'log'] },
  // Deploy › Audits
  { place: deploy('audits'), label: 'Instructions', keywords: ['prompt'] },
  { place: deploy('audits'), label: 'Skill repo' },
  { place: deploy('audits'), label: 'Skill name' },
  { place: deploy('audits'), label: 'What it reviews' },
  { place: deploy('audits'), label: 'Blocks the deploy at', keywords: ['severity', 'gate'] },
  { place: deploy('audits'), label: 'Fix what it blocks' },
  { place: deploy('audits'), label: 'Run by default' },
  { place: deploy('audits'), label: 'Cooldown' },
  // Deploy › Automation
  { place: deploy('automation'), card: 'Automation', label: 'Deploy after merging', keywords: ['auto deploy', 'continuous deployment'] },
  { place: deploy('automation'), card: 'Automation', label: 'Fix failed deploys', keywords: ['retry', 'tries'] },
  // Deploy › Tests
  { place: deploy('tests'), card: 'Tests', keywords: ['test command', 'ci'] },
  // Sales & Support (its own module: the paid CRM's, absent from a Community build)
  ...CRM_SETTINGS_FIELDS,
  // Danger zone
  { place: { section: 'danger' }, card: { t: 'deleteProject' }, keywords: ['remove', 'destroy'] },
];

/** The names of the places the index walks: the rail's sections, the CRM's pages, Deploy's tabs. */
export interface SettingsPlaces {
  sections: ReadonlyMap<ProjectSettingsTarget['section'], SettingsPlaceMeta>;
  crmTabs: ReadonlyMap<CrmTab, SettingsPlaceMeta>;
  deployTabs: ReadonlyMap<Extract<ProjectSettingsTarget, { section: 'deploy' }>['tab'] & string, SettingsPlaceMeta>;
}

const placeKey = (place: ProjectSettingsTarget) => (place.tab ? `${place.section}/${place.tab}` : place.section);

/** Section, then tab — the names of where a place is. */
function placePath(place: ProjectSettingsTarget, places: SettingsPlaces): string[] {
  const section = places.sections.get(place.section)?.label ?? place.section;
  const tab = place.section === 'crm' && place.tab ? places.crmTabs.get(place.tab)?.label
    : place.section === 'deploy' && place.tab ? places.deployTabs.get(place.tab)?.label
      : undefined;
  return tab ? [section, tab] : [section];
}

/**
 * Everything searchable: each section, each tab, then each card and field.
 * `translate` reads a {@link PageText} key as the page does.
 */
export function buildSettingsSearchIndex(
  places: SettingsPlaces,
  translate: (key: string) => string,
  fields: readonly SettingsField[] = SETTINGS_FIELDS,
): SettingsSearchItem[] {
  const text = (value: PageText | undefined) => (value === undefined ? undefined : typeof value === 'string' ? value : translate(value.t));
  // Words a field entry gives the place itself.
  const placeWords = new Map<string, string[]>();
  for (const field of fields) {
    if (field.card || field.label) continue;
    const key = placeKey(field.place);
    placeWords.set(key, [...(placeWords.get(key) ?? []), ...(field.keywords ?? [])]);
  }
  const placeItem = (place: ProjectSettingsTarget, meta: SettingsPlaceMeta, path: string[]): SettingsSearchItem => ({
    id: placeKey(place),
    place,
    title: meta.label,
    path,
    keywords: [...(meta.purpose ? [meta.purpose] : []), ...(placeWords.get(placeKey(place)) ?? [])],
  });

  const items: SettingsSearchItem[] = [];
  for (const [section, meta] of places.sections) {
    items.push(placeItem({ section } as ProjectSettingsTarget, meta, []));
    if (section === 'crm') {
      for (const [tab, tabMeta] of places.crmTabs) items.push(placeItem({ section: 'crm', tab }, tabMeta, [meta.label]));
    }
    if (section === 'deploy') {
      for (const [tab, tabMeta] of places.deployTabs) items.push(placeItem({ section: 'deploy', tab }, tabMeta, [meta.label]));
    }
  }
  const known = new Set(places.sections.keys());
  for (const field of fields) {
    // A section this page does not draw (none today) has nothing to open.
    if (!known.has(field.place.section)) continue;
    const card = text(field.card);
    const label = text(field.label);
    const title = label ?? card;
    if (!title) continue;
    const path = placePath(field.place, places);
    if (label && card) path.push(card);
    items.push({
      id: `${placeKey(field.place)}#${card ?? ''}#${label ?? ''}`,
      place: field.place,
      title,
      path,
      anchor: { card, label },
      keywords: field.keywords ?? [],
    });
  }
  return items;
}

/** Lower-case, accents and punctuation folded to spaces. */
export function normalizeSearchText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const words = (text: string) => normalizeSearchText(text).split(' ').filter(Boolean);

/**
 * How well an item answers a query, or 0 for no match. Every query word must
 * start a word somewhere in the item (its title, where it is, or its
 * keywords); the title outranks where it is, which outranks its keywords.
 */
export function scoreSettingsItem(item: SettingsSearchItem, query: string): number {
  const q = words(query);
  if (q.length === 0) return 0;
  const title = words(item.title);
  const path = item.path.flatMap(words);
  const keywords = item.keywords.flatMap(words);
  const titleText = title.join(' ');
  const queryText = q.join(' ');
  let score = 0;
  for (const word of q) {
    if (title.some((w) => w.startsWith(word))) score += 10;
    else if (path.some((w) => w.startsWith(word))) score += 4;
    else if (keywords.some((w) => w.startsWith(word))) score += 2;
    else return 0;
  }
  if (titleText === queryText) score += 30;
  else if (titleText.startsWith(queryText)) score += 15;
  // A section or tab beats a field that shares its words.
  if (!item.anchor) score += 1;
  return score;
}

/** The items matching a query, best first (index order among equals). */
export function searchSettings(items: readonly SettingsSearchItem[], query: string, limit = 30): SettingsSearchItem[] {
  return items
    .map((item, i) => ({ item, i, score: scoreSettingsItem(item, query) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((r) => r.item);
}

// ── Finding the hit on the page ────────────────────────────────────────────

/** An element's own text, as the search reads it. */
const textOf = (el: Element) => normalizeSearchText(el.textContent ?? '');

/** The elements that carry a card's title or a field's label. */
const TITLE_SELECTOR = 'h2, h3, h4, legend';
const LABEL_SELECTOR = 'label, legend, h3, h4, th, [role="switch"], div, span, p, button';

/** The card (a `section`) whose title reads `card`. */
function findCard(root: ParentNode, card: string): HTMLElement | null {
  const want = normalizeSearchText(card);
  for (const heading of root.querySelectorAll(TITLE_SELECTOR)) {
    if (textOf(heading) === want) return (heading.closest('section') as HTMLElement | null) ?? (heading as HTMLElement);
  }
  return null;
}

/** The innermost element whose whole text reads `label`. */
function findLabel(root: ParentNode, label: string): HTMLElement | null {
  const want = normalizeSearchText(label);
  for (const el of root.querySelectorAll<HTMLElement>(LABEL_SELECTOR)) {
    if (textOf(el) !== want) continue;
    // Innermost: no child carries the same text on its own.
    if ([...el.children].some((child) => textOf(child) === want)) continue;
    return el;
  }
  // A switch named only by its aria-label.
  for (const el of root.querySelectorAll<HTMLElement>('[aria-label]')) {
    if (normalizeSearchText(el.getAttribute('aria-label') ?? '') === want) return el;
  }
  return null;
}

const CONTROL_SELECTOR = 'input:not([type=hidden]), select, textarea, [role="switch"]';

/**
 * The row a label heads: its nearest ancestor that holds a control (the
 * label's form row, a switch's row) — never past its card or the page. A
 * label with no control near it (a list's heading) is its own row.
 */
function rowOf(el: HTMLElement, root: Element, card: HTMLElement | null): HTMLElement {
  const stop = card ?? root;
  for (let row: HTMLElement | null = el; row && row !== stop && row !== root; row = row.parentElement) {
    if (row.matches(CONTROL_SELECTOR) || row.querySelector(CONTROL_SELECTOR)) return row;
  }
  return el;
}

/** Where an anchor is on the page now, or null while it has not drawn. */
export function locateSettingsAnchor(root: Element, anchor: { card?: string; label?: string }): HTMLElement | null {
  const card = anchor.card ? findCard(root, anchor.card) : null;
  if (anchor.label) {
    const label = findLabel(card ?? root, anchor.label) ?? (card ? findLabel(root, anchor.label) : null);
    if (label) return rowOf(label, root, card && card.contains(label) ? card : null);
  }
  return card;
}

const HIGHLIGHT = ['rounded-lg', 'ring-2', 'ring-blue-400/70', 'ring-offset-4', 'ring-offset-slate-900'];
const HIGHLIGHT_MS = 2400;
/** Sections draw what they load: how long to wait for the hit to appear. */
const WAIT_MS = 3000;

/**
 * Scroll the hit into view and ring it for a moment, waiting (up to a few
 * seconds) for a section that loads its contents to draw it. Returns the
 * cancel: a newer search or leaving the page stops the wait and the ring.
 */
export function revealSettingsField(root: HTMLElement, anchor: { card?: string; label?: string }): () => void {
  let done = false;
  let ringTimer: ReturnType<typeof setTimeout> | undefined;
  let ringed: HTMLElement | null = null;
  let observer: MutationObserver | null = null;

  const finish = () => {
    done = true;
    observer?.disconnect();
    clearTimeout(waitTimer);
  };

  const attempt = () => {
    if (done) return true;
    const hit = locateSettingsAnchor(root, anchor);
    if (!hit) return false;
    finish();
    hit.scrollIntoView({ block: 'center', behavior: 'smooth' });
    hit.classList.add(...HIGHLIGHT);
    ringed = hit;
    ringTimer = setTimeout(() => { hit.classList.remove(...HIGHLIGHT); ringed = null; }, HIGHLIGHT_MS);
    // A field takes the focus, so typing edits it; a card only shows where it is.
    if (anchor.label) {
      const control = hit.matches(CONTROL_SELECTOR) ? hit : hit.querySelector<HTMLElement>(CONTROL_SELECTOR);
      control?.focus({ preventScroll: true });
    }
    return true;
  };

  const waitTimer = setTimeout(finish, WAIT_MS);
  if (!attempt()) {
    observer = new MutationObserver(() => { attempt(); });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
  }

  return () => {
    finish();
    clearTimeout(ringTimer);
    ringed?.classList.remove(...HIGHLIGHT);
  };
}
