/**
 * An agent's tools, as both settings pages show them (an agent's, a chat
 * channel's): the categories on the left — grouped Interactive / Background,
 * each with a switch when it can open as the agent starts — and the chosen
 * category on the right: what it is, its own settings, and the tool names it
 * brings.
 */
import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { SettingsSection } from '../settings/SettingsSection';
import { Switch } from '../users/crmControls';

export interface ToolCategory<T extends string> {
  id: T;
  label: string;
  description: string;
  Icon: LucideIcon;
  /** Has a pane that can open as the agent starts (Terminal, Files). */
  canOpenOnStartup: boolean;
  interactive: boolean;
  tools: readonly string[];
}

export function ToolCategoriesEditor<T extends string>({
  categories,
  selected,
  onSelect,
  openOnStart,
  onToggleOpenOnStart,
  labels,
  children,
}: {
  categories: readonly ToolCategory<T>[];
  selected: T;
  onSelect: (id: T) => void;
  /** The categories switched on to open at start. */
  openOnStart: readonly string[];
  onToggleOpenOnStart: (id: T) => void;
  labels: {
    list: string;
    interactive: string;
    background: string;
    openOnStartFor: (label: string) => string;
    toolsCount: (count: number) => string;
  };
  /** The selected category's own settings (Terminal's commands). */
  children?: React.ReactNode;
}) {
  const current = categories.find((c) => c.id === selected) ?? categories[0];
  const listed = categories.filter((c) => c.tools.length > 0);

  const group = (label: string, items: readonly ToolCategory<T>[]) =>
    items.length > 0 && (
      <div>
        <div className="px-4 pb-1 pt-3 text-xs font-medium text-slate-400">{label}</div>
        <ul>
          {items.map((cat) => {
            const isSelected = cat.id === current?.id;
            return (
              <li
                key={cat.id}
                className={`relative flex items-center gap-2 pr-3 transition-colors ${
                  isSelected ? 'bg-slate-700/40' : 'hover:bg-slate-700/20'
                }`}
              >
                {isSelected && <span className="absolute inset-y-1 left-0 w-0.5 rounded-full bg-blue-300" aria-hidden />}
                <button
                  type="button"
                  onClick={() => onSelect(cat.id)}
                  aria-current={isSelected ? 'true' : undefined}
                  className="flex min-w-0 flex-1 items-center gap-2.5 py-2 pl-4 text-left"
                >
                  <cat.Icon className={`h-4 w-4 shrink-0 ${isSelected ? 'text-blue-300' : 'text-slate-400'}`} />
                  <span className={`truncate text-sm ${isSelected ? 'font-semibold text-slate-100' : 'text-slate-300'}`}>
                    {cat.label}
                  </span>
                </button>
                {cat.canOpenOnStartup && (
                  <Switch
                    on={openOnStart.includes(cat.id)}
                    label={labels.openOnStartFor(cat.label)}
                    onToggle={() => onToggleOpenOnStart(cat.id)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </div>
    );

  if (!current) return null;

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[16rem_minmax(0,1fr)]">
      <nav aria-label={labels.list} className="rounded-xl border border-slate-700/70 bg-slate-800/50 pb-2">
        {group(labels.interactive, listed.filter((c) => c.interactive))}
        {group(labels.background, listed.filter((c) => !c.interactive))}
      </nav>

      <div className="min-w-0 space-y-5">
        <SettingsSection
          title={
            <span className="flex items-center gap-2">
              <current.Icon className="h-4 w-4 text-slate-400" />
              {current.label}
            </span>
          }
        >
          <p className="text-sm text-slate-400">{current.description}</p>
          {children}
        </SettingsSection>

        {current.tools.length > 0 && (
          <SettingsSection title={labels.toolsCount(current.tools.length)}>
            <ul className="flex flex-wrap gap-1.5">
              {current.tools.map((toolName) => (
                <li
                  key={toolName}
                  className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 font-mono text-[11px] text-slate-300"
                >
                  {toolName}
                </li>
              ))}
            </ul>
          </SettingsSection>
        )}
      </div>
    </div>
  );
}

/** A choice between a few described options (a ticket channel's visibility: Public | Private). */
export function OptionCards<T extends string>({
  labelledBy,
  options,
  value,
  onChange,
}: {
  labelledBy: string;
  options: readonly { id: T; label: string; desc: string; Icon?: LucideIcon }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="grid w-full gap-2 sm:grid-cols-2">
      {options.map((option) => {
        const isSelected = value === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={isSelected}
            onClick={() => onChange(option.id)}
            className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-left transition-colors ${
              isSelected ? 'border-blue-300 bg-blue-300/10' : 'border-slate-700 bg-slate-900 hover:border-slate-600'
            }`}
          >
            {option.Icon && <option.Icon className={`mt-0.5 h-4 w-4 shrink-0 ${isSelected ? 'text-blue-300' : 'text-slate-400'}`} />}
            <span className="min-w-0">
              <span className={`block text-sm ${isSelected ? 'font-semibold text-slate-100' : 'text-slate-200'}`}>{option.label}</span>
              <span className="block text-xs text-slate-400">{option.desc}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Pick a character: the sprites in a row, the chosen one lit. */
export function CharacterPicker<T extends string>({
  labelledBy,
  characters,
  value,
  onChange,
  renderSprite,
}: {
  labelledBy: string;
  characters: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
  renderSprite: (id: T, hovered: boolean) => React.ReactNode;
}) {
  const [hovered, setHovered] = React.useState<T | null>(null);
  return (
    <div role="radiogroup" aria-labelledby={labelledBy} className="flex flex-wrap gap-2">
      {characters.map((char) => {
        const isSelected = value === char.id;
        return (
          <button
            key={char.id}
            type="button"
            role="radio"
            aria-checked={isSelected}
            onClick={() => onChange(char.id)}
            onMouseEnter={() => setHovered(char.id)}
            onMouseLeave={() => setHovered(null)}
            className={`flex h-[4.5rem] w-16 flex-col items-center justify-between rounded-lg border px-1 pb-1.5 pt-2 transition-colors ${
              isSelected ? 'border-blue-300 bg-blue-300/10' : 'border-slate-700 bg-slate-900 hover:border-slate-600'
            }`}
          >
            <span className="flex flex-1 items-center justify-center">{renderSprite(char.id, hovered === char.id)}</span>
            <span className={`text-xs ${isSelected ? 'text-slate-100' : 'text-slate-400'}`}>{char.label}</span>
          </button>
        );
      })}
    </div>
  );
}
