// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_SETTINGS_SECTIONS } from '@runhq/ui';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import en from '../../../../packages/ui/src/i18n/locales/en/projects.json';
import {
  SETTINGS_FIELDS,
  buildSettingsSearchIndex,
  locateSettingsAnchor,
  normalizeSearchText,
  revealSettingsField,
  searchSettings,
  type SettingsPlaces,
} from './settingsSearch';

const translate = (key: string) => (en as Record<string, string>)[key] ?? key;

const places: SettingsPlaces = {
  sections: new Map(PROJECT_SETTINGS_SECTIONS.map((id) => [id, { label: ({
    general: 'General', secrets: 'Secrets', sdk: 'SDK', widget: 'Widget', forum: 'Forum', users: 'Users', roles: 'Roles',
    sandbox: 'Sandbox', worktreeRules: 'Worktree rules', coderGateway: 'Coder gateway', tabs: 'Preview', github: 'Git', crm: 'Sales & Support',
    channels: 'Tickets', jobs: 'Jobs', deploy: 'Deploy', danger: 'Danger zone',
  } as Record<string, string>)[id], purpose: id === 'secrets' ? "Stored in this project's .env." : undefined }])),
  crmTabs: new Map([['phone', { label: 'Phone', purpose: 'Calls, texts and WhatsApp, through your Twilio account.' }], ['email', { label: 'Email' }]]),
  deployTabs: new Map([['environments', { label: 'Environments' }], ['audits', { label: 'Audits' }], ['automation', { label: 'Automation' }], ['tests', { label: 'Tests' }]]),
};

const index = buildSettingsSearchIndex(places, translate);
const titles = (query: string) => searchSettings(index, query).map((item) => [item.title, ...item.path].join(' / '));

describe('the settings search', () => {
  it('finds a field in another section by its label, with where it is', () => {
    const [top] = searchSettings(index, 'deploy command');
    expect(top.title).toBe('Deploy command');
    expect(top.path).toEqual(['Deploy', 'Environments']);
    expect(top.place).toEqual({ section: 'deploy', tab: 'environments' });
    expect(top.anchor).toEqual({ card: undefined, label: 'Deploy command' });
  });

  it('matches word prefixes in any order, across title, place and purpose', () => {
    expect(titles('api key')).toContain('Secrets'); // the section, by its own words
    expect(titles('env')).toContain('Secrets'); // by its purpose
    expect(titles('folder start')[0]).toBe('Start folder / General / Name and folder');
  });

  it.runIf(IS_COMMUNITY)('finds nothing of a section this edition does not have', () => {
    expect(titles('twilio')).toEqual([]);
    expect(titles('sid')).toEqual([]);
  });

  it.runIf(IS_COMMUNITY)('finds nothing of a card this edition does not draw', () => {
    // General's Public page is the cloud's (the widget's public page); Community draws no such card.
    expect(titles('public page')).toEqual([]);
    expect(titles('cover')).toEqual([]);
  });

  it('ranks a section above the fields that share its name', () => {
    expect(titles('sandbox')[0]).toBe('Sandbox');
  });

  it('draws translated labels as the page does', () => {
    expect(titles('setup')).toContain('Setup / Preview / Commands');
  });

  it('finds nothing for words nothing starts with', () => {
    expect(searchSettings(index, 'zzz')).toEqual([]);
    expect(searchSettings(index, '   ')).toEqual([]);
  });

  it('folds case, accents and punctuation', () => {
    expect(normalizeSearchText('  Auto-Build  Café ')).toBe('auto build cafe');
  });

  it('gives every hit its own id', () => {
    const ids = index.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

/** Every non-test source file of the client, read once. */
function clientSources(dir = join(__dirname, '../..')): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return clientSources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && path !== __filename.replace(/\.test\.ts$/, '.ts') ? [readFileSync(path, 'utf8')] : [];
  });
}

describe('the field list', () => {
  // A card title or label that no page draws any more would open its page
  // without pointing at anything: each must still be in the client's source.
  it('names only words some page still draws', () => {
    const sources = clientSources().join('\n');
    const missing: string[] = [];
    for (const field of SETTINGS_FIELDS) {
      for (const text of [field.card, field.label]) {
        if (text === undefined) continue;
        if (typeof text !== 'string') {
          if (!(text.t in en)) missing.push(`t:${text.t}`);
          continue;
        }
        const quoted = [`"${text}"`, `'${text}'`, `>${text}<`, `{${JSON.stringify(text)}}`];
        if (!quoted.some((q) => sources.includes(q))) missing.push(text);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('finding the hit on the page', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  const PAGE_HTML = `
    <section><div><h3>Name and folder</h3></div>
      <div class="space-y-4">
        <div id="name-row"><div><div><label for="n">Name</label></div></div><div><input id="n"></div></div>
      </div>
    </section>
    <section><div><h3>Delivery</h3></div>
      <div class="space-y-4">
        <div id="other-name-row"><div><label>Name</label></div><div><input></div></div>
      </div>
    </section>`;
  const page = () => {
    document.body.innerHTML = `<div id="root">${PAGE_HTML}</div>`;
    return document.getElementById('root')!;
  };

  it('points at the row of a label, inside its card', () => {
    const root = page();
    expect(locateSettingsAnchor(root, { card: 'Delivery', label: 'Name' })?.id).toBe('other-name-row');
    expect(locateSettingsAnchor(root, { card: 'Name and folder', label: 'Name' })?.id).toBe('name-row');
  });

  it('points at the card itself when the hit is a card', () => {
    const root = page();
    expect(locateSettingsAnchor(root, { card: 'Delivery' })?.tagName).toBe('SECTION');
  });

  it('waits for a page that draws later, then rings and focuses the field', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="root"></div>';
    const root = document.getElementById('root')!;
    Element.prototype.scrollIntoView = vi.fn();
    const cancel = revealSettingsField(root, { card: 'Name and folder', label: 'Name' });
    root.innerHTML = PAGE_HTML;
    // jsdom delivers MutationObserver records on a microtask.
    await Promise.resolve();
    const row = document.getElementById('name-row')!;
    expect(row.classList.contains('ring-2')).toBe(true);
    expect(document.activeElement?.id).toBe('n');
    vi.advanceTimersByTime(3000);
    expect(row.classList.contains('ring-2')).toBe(false);
    cancel();
  });
});
