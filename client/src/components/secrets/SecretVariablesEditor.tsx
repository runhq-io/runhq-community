// client/src/components/secrets/SecretVariablesEditor.tsx
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2, Eye, EyeOff } from 'lucide-react';
import { PRIMARY_BUTTON } from '../users/crmControls';
import { INPUT } from '../settings/settingsForm';

export interface SecretVar { name: string; value: string; }

interface Props {
  value: SecretVar[];
  onSave: (next: SecretVar[]) => void | Promise<void>;
  /** Optional inline warning (e.g. ".env is tracked by git" or "set a project folder first"). */
  warning?: string;
  readOnly?: boolean;
  saving?: boolean;
  /** Whose secrets these are — the help line names who can read them. */
  scope: 'project' | 'server';
}

const NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const sanitize = (raw: string) =>
  raw.toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')   // non-word chars become underscores
    .replace(/_+/g, '_')            // collapse runs of underscores
    .replace(/^_+|_+$/g, '')        // strip leading/trailing underscores
    .replace(/^([0-9])/, '_$1');    // leading digit → prefix with underscore

export function SecretVariablesEditor({ value, onSave, warning, readOnly, saving, scope }: Props) {
  const { t } = useTranslation('settings');
  const [rows, setRows] = useState<SecretVar[]>(value);
  const [reveal, setReveal] = useState<Record<number, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  // `value` arrives asynchronously (the parent fetches GET /secrets after
  // mount), so the initial useState([]) would otherwise be stale forever —
  // the panel rendered empty even though secrets existed. Sync local rows
  // whenever the loaded `value` changes. The parent only changes `value` on
  // load/save/refresh (never mid-edit), so this won't clobber in-progress edits.
  useEffect(() => { setRows(value); }, [value]);

  const update = (i: number, patch: Partial<SecretVar>) =>
    setRows(rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const addRow = () => setRows([...rows, { name: '', value: '' }]);
  const removeRow = (i: number) => setRows(rows.filter((_, idx) => idx !== i));

  const handleSave = () => {
    setError(null);
    const seen = new Set<string>();
    for (const { name } of rows) {
      if (!NAME_RE.test(name)) { setError(`Invalid name "${name}" — use UPPER_SNAKE_CASE.`); return; }
      if (seen.has(name)) { setError(`Duplicate name "${name}".`); return; }
      seen.add(name);
    }
    void onSave(rows);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-[15px] font-semibold text-slate-100">{t('secretVariables')}</h3>
        <button type="button" aria-label="Add secret variable" onClick={addRow} disabled={readOnly}
          className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-blue-300 transition-colors hover:bg-slate-700/60 hover:text-blue-200 disabled:opacity-40">
          <Plus className="w-4 h-4" /> {t('add')}
        </button>
      </div>
      <p className="text-xs text-slate-400">
        {t(scope === 'server' ? 'secretVariablesHelpServer' : 'secretVariablesHelp', { token: '{{secret.NAME}}' })}
      </p>
      {warning && <div className="rounded-lg bg-amber-900/40 px-3 py-2 text-xs text-amber-200">{warning}</div>}
      <div className="space-y-2">
        {rows.map((row, i) => (
          // Stacked card: NAME on top, value + actions below. Keeps the reveal
          // and delete icons on-screen in the narrow node-inspector panel
          // (the old single-row flex pushed them past the edge → horizontal
          // scroll). The value input shrinks (min-w-0) while the icons stay
          // pinned (shrink-0), so it works at any panel width.
          <div key={i} className="space-y-1.5 rounded-lg border border-slate-700/70 bg-slate-900/40 p-2.5">
            <input placeholder="NAME" value={row.name} disabled={readOnly}
              onChange={e => update(i, { name: sanitize(e.target.value) })}
              className={`${INPUT} w-full font-mono`} />
            <div className="flex items-center gap-1.5">
              <input placeholder="value" value={row.value} disabled={readOnly}
                type={reveal[i] ? 'text' : 'password'}
                onChange={e => update(i, { value: e.target.value })}
                className={`${INPUT} min-w-0 flex-1 font-mono`} />
              <button type="button" aria-label="toggle reveal" onClick={() => setReveal({ ...reveal, [i]: !reveal[i] })}
                className="shrink-0 p-1.5 rounded text-slate-400 hover:text-slate-100 hover:bg-slate-700/60">
                {reveal[i] ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
              <button type="button" aria-label="remove" onClick={() => removeRow(i)} disabled={readOnly}
                className="shrink-0 p-1.5 rounded text-slate-400 hover:text-rose-300 hover:bg-slate-700/60 disabled:opacity-50">
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </div>
        ))}
      </div>
      {error && <div role="alert" className="text-xs text-rose-300">{error}</div>}
      <button type="button" onClick={handleSave} disabled={readOnly || saving}
        className={PRIMARY_BUTTON}>
        {saving ? t('saving') : t('save')}
      </button>
    </div>
  );
}
