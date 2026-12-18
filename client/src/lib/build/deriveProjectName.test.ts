import { describe, it, expect } from 'vitest';
import {
  deriveProjectName,
  uniqueFolderName,
  folderSlugOf,
  FALLBACK_PROJECT_NAME,
  FALLBACK_FOLDER_NAME,
} from './deriveProjectName';

describe('deriveProjectName', () => {
  it('takes the head noun phrase out of a plain request', () => {
    expect(deriveProjectName('build me a habit tracker with streaks')).toEqual({
      name: 'Habit Tracker',
      folderName: 'habit-tracker',
    });
  });

  it('handles a bare noun phrase with no verb', () => {
    expect(deriveProjectName('a habit tracker').name).toBe('Habit Tracker');
    expect(deriveProjectName('habit tracker').name).toBe('Habit Tracker');
  });

  it('strips a politeness clause stacked in front of the verb', () => {
    expect(deriveProjectName("can you please build me a recipe box").name).toBe('Recipe Box');
    expect(deriveProjectName("I'd like to create an invoice generator").name).toBe('Invoice Generator');
    expect(deriveProjectName("let's make a kanban board for my team").name).toBe('Kanban Board');
  });

  it('cuts at the relative clause that starts the detail', () => {
    expect(deriveProjectName('a Slack bot that summarises standups').name).toBe('Slack Bot');
    expect(deriveProjectName('a dashboard which shows revenue').name).toBe('Dashboard');
  });

  it('cuts at punctuation', () => {
    expect(deriveProjectName('a landing page, dark themed, with a waitlist').name).toBe('Landing Page');
    expect(deriveProjectName('Expense splitter. It should handle groups.').name).toBe('Expense Splitter');
  });

  it('only reads the first line of a multi-line prompt', () => {
    const prompt = 'A budget tracker\n\nRequirements:\n- import CSV\n- monthly charts';
    expect(deriveProjectName(prompt).name).toBe('Budget Tracker');
  });

  it('preserves capitalisation the user typed themselves', () => {
    expect(deriveProjectName('a SaaS pricing page').name).toBe('SaaS Pricing Page');
    expect(deriveProjectName('an iOS companion app').name).toBe('iOS Companion');
  });

  it('does not cut a word that merely starts with a boundary word', () => {
    // "Withings" begins with "with" — the boundary is matched on word bounds.
    expect(deriveProjectName('a Withings sync dashboard').name).toBe('Withings Sync Dashboard');
  });

  it('trims trailing filler only while something specific survives it', () => {
    expect(deriveProjectName('a habit tracker app').name).toBe('Habit Tracker');
    // Two words is the floor — "Todo App" says more than a bare "Todo".
    expect(deriveProjectName('a todo app').name).toBe('Todo App');
    expect(deriveProjectName('an app').name).toBe('App');
  });

  it('caps a run-on name on a word boundary', () => {
    const { name } = deriveProjectName('a supercalifragilistic expialidocious atmospheric monitoring console');
    expect(name.length).toBeLessThanOrEqual(40);
    expect(name.endsWith(' ')).toBe(false);
    // Never ends mid-word.
    expect(name.split(' ').every((w) => w.length > 0)).toBe(true);
  });

  it('falls back when the prompt carries no usable words', () => {
    expect(deriveProjectName('')).toEqual({ name: FALLBACK_PROJECT_NAME, folderName: FALLBACK_FOLDER_NAME });
    expect(deriveProjectName('!!! ???')).toEqual({ name: FALLBACK_PROJECT_NAME, folderName: FALLBACK_FOLDER_NAME });
    expect(deriveProjectName('🚀🚀')).toEqual({ name: FALLBACK_PROJECT_NAME, folderName: FALLBACK_FOLDER_NAME });
  });

  it('falls back when only a stripped wrapper remains', () => {
    expect(deriveProjectName('build me a').name).toBe(FALLBACK_PROJECT_NAME);
  });

  it('strips a request verb that has no article after it', () => {
    expect(deriveProjectName('make coffee tracker').name).toBe('Coffee Tracker');
    expect(deriveProjectName('scaffold expense splitter').name).toBe('Expense Splitter');
  });

  it('keeps a verb that is also the head noun', () => {
    // "design system" and "code review tool" are things, not requests — only an
    // article proves the word is being used as a verb.
    expect(deriveProjectName('design system for our marketing site').name).toBe('Design System');
    expect(deriveProjectName('code review tool').name).toBe('Code Review');
    expect(deriveProjectName('design a landing page').name).toBe('Landing Page');
  });

  it('handles a desire clause with no verb at all', () => {
    expect(deriveProjectName('I want a todo app').name).toBe('Todo App');
  });

  it('does not mistake a noun that merely starts with a request verb', () => {
    expect(deriveProjectName('buildings inventory').name).toBe('Buildings Inventory');
  });

  it('keeps a non-Latin name, falling back only on the folder', () => {
    // slugifyFolderName keeps only [a-z0-9_-], so a Korean prompt slugifies to
    // nothing. Discarding the derived NAME too would hand every Korean user
    // "New Project" — and Korean starter prompts ship in the app.
    const korean = deriveProjectName('습관 트래커');
    expect(korean.name).toBe('습관 트래커');
    expect(korean.folderName).toBe(FALLBACK_FOLDER_NAME);

    const arabic = deriveProjectName('متتبع العادات');
    expect(arabic.name).not.toBe(FALLBACK_PROJECT_NAME);
    expect(arabic.folderName).toBe(FALLBACK_FOLDER_NAME);
  });

  it('always returns a slug that matches the name', () => {
    expect(deriveProjectName('a Slack bot that summarises standups').folderName).toBe('slack-bot');
  });
});

