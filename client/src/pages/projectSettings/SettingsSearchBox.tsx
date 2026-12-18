/**
 * The search at the top of Project settings' rail. Typing lists every section,
 * tab, card and field that matches in place of the sections; picking one opens
 * it and points at it on the page. Arrow keys move through the hits, Enter
 * opens the marked one, Escape clears.
 */
import React, { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Search, X } from 'lucide-react';
import type { SettingsSearchItem } from './settingsSearch';

export const SettingsSearchInput: React.FC<{
  value: string;
  onChange: (value: string) => void;
  results: readonly SettingsSearchItem[] | null;
  onOpen: (item: SettingsSearchItem) => void;
  listId: string;
  activeIndex: number;
  onActiveIndex: (index: number) => void;
}> = ({ value, onChange, results, onOpen, listId, activeIndex, onActiveIndex }) => {
  const { t } = useTranslation('projects');
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const count = results?.length ?? 0;
    if (e.key === 'ArrowDown' && count > 0) {
      e.preventDefault();
      onActiveIndex((activeIndex + 1) % count);
    } else if (e.key === 'ArrowUp' && count > 0) {
      e.preventDefault();
      onActiveIndex((activeIndex - 1 + count) % count);
    } else if (e.key === 'Enter' && results && results[activeIndex]) {
      e.preventDefault();
      onOpen(results[activeIndex]);
    } else if (e.key === 'Escape' && value) {
      // Clears the search — not the page's Escape, which leaves settings.
      e.nativeEvent.stopPropagation();
      onChange('');
    }
  };

  return (
    <div className="relative">
      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" aria-hidden />
      <input
        type="search"
        role="combobox"
        aria-label={t('searchSettings')}
        aria-expanded={!!results}
        aria-controls={listId}
        aria-activedescendant={results && results[activeIndex] ? `${listId}-${activeIndex}` : undefined}
        aria-autocomplete="list"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={t('searchSettings')}
        spellCheck={false}
        autoComplete="off"
        data-testid="project-settings-search"
        className="h-8 w-full rounded-lg border border-slate-700 bg-slate-800/60 pl-8 pr-8 text-sm text-slate-200 placeholder-slate-500 focus:border-blue-500 focus:outline-none [&::-webkit-search-cancel-button]:hidden"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange('')}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-700"
          aria-label={t('clearSearch')}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
};

export const SettingsSearchResults: React.FC<{
  query: string;
  results: readonly SettingsSearchItem[];
  onOpen: (item: SettingsSearchItem) => void;
  listId: string;
  activeIndex: number;
  onActiveIndex: (index: number) => void;
  /** The hit last opened, marked as the place on show. */
  openedId: string | null;
}> = ({ query, results, onOpen, listId, activeIndex, onActiveIndex, openedId }) => {
  const { t } = useTranslation('projects');
  if (results.length === 0) {
    return <p className="px-3 py-2 text-sm text-slate-400" role="status">{t('searchSettingsNoMatch', { query: query.trim() })}</p>;
  }
  return (
    <ul id={listId} role="listbox" aria-label={t('settingsFound')} className="flex max-h-72 flex-col gap-0.5 overflow-y-auto lg:max-h-none" data-testid="project-settings-search-results">
      {results.map((item, i) => (
        <li
          key={item.id}
          id={`${listId}-${i}`}
          role="option"
          aria-selected={i === activeIndex}
          onMouseDown={(e) => e.preventDefault() /* keep the focus in the search */}
          onMouseEnter={() => onActiveIndex(i)}
          onClick={() => onOpen(item)}
          className={`cursor-pointer rounded-lg px-3 py-1.5 ${
            item.id === openedId ? 'bg-slate-700/70' : i === activeIndex ? 'bg-slate-800' : ''
          }`}
        >
          <div className={`truncate text-sm ${item.id === openedId ? 'font-semibold text-slate-100' : 'text-slate-200'}`}>{item.title}</div>
          {item.path.length > 0 && (
            <div className="truncate text-xs text-slate-500">{item.path.join(' › ')}</div>
          )}
        </li>
      ))}
    </ul>
  );
};

/** The search's state: the words, the hits, the marked hit and the last one opened. */
export function useSettingsSearch(search: (query: string) => SettingsSearchItem[]) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [openedId, setOpenedId] = useState<string | null>(null);
  const listId = useId();
  const results = useMemo(() => (query.trim() ? search(query) : null), [query, search]);
  // New words, new hits: mark the best one.
  useEffect(() => { setActiveIndex(0); setOpenedId(null); }, [query]);
  return { query, setQuery, results, activeIndex, setActiveIndex, openedId, setOpenedId, listId };
}
