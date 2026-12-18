import React, { useId } from 'react';
import { useOptimisticToggle } from '../../hooks/useOptimisticToggle';

/**
 * One automation switch, drawn as the settings kit's SwitchRow. Optimistic:
 * reflects the click immediately and rolls back on failure, so the switch
 * never shows its old position while the API round-trip + reload is in
 * flight. Its own switch (not the kit's) because a write in flight must not
 * dim it: the kit's disabled look would wash an on-switch into an ambiguous
 * grey. A `disabled` toggle (auto-fix while auto-audit is off) reads as a
 * dependent setting.
 */
export const AutoToggle: React.FC<{
  title: string;
  description: React.ReactNode;
  enabled: boolean;
  disabled?: boolean;
  label: string;
  onToggle: (enabled: boolean) => Promise<unknown>;
  onError: (message: string) => void;
}> = ({ title, description, enabled, disabled, label, onToggle, onError }) => {
  const { on, busy, toggle } = useOptimisticToggle(
    enabled,
    onToggle,
    onError,
    `Failed to update ${label}`,
  );
  const handle = () => { void toggle(); };
  const hintId = useId();

  return (
    <div className="flex items-start justify-between gap-4">
      <div className={`min-w-0 ${disabled ? 'opacity-60' : ''}`}>
        <div className="text-sm text-slate-200">{title}</div>
        <p id={hintId} className="mt-0.5 text-xs text-slate-400">{description}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        aria-describedby={hintId}
        disabled={busy || disabled}
        onClick={handle}
        className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed ${
          disabled ? 'disabled:opacity-100' : 'disabled:cursor-wait disabled:opacity-100'
        } ${on ? 'bg-blue-300' : 'bg-slate-700'}`}
      >
        <span
          className={`pointer-events-none absolute left-0 top-0.5 h-4 w-4 rounded-full shadow-sm transition-transform ${
            on ? 'translate-x-[18px] bg-slate-900' : 'translate-x-0.5 bg-slate-400'
          }`}
        />
      </button>
    </div>
  );
};