describe('uniqueFolderName', () => {
  it('returns the base slug when nothing has claimed it', () => {
    expect(uniqueFolderName('habit-tracker', [])).toBe('habit-tracker');
  });

  it('suffixes on collision so two builds never share one directory', () => {
    expect(uniqueFolderName('habit-tracker', ['habit-tracker'])).toBe('habit-tracker-2');
    expect(uniqueFolderName('habit-tracker', ['habit-tracker', 'habit-tracker-2'])).toBe('habit-tracker-3');
  });

  it('compares on the slugified form of what is taken', () => {
    // The seeded starter's folder is "my-app"; a prompt named "My App" must not
    // be handed the same directory.
    expect(uniqueFolderName('My App', ['My App'])).toBe('my-app-2');
  });

  it('substitutes the fallback for an unslugifiable base', () => {
    expect(uniqueFolderName('!!!', [])).toBe(FALLBACK_FOLDER_NAME);
  });

  it('still finds a free slug when the seed is already at the length cap', () => {
    // slugifyFolderName caps at 64 chars, so appending to a 64-char seed used
    // to truncate the suffix straight back off — every candidate collapsed onto
    // the taken seed and the "unique" name was the occupied directory.
    const seed = 'a'.repeat(64);
    const result = uniqueFolderName(seed, [seed]);
    expect(result).not.toBe(seed);
    expect(result.length).toBeLessThanOrEqual(64);
    expect(result.endsWith('-2')).toBe(true);
  });

  it('keeps finding free slugs as the capped seed fills up', () => {
    const seed = 'b'.repeat(64);
    const taken = [seed];
    for (let i = 0; i < 5; i++) {
      const next = uniqueFolderName(seed, taken);
      expect(taken).not.toContain(next);
      taken.push(next);
    }
  });
});

describe('folderSlugOf', () => {
  it('takes the basename of a project folder', () => {
    expect(folderSlugOf('/app/data/home/habit-tracker')).toBe('habit-tracker');
    expect(folderSlugOf('/app/data/home/habit-tracker/')).toBe('habit-tracker');
  });

  it('is empty for a project with no folder', () => {
    expect(folderSlugOf(null)).toBe('');
    expect(folderSlugOf(undefined)).toBe('');
    expect(folderSlugOf('')).toBe('');
  });
});
