import React, { useId } from 'react';
import { Plus, Trash2, AlertTriangle } from 'lucide-react';
import type { ProjectTabEntry, PreviewMode } from '@runhq/server-protocol';
import { FormRow, INPUT } from '../settings/settingsForm';
import { EditorButton } from '../users/crmControls';

/**
 * Preview-wide configuration: the mode switch and the pinned base port
 * ({@link PreviewModeToggle}) and the files copied into every preview
 * ({@link PreviewCopyPathsEditor}). Each is a detail pane's body in Project
 * settings › Preview ({@link PreviewItemsEditor}), which also edits Services.
 *
 * The mode switch names the affected commands inside itself. In slot mode the
 * project's terminal tabs become preview processes that the slot stops and
 * restarts on every takeover — which is correct for a dev server and
 * catastrophic for a database. Naming the commands it will stop, while the
 * switch is still off, means nobody flips it without having seen them.
 */

export function makeServiceId(): string {
  return `svc_${Math.random().toString(36).slice(2, 10)}`;
}

interface ToggleProps {
  mode: PreviewMode;
  onModeChange: (next: PreviewMode) => void;
  /** The project's terminal tabs — what slot mode will treat as preview processes. */
  terminalTabs: ProjectTabEntry[];
  basePort: number | null;
  onBasePortChange: (next: number | null) => void;
}

interface CopyPathsProps {
  /** Git-ignored files copied into every preview worktree. Empty = none. */
  copyPaths?: string[];
  onCopyPathsChange?: (next: string[]) => void;
}

/** Small controlled input so Enter and the button both add a path. */
const AddPath: React.FC<{ onAdd: (v: string) => void }> = ({ onAdd }) => {
  const [value, setValue] = React.useState('');
  const commit = () => {
    const v = value.trim();
    if (!v) return;
    onAdd(v);
    setValue('');
  };
  return (
    <div className="flex items-center gap-2">
      <input
        type="text"
        data-testid="copy-path-input"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
        placeholder=".env, config/*.local.json"
        aria-label="Add a path"
        className={`${INPUT} min-w-0 flex-1 font-mono`}
      />
      <EditorButton data-testid="copy-path-add" onClick={commit} className="h-9">
        <Plus className="h-4 w-4" /> Add
      </EditorButton>
    </div>
  );
};

/**
 * The mode switch, plus the pinned port it implies.
 *
 * Shown ABOVE the command list because it decides what that list means — an
 * always-on preview of the main checkout, or a slot the main checkout and
 * every branch share. The warning names the exact commands the slot will stop
 * and restart, shown while the switch is still off, so a database in that list
 * is visible before anyone flips it.
 */
export const PreviewModeToggle: React.FC<ToggleProps> = ({
  mode,
  onModeChange,
  terminalTabs,
  basePort,
  onBasePortChange,
}) => {
  const slot = mode === 'slot';
  const affected = terminalTabs.filter((t) => t.type === 'terminal');
  const hintId = useId();
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <span className="text-sm text-slate-200">Single preview slot</span>
          <p id={hintId} className="mt-0.5 text-xs text-slate-400">
            One preview at a time, on a fixed port, so its URL never changes. A branch preview takes over the
            main checkout’s slot until it ends.
          </p>
        </div>
        {/* The settings kit's Switch, drawn here so it can carry its test id. */}
        <button
          type="button"
          role="switch"
          aria-checked={slot}
          aria-label="Single preview slot"
          aria-describedby={hintId}
          data-testid="preview-slot-mode-toggle"
          onClick={() => onModeChange(slot ? 'split' : 'slot')}
          className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors ${slot ? 'bg-blue-300' : 'bg-slate-700'}`}
        >
          <span className={`block h-4 w-4 rounded-full transition-transform ${slot ? 'translate-x-[18px] bg-slate-900' : 'translate-x-[2px] bg-slate-400'}`} />
        </button>
      </div>

      {affected.length > 0 && (
        <div
          data-testid="slot-mode-affected-commands"
          className="rounded-lg border border-amber-800/60 bg-amber-950/30 px-3 py-2.5"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-200">
            <AlertTriangle className="h-3.5 w-3.5 text-amber-300" aria-hidden />
            {slot ? 'These commands are stopped and restarted on every preview' : 'In slot mode, these would be stopped and restarted on every preview'}
          </div>
          <ul className="mt-1.5 space-y-0.5">
            {affected.map((tab) => (
              <li key={tab.id} className="truncate font-mono text-xs text-slate-300">
                {tab.name ? <span className="text-slate-400">{tab.name} — </span> : null}
                {tab.type === 'terminal' ? tab.command : ''}
              </li>
            ))}
          </ul>
          <p className="mt-1.5 text-xs text-slate-400">Move databases and queues to Services first.</p>
        </div>
      )}

      {slot && (
        <FormRow label="Preview port" htmlFor="preview-base-port" note={<>Bound as <code>$PORT</code>; more commands get <code>$((PORT+1))</code> and up.</>}>
          <input
            id="preview-base-port"
            type="number"
            data-testid="preview-base-port"
            value={basePort ?? ''}
            onChange={(e) => {
              const raw = e.target.value.trim();
              onBasePortChange(raw === '' ? null : Number(raw));
            }}
            placeholder="3000"
            className={`${INPUT} w-32 font-mono`}
          />
        </FormRow>
      )}
    </div>
  );
};

/** Git-ignored files (`.env`) copied from the checkout into every preview worktree. */
export const PreviewCopyPathsEditor: React.FC<CopyPathsProps> = ({ copyPaths = [], onCopyPathsChange }) => (
  <div className="space-y-2">
    <p className="text-xs text-slate-400">
      Previews run from a fresh worktree, so git-ignored files like <code>.env</code> are missing.{' '}
      <span className="text-amber-300">Nothing is copied unless you list it here.</span>
    </p>
    {copyPaths.length > 0 && (
      <ul className="divide-y divide-slate-700/60 rounded-lg border border-slate-700/70">
        {copyPaths.map((p, i) => (
          <li key={`${p}-${i}`} data-testid="copy-path-row" className="flex items-center gap-2 py-1.5 pl-3 pr-1.5">
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-slate-200">{p}</code>
            <button type="button" aria-label="Remove path"
              onClick={() => onCopyPathsChange?.(copyPaths.filter((_, j) => j !== i))}
              className="shrink-0 rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-rose-300">
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </li>
        ))}
      </ul>
    )}
    <AddPath onAdd={(v) => onCopyPathsChange?.([...copyPaths, v])} />
    <p className="text-xs text-slate-400">
      <code>*</code> within a folder, <code>**</code> across folders. <code>.env</code> is the root only — <code>**/.env</code> is every folder.
    </p>
  </div>
);

